import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { createServer } from '../src/server.js';

const lanes = 24;
const shortCalls = 600;
const frames = 121;
const agents = ['claude', 'codex', 'qwen'];
const endpoints = ['/v1/messages', '/responses', '/chat/completions'];
const digest = (body) => createHash('sha256').update(body).digest('hex');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
  if (!server?.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}
async function bytes(stream) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}
async function pooled(items, task) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (const item of queue) await task(item);
    }),
  );
}
function post(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      async (res) => {
        try {
          resolve({ status: res.statusCode, body: await bytes(res) });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
function event(protocol, text) {
  const messages = [
    { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    { type: 'response.output_text.delta', delta: text },
    { choices: [{ delta: { content: text } }] },
  ];
  return 'data: ' + JSON.stringify(messages[protocol]) + '\n\n';
}

test(
  'mixed traffic, minute-long SSE, raw downloads after restart',
  { timeout: 150_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'unillmapi-soak-'));
    const run = agents.map(() => randomUUID());
    const expected = new Map();
    const observed = new Map();
    const fixture = http.createServer(async (req, res) => {
      const received = await bytes(req);
      const { seq } = JSON.parse(received);
      const protocol = seq % 3;
      const status = seq >= 3 && seq % 15 === 0 ? 429 : 200;
      const bodyHash = createHash('sha256');
      if (seq < 3) {
        res.writeHead(status, { 'content-type': 'text/event-stream' });
        for (let n = 0; n < frames; n++) {
          const frame = event(protocol, '片段 ' + n + '🌱');
          bodyHash.update(frame);
          res.write(frame);
          if (n + 1 < frames) await delay(500);
        }
        res.end();
      } else {
        const zipped = seq % 2 === 0;
        const json = JSON.stringify(
          status === 429
            ? { error: { message: 'fixture rate limit' } }
            : { output_text: 'fixture ' + seq },
        );
        const body = zipped ? gzipSync(json) : Buffer.from(json);
        res.writeHead(status, {
          'content-type': 'application/json',
          ...(zipped ? { 'content-encoding': 'gzip' } : {}),
        });
        bodyHash.update(body);
        res.end(body);
      }
      observed.set(seq, {
        request: digest(received),
        response: bodyHash.digest('hex'),
        status,
        path: req.url,
      });
    });
    let recorder;
    t.after(async () => {
      await Promise.all([close(recorder), close(fixture)]);
      await rm(root, { recursive: true, force: true });
    });
    const upstream = await listen(fixture);
    const config = {
      data: root,
      auth: 'api-key',
      upstreams: Object.fromEntries(agents.map((a) => [a, upstream])),
    };
    recorder = await createServer(config);
    let origin = await listen(recorder);
    const info = async (path) => {
      const res = await fetch(origin + path);
      assert.equal(res.status, 200);
      return res.json();
    };
    async function submit(seq) {
      const which = seq % 3;
      const data = Buffer.from(
        JSON.stringify({
          model: 'fixture-' + seq,
          seq,
          input: '中文😀'.repeat(2 + (seq % 75)),
        }),
      );
      const result = await post(
        origin + '/p/' + agents[which] + '/r/' + run[which] + endpoints[which],
        data,
      );
      const observedCall = observed.get(seq);
      assert.ok(observedCall);
      assert.equal(observedCall.path, endpoints[which]);
      assert.equal(observedCall.status, result.status);
      assert.equal(observedCall.request, digest(data));
      assert.equal(observedCall.response, digest(result.body));
      expected.set('fixture-' + seq, {
        ...observedCall,
        agent: agents[which],
        run: run[which],
      });
    }
    const started = Date.now();
    let polls = 0;
    const dashboard = async () => {
      for (let n = 0; n < 60; n++) {
        await delay(1000);
        const live = await info('/api/calls?run=' + run[1]);
        assert.ok(live.rows.every((row) => row.runId === run[1]));
        const stream = live.rows.find(
          (row) => row.state === 'pending' && row.responseBytes > 0,
        );
        if (stream) {
          const detail = await info('/api/calls/' + stream.id);
          assert.equal(detail.meta.id, stream.id);
        }
        polls++;
      }
    };
    const traffic = async () => {
      const sequences = Array.from({ length: shortCalls }, (_, i) => i + 3);
      await pooled(sequences, async (seq) => {
        // An initial burst, then repeated waves alongside the three open streams.
        const due = Math.max(0, Math.floor((seq - 123) / lanes)) * 3000;
        await delay(Math.max(0, started + due - Date.now()));
        await submit(seq);
      });
    };
    await Promise.all([
      submit(0),
      submit(1),
      submit(2),
      traffic(),
      dashboard(),
    ]);
    const total = shortCalls + 3;
    async function rows() {
      const all = [];
      for (let offset = 0; offset < total; offset += 100) {
        const page = await info('/api/calls?offset=' + offset);
        assert.equal(page.total, total);
        all.push(...page.rows);
      }
      return all;
    }
    let finished = await rows();
    for (
      let n = 0;
      finished.some((r) => r.state === 'pending') && n < 100;
      n++
    ) {
      await delay(20);
      finished = await rows();
    }
    assert.ok(finished.every((r) => r.state !== 'pending'));
    await close(recorder);
    recorder = await createServer(config);
    origin = await listen(recorder);
    const restored = await rows();
    assert.equal(expected.size, total);
    assert.equal(new Set(restored.map((r) => r.id)).size, total);
    assert.deepEqual(
      new Set(restored.map((r) => r.model)),
      new Set(expected.keys()),
    );
    assert.deepEqual(
      restored.map((r) => r.id).sort(),
      finished.map((r) => r.id).sort(),
    );
    await pooled(restored, async (row) => {
      const call = expected.get(row.model);
      assert.ok(call);
      assert.equal(row.agent, call.agent);
      assert.equal(row.runId, call.run);
      assert.equal(row.status, call.status);
      assert.equal(row.state, call.status === 429 ? 'error' : 'complete');
      const path = origin + '/api/calls/' + row.id;
      for (const type of ['request', 'response']) {
        const res = await fetch(path + '/' + type);
        assert.equal(res.status, 200);
        const data = Buffer.from(await res.arrayBuffer());
        assert.equal(data.length, row[type + 'Bytes']);
        assert.equal(digest(data), call[type]);
      }
      if (['fixture-0', 'fixture-1', 'fixture-2'].includes(row.model)) {
        assert.equal(row.events, frames);
        const detail = await info('/api/calls/' + row.id);
        assert.equal(
          detail.output,
          Array.from({ length: frames }, (_, n) => '片段 ' + n + '🌱').join(''),
        );
      }
    });
    t.diagnostic(
      JSON.stringify({
        calls: total,
        shortCallConcurrency: lanes,
        longStreams: 3,
        eventsPerStream: frames,
        dashboardPolls: polls,
        expected429s: restored.filter((r) => r.status === 429).length,
        verifiedDownloads: 2 * total,
        elapsedSeconds: (Date.now() - started) / 1000,
      }),
    );
  },
);
