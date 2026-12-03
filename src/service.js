import { fork } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export function controlPath(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('服务标识无效');
  return join(tmpdir(), 'unillmapi-' + id + '.ctl');
}

export async function serviceInfo(origin) {
  let response;
  try {
    response = await fetch(origin + '/api/info', {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw new Error(
      '无法确认本机采集服务 ' + origin + '，请检查端口和服务状态。',
      { cause: error },
    );
  }
  const info = response.ok && (await response.json().catch(() => null));
  if (
    info?.app !== 'unillmapi' ||
    !info.upstreams ||
    !Array.isArray(info.agents)
  )
    throw new Error(
      origin + ' 已被其他服务占用。可用 UNILLMAPI_PORT 选择端口。',
    );
  return info;
}

export async function ensureService(config, origin) {
  const active = await serviceInfo(origin);
  if (active) return active;

  // The recorder receives a resolved configuration. Model credentials stay in
  // the CLI process until a request is forwarded.
  const env = {};
  for (const key of [
    'SystemRoot',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'TZ',
    'https_proxy',
    'HTTPS_PROXY',
    'all_proxy',
    'ALL_PROXY',
    'no_proxy',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_USE_SYSTEM_CA',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = fork(
    fileURLToPath(new URL('./daemon.js', import.meta.url)),
    [],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      cwd: tmpdir(),
      env,
      execArgv: [],
    },
  );
  try {
    const ready = new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', (code) =>
        reject(new Error('采集服务启动失败，退出码 ' + code)),
      );
    });
    child.send(config);
    const result = await ready;
    // A concurrent launcher may have bound the port first.
    if (result.error && result.code !== 'EADDRINUSE')
      throw new Error(result.error);
    const info = await serviceInfo(origin);
    if (!info) throw new Error('采集服务启动后未能连接 ' + origin);
    return info;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

export async function stopService(origin, info) {
  if (!info?.controlId)
    throw new Error('服务由前台 serve 启动。请在启动服务的终端按 Ctrl+C。');
  const file = await open(
    controlPath(info.controlId),
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
  );
  let token;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size !== 64 ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    )
      throw new Error('后台服务的本机启动凭据无效');
    token = await file.readFile('utf8');
    if (!/^[a-f0-9]{64}$/.test(token))
      throw new Error('后台服务的本机启动凭据无效');
  } finally {
    await file.close();
  }
  const result = await fetch(origin + '/api/service/stop', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
    headers: { 'x-unillmapi-control': token },
  });
  if (!result.ok) {
    const body = await result.json().catch(() => ({}));
    throw new Error(body.error || '服务未能停止');
  }
}

export async function listen(server, port) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
}
