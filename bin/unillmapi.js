#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from '../src/server.js';
import { agents, loadConfig } from '../src/config.js';

async function main() {
  const [cmd = 'serve', raw, ...args] = process.argv.slice(2);
  if (['--help', '-h', 'help'].includes(cmd)) {
    console.log(
      'unillmapi serve\nunillmapi run <claude|codex|qwen|qcode> [原 CLI 参数]\n配置：UNILLMAPI_CONFIG / UNILLMAPI_PORT / UNILLMAPI_DATA',
    );
    return;
  }
  const config = loadConfig();
  const origin = 'http://127.0.0.1:' + config.port;
  if (cmd === 'serve') {
    const server = await createServer(config);
    server.once('error', (e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
    server.listen(config.port, '127.0.0.1', () =>
      console.log('UniLLMAPI · ' + origin + '\n记录目录 ' + config.data),
    );
    return;
  }
  const agent = raw === 'qcode' ? 'qwen' : raw;
  if (cmd !== 'run' || !agents.includes(agent))
    throw new Error('用法见 unillmapi --help');
  const info = await fetch(origin + '/api/info', {
    signal: AbortSignal.timeout(3000),
  })
    .then((r) => r.json())
    .catch(() => null);
  if (info?.app !== 'unillmapi')
    throw new Error('请先启动采集服务：unillmapi serve');
  const url = origin + '/p/' + agent + '/r/' + randomUUID();
  const env = { ...process.env };
  const flags = [];
  if (agent === 'claude') {
    if (args.some((a) => a === '--settings' || a.startsWith('--settings=')))
      throw new Error(
        '启动器需要使用 --settings。自定义设置请用 README 中的手工接入方式。',
      );
    env.ANTHROPIC_BASE_URL = url;
    flags.push(
      '--settings',
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }),
    );
  } else if (agent === 'codex') {
    const provider = {
      name: 'UniLLMAPI',
      base_url: url,
      wire_api: 'responses',
      supports_websockets: false,
    };
    if (info.auth === 'chatgpt') provider.requires_openai_auth = true;
    else provider.env_key = 'OPENAI_API_KEY';
    flags.push('-c', 'model_provider="unillmapi"');
    for (const [key, value] of Object.entries(provider))
      flags.push(
        '-c',
        'model_providers.unillmapi.' + key + '=' + JSON.stringify(value),
      );
  } else {
    flags.push('--auth-type', 'openai', '--openai-base-url', url);
    env.OPENAI_BASE_URL = url;
  }
  const child = spawn(agent, [...flags, ...args], { env, stdio: 'inherit' });
  const handlers = new Map();
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const handler = () => child.kill(sig);
    handlers.set(sig, handler);
    process.on(sig, handler);
  }
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, sig) =>
        resolve(code ?? (sig === 'SIGINT' ? 130 : 143)),
      );
    });
    process.exitCode = code;
  } finally {
    for (const [sig, h] of handlers) process.off(sig, h);
  }
}
main().catch((e) => {
  console.error('UniLLMAPI:', e.message);
  process.exitCode = 1;
});
