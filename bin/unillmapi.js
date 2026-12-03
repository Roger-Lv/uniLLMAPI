#!/usr/bin/env node
import { spawn } from 'node:child_process';
import pkg from '../package.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import {
  ensureService,
  listen,
  serviceInfo,
  stopService,
} from '../src/service.js';
import { createServer } from '../src/server.js';
import { agents, loadConfig } from '../src/config.js';

async function main() {
  const [cmd = 'serve', raw, ...args] = process.argv.slice(2);
  if (['--version', '-v'].includes(cmd)) {
    console.log(pkg.version);
    return;
  }
  if (['--help', '-h', 'help'].includes(cmd)) {
    console.log(
      [
        'unillmapi run <claude|codex|qwen|qcode> [原 CLI 参数]  启动客户端并采集调用',
        'unillmapi start      在后台启动采集服务',
        'unillmapi status     查看服务、记录目录及调用数',
        'unillmapi stop       停止后台服务',
        'unillmapi serve      在前台运行采集服务',
        '配置：UNILLMAPI_CONFIG / UNILLMAPI_PORT / UNILLMAPI_DATA',
      ].join('\n'),
    );
    return;
  }
  const agent = raw === 'qcode' ? 'qwen' : raw;
  if (
    !['run', 'start', 'status', 'stop', 'serve'].includes(cmd) ||
    (cmd === 'run' ? !agents.includes(agent) : raw !== undefined)
  )
    throw new Error('用法见 unillmapi --help');
  if (
    cmd === 'run' &&
    agent === 'claude' &&
    args.some((a) => a === '--settings' || a.startsWith('--settings='))
  )
    throw new Error(
      '启动器需要使用 --settings。自定义设置请用 README 中的手工接入方式。',
    );
  const config = loadConfig({ foreground: cmd === 'serve' });
  if (config.projectPort) {
    const candidate = config.projectPort;
    const running = await serviceInfo(
      'http://127.0.0.1:' + candidate.port,
    ).catch(() => null);
    if (
      running &&
      (!running.configFile || running.configFile === candidate.file)
    )
      config.port = candidate.port;
  }
  const origin = 'http://127.0.0.1:' + config.port;
  if (cmd === 'serve') {
    const server = await createServer(config);
    await listen(server, config.port);
    console.log('UniLLMAPI · ' + origin + '\n记录目录 ' + config.data);
    return;
  }
  if (cmd === 'status' || cmd === 'stop') {
    const info = await serviceInfo(origin);
    if (!info) {
      console.log('采集服务未运行 · ' + origin);
      if (cmd === 'status') process.exitCode = 1;
      return;
    }
    if (cmd === 'stop') {
      await stopService(origin, info);
      console.log('后台采集服务已停止');
    } else {
      console.log('面板 ' + origin);
      if (info.version) console.log('服务版本 ' + info.version);
      if (info.data)
        console.log('记录目录 ' + info.data + '\n已记录调用 ' + info.calls);
      for (const name of info.agents)
        console.log(name + ' → ' + info.upstreams[name]);
    }
    return;
  }
  const info = await ensureService(config, origin);
  if (cmd === 'start') {
    console.log('采集服务已就绪 · ' + origin);
    if (info.data) console.log('记录目录 ' + info.data);
    return;
  }
  if (
    config.explicitUpstream[agent] &&
    (info.upstreams[agent] !== config.upstreams[agent] ||
      (agent === 'codex' && info.auth !== config.auth))
  ) {
    throw new Error(
      '运行中服务的 ' +
        agent +
        ' 上游与当前配置不同。请用同一配置重启服务，或设置 UNILLMAPI_PORT 使用另一个端口。',
    );
  }
  const runId = randomUUID();
  const url = origin + '/p/' + agent + '/r/' + runId;
  // CLI HTTP clients can inherit a desktop or corporate proxy even for loopback.
  const bypass = [
    process.env.NO_PROXY,
    process.env.no_proxy,
    '127.0.0.1',
    'localhost',
  ]
    .filter(Boolean)
    .join(',');
  const env = { ...process.env, NO_PROXY: bypass, no_proxy: bypass };
  const flags = [];
  if (agent === 'claude') {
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
  console.error('本次调用面板 ' + origin + '/?run=' + runId);
  const child = spawn(agent, [...flags, ...args], { env, stdio: 'inherit' });
  const handlers = new Map();
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const handler = () => child.kill(sig);
    handlers.set(sig, handler);
    process.on(sig, handler);
  }
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', (error) =>
        reject(
          error.code === 'ENOENT'
            ? new Error(
                '找不到 ' +
                  agent +
                  ' 命令。请先安装对应客户端，并确认终端可以直接运行 ' +
                  agent +
                  '。',
              )
            : error,
        ),
      );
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
