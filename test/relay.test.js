import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createServer } from '../src/server.js';
import { summarize } from '../src/protocol.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
  const ended = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await ended;
}
async function setup(t, handler) {
  const data = await mkdtemp(join(tmpdir(), 'unillmapi-'));
  const upstream = http.createServer(handler);
  const base = await listen(upstream);
  const config = {
    data,
    auth: 'chatgpt',
    upstreams: { claude: base, codex: base + '/codex', qwen: base + '/v1' },
  };
  const server = await createServer(config),
    url = await listen(server);
  t.after(async () => {
    await Promise.all([close(server), close(upstream)]);
    await rm(data, { recursive: true, force: true });
  });
  return { url, data, config };
}
async function collect(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function completed(url, count) {
  for (let i = 0; i < 100; i++) {
    const result = await (await fetch(url + '/api/calls')).json();
    if (
      result.rows.length === count &&
      result.rows.every((r) => r.state !== 'pending')
    )
      return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error('调用未结束');
}

test('three protocol routes preserve payload bytes, concurrent calls, query and upstream authentication', async (t) => {
  const observed = [];
  const body = '{"model":"local-test","stream":true,"messages":[]}';
  const replies = {
    '/v1/messages':
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"甲"}}\n\ndata: {"type":"message_stop"}\n\n',
    '/codex/responses':
      'data: {"type":"response.output_text.delta","delta":"乙"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
    '/v1/chat/completions':
      'data: {"choices":[{"delta":{"content":"丙"}}]}\r\n\r\ndata: [DONE]\r\n\r\n',
  };
  const { url, data, config } = await setup(t, async (req, res) => {
    observed.push([
      req.url,
      req.headers.authorization,
      (await collect(req)).toString(),
    ]);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(replies[req.url.split('?')[0]]);
  });
  const runId = 'f45367cc-aa30-4345-b37d-1ec48fd2cef4';
  const paths = [
    'claude/r/' + runId + '/v1/messages',
    'codex/responses',
    'qwen/chat/completions',
  ];
  const responses = await Promise.all(
    paths.map(async (p) =>
      (
        await fetch(url + '/p/' + p + '?flags=a', {
          method: 'POST',
          body,
          headers: { authorization: 'Bearer fixture-secret' },
        })
      ).text(),
    ),
  );
  assert.deepEqual(responses, Object.values(replies));
  assert.ok(
    observed.every(
      ([u, a, b]) =>
        u.endsWith('?flags=a') && a === 'Bearer fixture-secret' && b === body,
    ),
  );
  const list = await completed(url, 3);
  for (const r of list.rows) {
    const detail = await (await fetch(url + '/api/calls/' + r.id)).json();
    assert.equal(detail.request.text, body);
    assert.equal(
      detail.output,
      { claude: '甲', codex: '乙', qwen: '丙' }[r.agent],
    );
    assert.equal(r.events, 2);
    assert.equal(r.model, 'local-test');
    assert.equal(
      await (await fetch(url + '/api/calls/' + r.id + '/response')).text(),
      detail.response.text,
    );
    for (const file of await readdir(join(data, r.id)))
      assert.ok(
        !(await readFile(join(data, r.id, file), 'utf8')).includes(
          'fixture-secret',
        ),
      );
  }
  const filtered = await (
    await fetch(url + '/api/calls?agent=claude&q=' + runId)
  ).json();
  assert.equal(filtered.total, 1);
  assert.equal(filtered.stats.total, 3);
  const restored = await createServer(config);
  const restoredUrl = await listen(restored);
  try {
    assert.equal(
      (await (await fetch(restoredUrl + '/api/calls')).json()).total,
      3,
    );
  } finally {
    await close(restored);
  }
});

test(
  'SSE first event reaches client before upstream closes',
  { timeout: 5000 },
  async (t) => {
    let finish;
    const { url } = await setup(t, async (req, res) => {
      await collect(req);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      finish = () => res.end('data: last\n\n');
    });
    const response = await fetch(url + '/p/qwen/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const reader = response.body.getReader();
    try {
      assert.match(
        new TextDecoder().decode((await reader.read()).value),
        /first/,
      );
      const { rows } = await (await fetch(url + '/api/calls')).json();
      assert.equal(rows[0].state, 'pending');
      assert.equal(rows[0].requestBytes, 2);
      assert.equal(rows[0].responseBytes, Buffer.byteLength('data: first\n\n'));
      const detail = await (
        await fetch(url + '/api/calls/' + rows[0].id)
      ).json();
      assert.equal(detail.response.text, 'data: first\n\n');
    } finally {
      finish();
    }
    while (!(await reader.read()).done) {}
    assert.equal((await completed(url, 1)).rows[0].state, 'complete');
  },
);

test('preserves compressed error bytes, extracts error, rejects cross-origin dashboard access', async (t) => {
  const bytes = gzipSync('{"error":{"message":"rate limited"}}');
  const { url } = await setup(t, async (req, res) => {
    await collect(req);
    res.writeHead(429, {
      'content-encoding': 'gzip',
      'content-type': 'application/json',
    });
    res.end(bytes);
  });
  const response = await fetch(url + '/p/claude/v1/messages', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 429);
  await response.text();
  const row = (await completed(url, 1)).rows[0];
  assert.equal(row.state, 'error');
  const path = url + '/api/calls/' + row.id;
  assert.equal((await (await fetch(path)).json()).output, 'rate limited');
  assert.deepEqual(
    Buffer.from(await (await fetch(path + '/response')).arrayBuffer()),
    bytes,
  );
  assert.equal(
    (await fetch(path, { headers: { Origin: 'https://unrelated.example' } }))
      .status,
    403,
  );
});

test(
  'client disconnect finalizes an interrupted capture',
  { timeout: 5000 },
  async (t) => {
    const { url } = await setup(t, async (req, res) => {
      await collect(req);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: hello\n\n');
    });
    const ctl = new AbortController();
    const response = await fetch(url + '/p/codex/responses', {
      method: 'POST',
      body: '{}',
      signal: ctl.signal,
    });
    await response.body.getReader().read();
    ctl.abort();
    const { rows } = await completed(url, 1);
    assert.equal(rows[0].state, 'interrupted');
  },
);

test('nonstream JSON for all three formats and multiline SSE', () => {
  for (const response of [
    { content: [{ type: 'text', text: 'yes' }] },
    { output: [{ content: [{ type: 'output_text', text: 'yes' }] }] },
    { choices: [{ message: { content: 'yes' } }] },
  ])
    assert.equal(summarize('{}', JSON.stringify(response)).output, 'yes');
  assert.equal(
    summarize(
      '{}',
      'data: {"type":"response.output_text.delta",\ndata: "delta":"yes"}\n\n',
    ).output,
    'yes',
  );
});

test(
  'an unreachable upstream returns 502 and finalizes the call',
  { timeout: 5000 },
  async (t) => {
    const { url, config } = await setup(t, (req, res) => res.end());
    const offline = http.createServer();
    config.upstreams.codex = await listen(offline);
    await close(offline);
    const result = await fetch(url + '/p/codex/responses', {
      method: 'POST',
      body: '{"model":"fixture"}',
    });
    assert.equal(result.status, 502);
    const row = (await completed(url, 1)).rows[0];
    assert.equal(row.state, 'interrupted');
    assert.equal(row.error, 'ECONNREFUSED');
  },
);

test('unknown structured fields do not prevent preserving an upstream response', () => {
  assert.doesNotThrow(() =>
    summarize('{}', '{"output":{"message":"alternative provider shape"}}'),
  );
  assert.doesNotThrow(() => summarize('{}', '{"content":[null]}'));
});
