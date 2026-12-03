import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

function optionalJSON(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('无法读取 JSON 配置 ' + path);
  }
}

export const agents = ['claude', 'codex', 'qwen'];
export function loadConfig({ foreground = false } = {}) {
  const selected = process.env.UNILLMAPI_CONFIG;
  const local = resolve('unillmapi.config.json');
  const installRoot = fileURLToPath(new URL('../', import.meta.url));
  const allowLocal = foreground || process.cwd() === resolve(installRoot);
  const path = selected
    ? resolve(selected)
    : allowLocal && existsSync(local)
      ? local
      : join(homedir(), '.unillmapi', 'config.json');
  const config = selected
    ? JSON.parse(readFileSync(path, 'utf8'))
    : optionalJSON(path);
  const port = Number(process.env.UNILLMAPI_PORT || config.port || 9428);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('端口必须为 1 到 65535');
  const auth = config.codex?.auth || 'chatgpt';
  if (!['chatgpt', 'api-key'].includes(auth))
    throw new Error('codex.auth 必须为 chatgpt 或 api-key');
  const claude =
    config.claude?.upstream ||
    process.env.ANTHROPIC_BASE_URL ||
    optionalJSON(
      join(
        process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
        'settings.json',
      ),
    ).env?.ANTHROPIC_BASE_URL ||
    'https://api.anthropic.com';
  const upstreams = {
    claude,
    codex:
      config.codex?.upstream ||
      (auth === 'chatgpt'
        ? 'https://chatgpt.com/backend-api/codex'
        : 'https://api.openai.com/v1'),
    qwen:
      config.qwen?.upstream ||
      process.env.OPENAI_BASE_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
  };
  for (const [agent, value] of Object.entries(upstreams)) {
    const u = new URL(value);
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      !(
        u.protocol === 'https:' ||
        (u.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
      )
    ) {
      throw new Error(
        agent +
          ' 的上游须为 HTTPS 或本机 HTTP 基地址，且不能含凭据、查询串或片段',
      );
    }
    if (
      ['127.0.0.1', 'localhost'].includes(u.hostname) &&
      Number(u.port) === port
    )
      throw new Error('上游不能指向采集器自身');
    upstreams[agent] = u.href.replace(/\/+$/, '');
  }
  // Older setups start "serve" with a working-directory config. A launcher
  // may reconnect to that service without adopting the project's upstreams.
  let projectPort = null;
  if (
    !selected &&
    !process.env.UNILLMAPI_PORT &&
    !allowLocal &&
    existsSync(local)
  ) {
    try {
      const candidate = Number(optionalJSON(local).port);
      if (
        Number.isInteger(candidate) &&
        candidate > 0 &&
        candidate <= 65535 &&
        candidate !== port
      )
        projectPort = { port: candidate, file: local };
    } catch {
      /* An unrelated project's config does not configure the launcher. */
    }
  }
  return {
    port,
    projectPort,
    configFile: path,
    auth,
    upstreams,
    explicitUpstream: {
      claude: Boolean(
        config.claude?.upstream || process.env.ANTHROPIC_BASE_URL,
      ),
      codex: Boolean(config.codex?.upstream || config.codex?.auth),
      qwen: Boolean(config.qwen?.upstream || process.env.OPENAI_BASE_URL),
    },
    data: process.env.UNILLMAPI_DATA
      ? resolve(process.env.UNILLMAPI_DATA)
      : config.data
        ? resolve(dirname(path), config.data)
        : join(homedir(), '.unillmapi', 'calls'),
  };
}
