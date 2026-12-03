import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  await writeFile(
    config,
    JSON.stringify({
      port,
      data: join(dir, 'data'),
      qwen: { upstream: 'http://127.0.0.1:' + upstream.address().port },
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
  return { dir, cli, origin, port };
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
  const { cli, port } = await fixture(t);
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
