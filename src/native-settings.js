import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseTOML } from 'smol-toml';

async function settings(path, parse) {
  try {
    return parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    // A parse error can include source text. Only report the file name.
    throw new Error('无法确认客户端配置 ' + path + '。');
  }
}

export async function nativeRouteReason(agent, args, info) {
  if (agent === 'codex' && !args.includes('--ignore-user-config')) {
    const paths = new Set([
      join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
      join(process.cwd(), '.codex', 'config.toml'),
    ]);
    for (const path of paths) {
      const cfg = await settings(path, parseTOML);
      if (cfg.profile) return 'Codex 配置选择了 profile。';
      const name = cfg.model_provider;
      if (!name || name === 'openai') continue;
      const provider = cfg.model_providers?.[name];
      if (
        !provider ||
        Object.keys(provider).some(
          (key) =>
            ![
              'name',
              'base_url',
              'env_key',
              'wire_api',
              'supports_websockets',
              'requires_openai_auth',
            ].includes(key),
        ) ||
        provider.base_url?.replace(/\/+$/, '') !== info.upstreams.codex ||
        provider.wire_api !== 'responses' ||
        (info.auth === 'api-key'
          ? provider.env_key !== 'OPENAI_API_KEY'
          : !provider.requires_openai_auth)
      ) {
        return 'Codex 配置中的模型服务或认证与采集器不同。';
      }
    }
  }
  if (agent !== 'qwen') return;
  const paths = new Set([
    join(process.env.QWEN_HOME || join(homedir(), '.qwen'), 'settings.json'),
    join(process.cwd(), '.qwen', 'settings.json'),
  ]);
  let auth;
  for (const path of paths) {
    const cfg = await settings(path, JSON.parse);
    auth = cfg.security?.auth?.selectedType ?? auth;
    if (cfg.modelProviders?.openai?.some((p) => p.baseUrl))
      return 'Qwen 的模型配置有独立基地址。';
  }
  const explicit = args.some(
    (arg) => arg === '--auth-type' || arg.startsWith('--auth-type='),
  );
  if (explicit) return;
  if (auth && auth !== 'openai') return 'Qwen 已选择其他认证方式。';
  if (
    !auth &&
    !process.env.OPENAI_API_KEY &&
    !args.some(
      (arg) =>
        arg === '--openai-api-key' || arg.startsWith('--openai-api-key='),
    )
  )
    return '请先在 Qwen 中设置 OpenAI 兼容认证。';
}
