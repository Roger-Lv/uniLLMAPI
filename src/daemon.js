import { randomUUID, randomBytes } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { applyMacProxy } from './outbound.js';
import { createServer } from './server.js';
import { controlPath, listen } from './service.js';

process.once('message', async (config) => {
  const control = { id: randomUUID(), token: randomBytes(32).toString('hex') };
  const path = controlPath(control.id);
  let server,
    stored = false;
  try {
    applyMacProxy(config.upstreams);
    server = await createServer(config, control);
    await writeFile(path, control.token, { mode: 0o600, flag: 'wx' });
    stored = true;
    await listen(server, config.port);
    process.once('SIGTERM', () => server.close());
    process.once('SIGINT', () => server.close());
    server.once('close', () => rm(path, { force: true }).catch(() => {}));
    process.send({ ready: true });
  } catch (error) {
    if (server?.listening) server.close();
    if (stored) await rm(path, { force: true });
    if (process.connected)
      process.send({ error: error.message, code: error.code });
    process.exitCode = 1;
  }
});
