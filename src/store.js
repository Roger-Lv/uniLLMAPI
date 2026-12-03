import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { preview, summarize } from './protocol.js';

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
        if (row.state === 'pending') row.state = 'interrupted';
        this.calls.set(id, row);
      } catch (e) {
        console.warn('跳过不可读的记录', id, e.code || e.name);
      }
    }
  }
  path(id, file) {
    return join(this.root, id, file);
  }
  async save(row) {
    const temp = this.path(row.id, 'meta.tmp');
    await writeFile(temp, JSON.stringify(row), { mode: 0o600 });
    await rename(temp, this.path(row.id, 'meta.json'));
    this.calls.set(row.id, row);
  }
  async begin(fields) {
    const id = randomUUID();
    const row = {
      id,
      started: Date.now(),
      state: 'pending',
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
  async end(row, error) {
    const duration = Date.now() - row.started;
    const { model, events, inputTokens, outputTokens, request, response } =
      await this.detail(row);
    await this.save({
      ...row,
      duration,
      model,
      events,
      inputTokens,
      outputTokens,
      requestBytes: request.size,
      responseBytes: response.size,
      state: error ? 'interrupted' : row.status >= 400 ? 'error' : 'complete',
      error: error || null,
    });
  }
}
