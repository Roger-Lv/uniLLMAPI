#!/usr/bin/env node
import { spawn } from 'node:child_process';
import pkg from '../package.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  ensureService,
  listen,
  serviceInfo,
  stopService,
} from '../src/service.js';
import { applyMacProxy } from '../src/outbound.js';
import { nativeRouteReason } from '../src/native-settings.js';
import { createServer } from '../src/server.js';
import { agents, loadConfig } from '../src/config.js';

async function recorderConfig(cmd) {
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
  return config;
}

// Respect explicit native routing choices when the terminal hook is enabled.
function hasNativeRoute(agent, args) {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  if (agent === 'qwen') {
    return options.some((arg, index) => {
      if (arg === '--openai-base-url' || arg.startsWith('--openai-base-url='))
        return true;
      if (arg === '--auth-type') return options[index + 1] !== 'openai';
      return arg.startsWith('--auth-type=') && arg !== '--auth-type=openai';
    });
  }
  if (agent !== 'codex') return false;
  return options.some((arg, index) => {
    if (
      ['-p', '--profile', '--oss', '--local-provider'].includes(arg) ||
      arg.startsWith('--profile=') ||
      arg.startsWith('--local-provider=')
    )
      return true;
    const assignment =
      arg === '-c' || arg === '--config'
        ? options[index + 1]
        : arg.startsWith('--config=')
          ? arg.slice('--config='.length)
          : arg.startsWith('-c')
            ? arg.slice(2)
            : '';
    return /^(?:model_provider\s*=|model_providers\.)/.test(
      (assignment || '').trim(),
    );
  });
}

function direct(agent, args, reason) {
  if (reason) console.error('UniLLMAPI：此次按原命令启动，不采集。' + reason);
  return launch(agent, args, process.env);
}

async function main() {
  const [cmd = 'serve', raw, ...args] = process.argv.slice(2);
  if (cmd === 'shell-hook') {
    if (raw !== undefined) throw new Error('用法：unillmapi shell-hook');
    process.stdout.write(
      await readFile(new URL('../src/terminal-hook.sh', import.meta.url)),
    );
    return;
  }
  if (['--version', '-v'].includes(cmd)) {
    console.log(pkg.version);
    return;
  }
  if (['--help', '-h', 'help'].includes(cmd)) {
    console.log(
      [
        'unillmapi run <claude|codex|qwen|qcode> [原 CLI 参数]  启动客户端并采集调用',
        'unillmapi shell-hook  输出适用于 Bash / Zsh 的原命令采集脚本',
        'unillmapi auto <客户端> [参数]  仅在服务已运行时接入',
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
    !['auto', 'run', 'start', 'status', 'stop', 'serve'].includes(cmd) ||
    (['auto', 'run'].includes(cmd)
      ? !agents.includes(agent)
      : raw !== undefined)
  )
    throw new Error('用法见 unillmapi --help');
  let config, info;
  try {
    config = await recorderConfig(cmd);
    if (cmd === 'auto')
      info = await serviceInfo('http://127.0.0.1:' + config.port);
  } catch (error) {
    if (cmd !== 'auto') throw error;
    return direct(agent, args, error.message);
  }
  if (cmd === 'auto' && !info) return direct(agent, args);
  if (cmd === 'auto' && hasNativeRoute(agent, args))
    return direct(
      agent,
      args,
      '参数中指定了客户端 provider、profile 或基地址。',
    );
  if (cmd === 'auto') {
    let reason;
    try {
      reason = await nativeRouteReason(agent, args, info);
    } catch (error) {
      reason = error.message;
    }
    if (reason) return direct(agent, args, reason);
  }
  const origin = 'http://127.0.0.1:' + config.port;
  if (cmd === 'serve') {
    applyMacProxy(config.upstreams);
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
  if (
    agent === 'claude' &&
    args.some((arg) => arg === '--settings' || arg.startsWith('--settings='))
  ) {
    const reason =
      '启动器需要使用 --settings。自定义设置请用 README 中的手工接入方式。';
    if (cmd === 'auto') return direct(agent, args, reason);
    throw new Error(reason);
  }
  // Auto probes only. Never restart the service during a concurrent stop.
  if (cmd !== 'auto') info = await ensureService(config, origin);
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
    const reason =
      '运行中服务的 ' +
      agent +
      ' 上游与当前配置不同。请用同一配置重启服务，或设置 UNILLMAPI_PORT 使用另一个端口。';
    if (cmd === 'auto') return direct(agent, args, reason);
    throw new Error(reason);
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
    if (
      !args.some(
        (arg) => arg === '--auth-type' || arg.startsWith('--auth-type='),
      )
    )
      flags.push('--auth-type', 'openai');
    flags.push('--openai-base-url', url);
    env.OPENAI_BASE_URL = url;
  }
  console.error('本次调用面板 ' + origin + '/?run=' + runId);
  return launch(agent, [...flags, ...args], env);
}

async function launch(agent, args, env) {
  const child = spawn(agent, args, { env, stdio: 'inherit' });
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
