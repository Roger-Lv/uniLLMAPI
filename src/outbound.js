import { execFileSync } from 'node:child_process';
import { BlockList, isIP } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';

// Only run in the recorder process. The native CLIs keep their own environment.
export function applyMacProxy(upstreams) {
  if (
    process.platform !== 'darwin' ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.all_proxy ||
    process.env.ALL_PROXY ||
    !Object.values(upstreams).some((u) => u.startsWith('https:'))
  )
    return;
  let settings;
  try {
    settings = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return;
  }
  const defaults = macProxyDefaults(settings, upstreams);
  if (!defaults) return;
  process.env.https_proxy = defaults.proxy;
  const bypass = [
    process.env.no_proxy || process.env.NO_PROXY || '',
    ...defaults.bypass,
  ].join(',');
  process.env.no_proxy = bypass.split(/[,\s]+/).includes('*') ? '*' : bypass;
}

export function macProxyDefaults(settings, upstreams) {
  if (
    !/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(settings) ||
    /^\s*(ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)\s*:\s*1\s*$/m.test(
      settings,
    )
  )
    return null;
  const host = settings.match(/^\s*HTTPSProxy\s*:\s*(\S+)\s*$/m)?.[1];
  const port = Number(settings.match(/^\s*HTTPSPort\s*:\s*(\d+)\s*$/m)?.[1]);
  if (
    !host ||
    !/^[\w.:[\]-]+$/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return null;
  const exceptions =
    settings.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/)?.[1] || '';
  const bypass = Array.from(
    exceptions.matchAll(/^\s*\d+\s*:\s*(\S+)\s*$/gm),
    (m) => m[1],
  );
  const simple =
    bypass.includes('<local>') ||
    /^\s*ExcludeSimpleHostnames\s*:\s*1\s*$/m.test(settings);
  const ranges = new BlockList();
  for (const entry of bypass) {
    const [network, prefix] = entry.split('/');
    const family = isIP(network);
    if (
      family &&
      /^\d+$/.test(prefix) &&
      Number(prefix) <= (family === 4 ? 32 : 128)
    )
      ranges.addSubnet(network, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
  }
  for (const base of Object.values(upstreams)) {
    const { hostname } = new URL(base);
    const address = hostname.replace(/^\[|\]$/g, '');
    const family = isIP(address);
    if (
      (simple && !family && !address.includes('.')) ||
      (family && ranges.check(address, family === 4 ? 'ipv4' : 'ipv6'))
    )
      bypass.push(hostname);
  }
  return {
    proxy:
      'http://' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port,
    bypass,
  };
}

export function outboundAgents(upstreams) {
  const byClient = {};
  const shared = new Map();
  for (const [client, base] of Object.entries(upstreams)) {
    const url = new URL(base);
    if (
      url.protocol !== 'https:' ||
      url.hostname === 'localhost' ||
      url.hostname === '[::1]' ||
      (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'))
    )
      continue;
    const proxy = getProxyForUrl(url);
    if (!proxy) continue;
    if (!/^https?:\/\//i.test(proxy))
      throw new Error('上游 HTTPS 出口需要 HTTP 或 HTTPS 代理地址');
    if (!shared.has(proxy))
      shared.set(proxy, new HttpsProxyAgent(proxy, { keepAlive: true }));
    byClient[client] = shared.get(proxy);
  }
  return byClient;
}
