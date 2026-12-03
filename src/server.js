import http from 'node:http';
import pkg from '../package.json' with { type: 'json' };
import https from 'node:https';
import { open, readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { outboundAgents } from './outbound.js';
import { Store } from './store.js';
import { agents } from './config.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/demo.json', ['demo.json', 'application/json']],
]);
const hop = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
];
function headers(input) {
  const drop = new Set([
    ...hop,
    ...String(input.connection || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim()),
  ]);
  return Object.fromEntries(
    Object.entries(input).filter(([k]) => !drop.has(k)),
  );
}
function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function relay(source, dest, path, progress) {
  if (!path) return pipeline(source, dest);
  const file = await open(path, 'wx', 0o600);
  const tap = new Transform({
    transform(chunk, _, cb) {
      file.writeFile(chunk).then(() => {
        progress(chunk.length);
        cb(null, chunk);
      }, cb);
    },
  });
  try {
    await pipeline(source, tap, dest);
  } finally {
    await file.close();
  }
}

async function forward(req, res, route, config, store, url, outbound) {
  const [, agent, runId, endpoint] = route;
  const suffix = '/' + endpoint;
  const capture =
    req.method === 'POST' &&
    ['messages', 'responses', 'chat/completions'].includes(endpoint);
  const auxiliary =
    (req.method === 'GET' && /^models(?:\/[\w.:-]+)?$/.test(endpoint)) ||
    (req.method === 'POST' &&
      ['messages/count_tokens', 'v1/messages/count_tokens'].includes(endpoint));
  const anthropic =
    agent === 'claude' && req.method === 'POST' && endpoint === 'v1/messages';
  if (
    !capture &&
    !anthropic &&
    !auxiliary &&
    !(req.method === 'GET' && endpoint === 'v1/models')
  )
    return json(res, 404, { error: '未支持的模型端点' });
  const upstream = new URL(config.upstreams[agent] + suffix + url.search);
  const row =
    capture || anthropic
      ? await store.begin({
          agent,
          runId: runId || null,
          endpoint: suffix,
          requestBytes: 0,
          responseBytes: 0,
          requestEncoding: req.headers['content-encoding'] || null,
        })
      : null;
  let outgoing, err, download;
  try {
    const transport = upstream.protocol === 'https:' ? https : http;
    outgoing = transport.request(upstream, {
      method: req.method,
      headers: headers(req.headers),
      agent: outbound,
    });
    const abort = () => {
      if (!res.writableFinished) outgoing.destroy(new Error('下游连接关闭'));
    };
    res.once('close', abort);
    const responseReady = new Promise((resolve, reject) => {
      outgoing.once('response', resolve);
      outgoing.once('error', reject);
    });
    const upload = relay(
      req,
      outgoing,
      row && store.path(row.id, 'request.body'),
      (size) => {
        row.requestBytes += size;
      },
    );
    download = responseReady.then(async (incoming) => {
      if (row) {
        row.status = incoming.statusCode;
        row.responseEncoding = incoming.headers['content-encoding'] || null;
        row.contentType = incoming.headers['content-type'] || null;
        // Recover the status and content encoding even if the stream is cut short.
        await store.save(row);
      }
      res.writeHead(incoming.statusCode, headers(incoming.headers));
      res.flushHeaders();
      await relay(
        incoming,
        res,
        row && store.path(row.id, 'response.body'),
        (size) => {
          row.responseBytes += size;
        },
      );
    });
    try {
      await Promise.all([upload, download]);
    } catch (e) {
      outgoing.destroy();
      await Promise.allSettled([upload, download]);
      throw e;
    } finally {
      res.off('close', abort);
    }
  } catch (e) {
    err = e.code || e.message;
    if (!res.headersSent && !res.destroyed)
      json(res, 502, { error: '上游连接失败', code: err });
    else if (!res.writableEnded) res.destroy();
  } finally {
    if (row) await store.end(row, err);
  }
}

export async function createServer(config, control = null) {
  const outbound = outboundAgents(config.upstreams);
  const store = new Store(config.data);
  await store.init();
  let forwarding = 0;
  const server = http.createServer(async (req, res) => {
    try {
      const port = server.address().port;
      const hosts = ['127.0.0.1:' + port, 'localhost:' + port];
      if (
        !hosts.includes(req.headers.host) ||
        (req.headers.origin &&
          !hosts.map((h) => 'http://' + h).includes(req.headers.origin))
      )
        return json(res, 403, { error: '仅允许本机同源访问' });
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = url.pathname.match(
        /^\/p\/(claude|codex|qwen)\/(?:r\/([a-f0-9-]{36})\/)?([A-Za-z0-9_.:/-]+)$/,
      );
      if (route) {
        forwarding++;
        try {
          return await forward(
            req,
            res,
            route,
            config,
            store,
            url,
            outbound[route[1]],
          );
        } finally {
          forwarding--;
        }
      }
      if (url.pathname === '/api/service/stop' && req.method === 'POST') {
        if (!control || req.headers['x-unillmapi-control'] !== control.token)
          return json(res, 403, { error: '停止服务需要本机启动凭据' });
        if (forwarding)
          return json(res, 409, {
            error: '仍有请求正在转发。请在调用结束后停止服务。',
          });
        server.close();
        return json(res, 200, { stopped: true });
      }
      if (req.method !== 'GET') return json(res, 405, { error: '仅支持 GET' });
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader(
        'content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
      if (url.pathname === '/api/info')
        return json(res, 200, {
          app: 'unillmapi',
          version: pkg.version,
          data: config.data,
          configFile: config.configFile,
          calls: store.calls.size,
          controlId: control?.id ?? null,
          port,
          agents,
          auth: config.auth,
          upstreams: config.upstreams,
        });
      if (url.pathname === '/api/calls') {
        const run = url.searchParams.get('run');
        const rows = [...store.calls.values()]
          .filter((r) => !run || r.runId === run)
          .sort((a, b) => b.started - a.started);
        const query = (url.searchParams.get('q') || '').toLowerCase();
        const agent = url.searchParams.get('agent');
        const filtered = rows.filter(
          (r) =>
            (!agent || r.agent === agent) &&
            (!query ||
              [r.model, r.id, r.runId, r.endpoint, r.status].some((v) =>
                String(v ?? '')
                  .toLowerCase()
                  .includes(query),
              )),
        );
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        const finished = rows.filter((r) => r.state !== 'pending');
        const timed = finished.filter((r) => Number.isFinite(r.duration));
        const counts = rows
          .flatMap((r) => [r.inputTokens, r.outputTokens])
          .filter(Number.isFinite);
        const stats = {
          total: rows.length,
          success: finished.length
            ? finished.filter((r) => r.state === 'complete').length /
              finished.length
            : null,
          latency: timed.length
            ? timed.reduce((acc, r) => acc + r.duration, 0) / timed.length
            : null,
          tokens: counts.length ? counts.reduce((a, b) => a + b, 0) : null,
        };
        return json(res, 200, {
          total: filtered.length,
          stats,
          rows: filtered.slice(offset, offset + 100),
        });
      }
      const match = url.pathname.match(
        /^\/api\/calls\/([a-f0-9-]{36})(?:\/(request|response))?$/,
      );
      if (match && store.calls.has(match[1])) {
        const row = store.calls.get(match[1]);
        if (!match[2]) return json(res, 200, await store.detail(row));
        const file = store.path(row.id, match[2] + '.body');
        const size = (await stat(file)).size;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': size,
          'content-disposition':
            'attachment; filename="' + row.id + '-' + match[2] + '.body"',
        });
        return await pipeline(createReadStream(file), res);
      }
      const asset = assets.get(url.pathname);
      if (asset) {
        const content = await readFile(
          fileURLToPath(new URL('../web/' + asset[0], import.meta.url)),
        );
        res.writeHead(200, {
          'content-type': asset[1] + '; charset=utf-8',
          'cache-control': 'no-cache',
        });
        return res.end(content);
      }
      json(res, 404, { error: '记录或路径不存在' });
    } catch (e) {
      if (!res.headersSent && !res.destroyed)
        json(res, e.code === 'ENOENT' ? 404 : 500, {
          error: e.code || '处理请求失败',
        });
      else res.destroy();
    }
  });
  server.once('close', () => {
    for (const agent of new Set(Object.values(outbound))) agent.destroy();
  });
  return server;
}
