import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { macProxyDefaults } from '../src/outbound.js';
import {
  access,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { controlPath } from '../src/service.js';

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/unillmapi.js', import.meta.url));
async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'unillmapi-test-'));
  const upstream = http.createServer(
    handler ??
      (async (req, res) => {
        for await (const _ of req) {
        }
        res.end(
          '{"model":"fixture","choices":[{"message":{"content":"received"}}]}',
        );
      }),
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const slot = http.createServer();
  slot.listen(0, '127.0.0.1');
  await once(slot, 'listening');
  const port = slot.address().port;
  await new Promise((r) => slot.close(r));
  const origin = 'http://127.0.0.1:' + port;
  const config = join(dir, 'config.json');
  const localUpstream = 'http://127.0.0.1:' + upstream.address().port;
  await writeFile(
    config,
    JSON.stringify({
      port,
      data: join(dir, 'data'),
      qwen: { upstream: localUpstream },
      codex: { auth: 'api-key', upstream: localUpstream },
      claude: { upstream: localUpstream },
    }),
  );
  const env = {
    ...process.env,
    UNILLMAPI_CONFIG: config,
    UNILLMAPI_PORT: String(port),
    UNILLMAPI_DATA: join(dir, 'data'),
    PATH: dir + ':' + process.env.PATH,
  };
  const cli = (...args) =>
    exec(process.execPath, [launcher, ...args], {
      env,
      cwd: dir,
      timeout: 10000,
    });
  t.after(async () => {
    await cli('stop').catch(() => {});
    await new Promise((r) => upstream.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, cli, origin, port, env };
}

test('concurrent starts share one daemon, status and authenticated stop work', async (t) => {
  const { cli, origin } = await fixture(t);
  await Promise.all([cli('start'), cli('start'), cli('start')]);
  const info = await (await fetch(origin + '/api/info')).json();
  assert.ok(info.controlId);
  assert.match((await cli('status')).stdout, /已记录调用 0/);
  assert.equal(
    (await fetch(origin + '/api/service/stop', { method: 'POST' })).status,
    403,
  );
  await cli('stop');
  await assert.rejects(
    cli('status'),
    (error) => error.code === 1 && error.stdout.includes('未运行'),
  );
  await assert.rejects(access(controlPath(info.controlId)), { code: 'ENOENT' });
});

test(
  'run alone starts the recorder, preserves CLI output, and links only that run',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { cli, origin, dir } = await fixture(t);
    await writeFile(
      join(dir, 'qwen'),
      `#!/usr/bin/env node
(async()=>{
  const args=process.argv.slice(2);
  const url=args[args.indexOf('--openai-base-url')+1];
  const response=await fetch(url+'/chat/completions',{method:'POST',body:JSON.stringify({model:args.at(-1)})});
  console.log((await response.json()).choices[0].message.content);
})().catch(()=>process.exit(1));
`,
      { mode: 0o700 },
    );
    const jobs = await Promise.all([
      cli('run', 'qcode', '--model', 'first'),
      cli('run', 'qwen', '--model', 'second'),
    ]);
    for (const [i, job] of jobs.entries()) {
      assert.equal(job.stdout.trim(), 'received');
      const run = new URL(job.stderr.match(/http:\/\/\S+/)[0]).searchParams.get(
        'run',
      );
      const response = await (
        await fetch(origin + '/api/calls?run=' + run)
      ).json();
      assert.equal(response.stats.total, 1);
      assert.equal(response.rows[0].runId, run);
      const detail = await (
        await fetch(origin + '/api/calls/' + response.rows[0].id)
      ).json();
      assert.equal(
        JSON.parse(detail.request.text).model,
        ['first', 'second'][i],
      );
    }
    assert.equal(
      (await (await fetch(origin + '/api/calls')).json()).stats.total,
      2,
    );
  },
);

test('another HTTP service on the port cannot receive CLI traffic', async (t) => {
  const { cli, port, dir } = await fixture(t);
  const seen = [];
  const other = http.createServer((req, res) => {
    seen.push(req.url);
    res.end('unrelated');
  });
  other.listen(port, '127.0.0.1');
  await once(other, 'listening');
  try {
    await assert.rejects(cli('run', 'codex'), (e) => e.stderr.includes('端口'));
    assert.deepEqual(seen, ['/api/info']);
    if (process.platform !== 'win32') {
      await writeFile(join(dir, 'codex'), '#!/bin/sh\nprintf "%s" "$1"\n', {
        mode: 0o700,
      });
      const fallback = await cli('auto', 'codex', 'original');
      assert.equal(fallback.stdout, 'original');
      assert.match(fallback.stderr, /此次按原命令启动/);
      assert.deepEqual(seen, ['/api/info', '/api/info']);
    }
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test('stop leaves an active capture running until its response is saved', async (t) => {
  let finish;
  const { cli, origin } = await fixture(t, async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    finish = () => res.end('data: last\n\n');
  });
  await cli('start');
  const response = await fetch(origin + '/p/qwen/chat/completions', {
    method: 'POST',
    body: '{}',
  });
  try {
    await assert.rejects(cli('stop'), (e) => e.stderr.includes('仍有请求'));
  } finally {
    finish();
  }
  assert.match(await response.text(), /last/);
  for (let i = 0; i < 100; i++) {
    const { rows } = await (await fetch(origin + '/api/calls')).json();
    if (rows[0].state === 'complete') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await cli('stop');
});

test(
  'restart mid-stream recovers recorded bytes and status and accepts the next call',
  { timeout: 12_000 },
  async (t) => {
    const first =
      'data: {"type":"response.output_text.delta","delta":"半段"}\n\n';
    let calls = 0;
    const { cli, origin, env, dir } = await fixture(t, async (req, res) => {
      for await (const _ of req) {
      }
      if (++calls === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(first);
      } else res.end('{"output_text":"OK"}');
    });
    const child = spawn(process.execPath, [launcher, 'serve'], {
      env,
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    try {
      await once(child.stdout, 'data');
      const body = JSON.stringify({ model: 'fixture-restart', input: '恢复' });
      const response = await fetch(origin + '/p/codex/responses', {
        method: 'POST',
        body,
      });
      const reader = response.body.getReader();
      assert.equal(Buffer.from((await reader.read()).value).toString(), first);
      child.kill('SIGKILL');
      await exited;
      await assert.rejects(reader.read());
      await cli('start');
      const { rows } = await (await fetch(origin + '/api/calls')).json();
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.state, 'interrupted');
      const prefix = origin + '/api/calls/' + row.id;
      assert.equal(await (await fetch(prefix + '/request')).text(), body);
      assert.equal(await (await fetch(prefix + '/response')).text(), first);
      assert.equal(row.responseBytes, Buffer.byteLength(first));
      assert.equal(row.requestBytes, Buffer.byteLength(body));
      assert.equal(row.status, 200);
      assert.equal(row.model, 'fixture-restart');
      const disk = JSON.parse(
        await readFile(join(dir, 'data', row.id, 'meta.json'), 'utf8'),
      );
      assert.deepEqual(disk, row);
      assert.equal((await (await fetch(prefix)).json()).output, '半段');
      const next = await fetch(origin + '/p/codex/responses', {
        method: 'POST',
        body: '{}',
      });
      assert.equal((await next.json()).output_text, 'OK');
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
    }
  },
);

for (const shell of ['/bin/bash', '/bin/zsh']) {
  test('terminal hook follows start and stop in ' + shell, async (t) => {
    if (
      !(await access(shell).then(
        () => true,
        () => false,
      ))
    )
      return t.skip('Shell unavailable');
    const { dir, env } = await fixture(t);
    env.CODEX_HOME = dir;
    env.QWEN_HOME = dir;
    await symlink(launcher, join(dir, 'unillmapi'));
    for (const agent of ['claude', 'codex', 'qwen']) {
      await writeFile(
        join(dir, agent),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify(args));
if(args.includes('return-23')) process.exitCode = 23;
`,
        { mode: 0o700 },
      );
    }
    const script = `
set -e
eval "$(command unillmapi shell-hook)"
eval "$(command unillmapi shell-hook)"
qwen 'a b' '' '中文' > before
qwen return-23 > /dev/null && exit 9
test "$?" = 23
unillmapi start >/dev/null
claude --print 'a b' > active-claude
codex exec 'a b' > active-codex
qwen --auth-type openai 'a b' > active-qwen
qwen --auth-type=qwen-oauth 'a b' > native-qwen
codex --profile example exec 'a b' > native-codex
claude --settings '{}' --print 'a b' > native-claude
printf '%s' '{"security":{"auth":{"selectedType":"qwen-oauth"}}}' > settings.json
qwen 'native login' > saved-qwen
printf '%s' 'model_provider="private"' > config.toml
codex exec 'native provider' > saved-codex
unillmapi stop >/dev/null
qwen 'a b' '' '中文' > after
unillmapi status >/dev/null && exit 10
exit 0
`;
    const { stderr } = await exec(shell, ['-c', script], {
      env,
      cwd: dir,
      timeout: 15000,
    });
    const args = async (name) =>
      JSON.parse(await readFile(join(dir, name), 'utf8'));
    assert.deepEqual(await args('before'), ['a b', '', '中文']);
    assert.deepEqual(await args('after'), await args('before'));
    assert.deepEqual((await args('active-claude')).slice(-2), [
      '--print',
      'a b',
    ]);
    assert.match((await args('active-claude'))[1], /ANTHROPIC_BASE_URL/);
    assert.ok(
      (await args('active-codex')).includes('model_provider="unillmapi"'),
    );
    const qwenArgs = await args('active-qwen');
    assert.ok(qwenArgs.includes('--openai-base-url'));
    assert.equal(qwenArgs.filter((arg) => arg === '--auth-type').length, 1);
    assert.deepEqual(await args('native-qwen'), [
      '--auth-type=qwen-oauth',
      'a b',
    ]);
    assert.deepEqual(await args('native-codex'), [
      '--profile',
      'example',
      'exec',
      'a b',
    ]);
    assert.deepEqual(await args('native-claude'), [
      '--settings',
      '{}',
      '--print',
      'a b',
    ]);
    assert.deepEqual(await args('saved-qwen'), ['native login']);
    assert.deepEqual(await args('saved-codex'), ['exec', 'native provider']);
    assert.equal(stderr.match(/本次调用面板/g)?.length, 3);
  });
}

test('macOS static proxy respects wildcard, subnet and simple-host exceptions', () => {
  const settings = `HTTPSEnable : 1
HTTPSPort : 3128
HTTPSProxy : ::1
ExceptionsList : <array> {
  0 : *.internal.test
  1 : 10.0.0.0/8
  2 : <local>
}`;
  const upstreams = {
    codex: 'https://10.0.0.5',
    claude: 'https://gateway',
    qwen: 'https://remote.test',
  };
  const { proxy, bypass } = macProxyDefaults(settings, upstreams);
  assert.equal(proxy, 'http://[::1]:3128');
  for (const host of ['10.0.0.5', 'gateway', '*.internal.test'])
    assert.ok(bypass.includes(host));
  assert.ok(!bypass.includes('remote.test'));
  assert.equal(
    macProxyDefaults(settings.replace('Enable : 1', 'Enable : 0'), upstreams),
    null,
  );
  assert.equal(
    macProxyDefaults(settings + '\nProxyAutoConfigEnable : 1', upstreams),
    null,
  );
});

test(
  'daemon forwards HTTPS via CONNECT and verifies upstream TLS before relaying bodies',
  { timeout: 20000 },
  async (t) => {
    try {
      await exec('openssl', ['version']);
    } catch (error) {
      if (error.code === 'ENOENT') return t.skip('OpenSSL unavailable');
      throw error;
    }
    const { dir, env, cli, origin } = await fixture(t);
    const key = join(dir, 'key.pem'),
      cert = join(dir, 'cert.pem'),
      conf = join(dir, 'tls.cnf');
    await writeFile(
      conf,
      `[req]
distinguished_name=dn
x509_extensions=extensions
prompt=no
[dn]
CN=fixture.test
[extensions]
subjectAltName=DNS:fixture.test
basicConstraints=critical,CA:TRUE
`,
    );
    await exec('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      conf,
      '-keyout',
      key,
      '-out',
      cert,
    ]);
    const request = '{"model":"fixture","input":"ping"}',
      reply = '{"output_text":"pong"}';
    let received;
    const upstream = https.createServer(
      { key: await readFile(key), cert: await readFile(cert) },
      async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        received = { path: req.url, body: Buffer.concat(chunks).toString() };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(reply);
      },
    );
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamPort = upstream.address().port;
    const tunnel = http.createServer();
    const destinations = [];
    const sockets = new Set();
    tunnel.on('connect', (req, client, head) => {
      destinations.push(req.url);
      if (req.url !== 'fixture.test:' + upstreamPort) return client.destroy();
      const server = net.connect(upstreamPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) server.write(head);
        client.pipe(server).pipe(client);
      });
      for (const socket of [server, client]) {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => {
          sockets.delete(socket);
          server.destroy();
          client.destroy();
        });
      }
    });
    tunnel.listen(0, '127.0.0.1');
    await once(tunnel, 'listening');
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all(
        [tunnel, upstream].map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      );
    });
    const config = JSON.parse(await readFile(env.UNILLMAPI_CONFIG, 'utf8'));
    config.codex.upstream = 'https://fixture.test:' + upstreamPort;
    await writeFile(env.UNILLMAPI_CONFIG, JSON.stringify(config));
    env.https_proxy = 'http://127.0.0.1:' + tunnel.address().port;
    env.no_proxy = 'localhost,127.0.0.1';
    async function post() {
      return fetch(origin + '/p/codex/responses', {
        method: 'POST',
        body: request,
      });
    }
    await cli('start');
    const untrusted = await post();
    assert.equal(untrusted.status, 502);
    await untrusted.text();
    assert.equal(received, undefined);
    await cli('stop');
    env.NODE_EXTRA_CA_CERTS = cert;
    await cli('start');
    const valid = await post();
    assert.equal(valid.status, 200);
    assert.equal(await valid.text(), reply);
    assert.deepEqual(received, { path: '/responses', body: request });
    assert.deepEqual(
      destinations,
      Array(2).fill('fixture.test:' + upstreamPort),
    );
    const { rows } = await (await fetch(origin + '/api/calls')).json();
    const record =
      origin + '/api/calls/' + rows.find((r) => r.status === 200).id;
    assert.equal(await (await fetch(record + '/request')).text(), request);
    assert.equal(await (await fetch(record + '/response')).text(), reply);
  },
);
