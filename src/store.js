import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { preview, summarize } from './protocol.js';

function writerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

export class Store {
  constructor(root) {
    this.root = root;
    this.calls = new Map();
  }
  async init() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const id of await readdir(this.root)) {
      if (!/^[\da-f-]{36}$/.test(id)) continue;
      try {
        const row = JSON.parse(
          await readFile(this.path(id, 'meta.json'), 'utf8'),
        );
        if (row.id !== id) continue;
        if (row.state !== 'pending') {
          this.calls.set(id, row);
          continue;
        }
        // A second launcher may scan this directory while another recorder
        // still owns the port. Never checkpoint over a live writer's record.
        if (row.writerPid && !writerExited(row.writerPid)) {
          this.calls.set(id, row);
          continue;
        }
        const recovered = await this.finalRow(
          row,
          null,
          '采集进程在调用完成前退出',
        );
        if (row.writerPid) await this.save(recovered);
        else this.calls.set(id, recovered); // Legacy records have no writer identity.
      } catch (e) {
        console.warn('跳过不可读的记录', id, e.code || e.name);
      }
    }
  }
  path(id, file) {
    return join(this.root, id, file);
  }
  async save(row) {
    const temp = this.path(row.id, 'meta-' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
      await rename(temp, this.path(row.id, 'meta.json'));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    this.calls.set(row.id, row);
  }
  async begin(fields) {
    const id = randomUUID();
    const row = {
      id,
      started: Date.now(),
      state: 'pending',
      writerPid: process.pid,
      status: null,
      duration: null,
      model: '',
      ...fields,
    };
    await mkdir(join(this.root, id), { mode: 0o700 });
    await this.save(row);
    return row;
  }
  async detail(row) {
    const [request, response] = await Promise.all([
      preview(this.path(row.id, 'request.body'), row.requestEncoding),
      preview(this.path(row.id, 'response.body'), row.responseEncoding),
    ]);
    return {
      meta: row,
      request,
      response,
      ...summarize(request.text, response.text),
    };
  }
  async finalRow(row, duration, error) {
    const { model, events, inputTokens, outputTokens, request, response } =
      await this.detail(row);
    const { writerPid, ...metadata } = row;
    return {
      ...metadata,
      duration,
      model,
      events,
      inputTokens,
      outputTokens,
      requestBytes: request.size,
      responseBytes: response.size,
      state: error ? 'interrupted' : row.status >= 400 ? 'error' : 'complete',
      error: error || null,
    };
  }
  async end(row, error) {
    await this.save(await this.finalRow(row, Date.now() - row.started, error));
  }
}
