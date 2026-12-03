const $ = (id) => document.getElementById(id);
const names = { claude: 'Claude Code', codex: 'Codex', qwen: 'Qwen Code' };
const urlRun = new URLSearchParams(location.search).get('run');
let runId = /^[a-f0-9-]{36}$/.test(urlRun || '') ? urlRun : '';
let loadingFor = null;
function filterRun(id) {
  runId = id;
  const url = new URL(location.href);
  if (id) url.searchParams.set('run', id);
  else url.searchParams.delete('run');
  history.replaceState(null, '', url);
  offset = 0;
  refresh();
}
$('clearRun').onclick = () => filterRun('');
const labels = { interrupted: '中断', pending: '进行中', error: '错误' };
let mode = 'live',
  selected = null,
  current = null,
  tab = 'request',
  samples = [],
  offset = 0;
let rows = [],
  lastList = '',
  listVersion = 0,
  detailVersion = 0,
  info = null;
const elapsed = (n) =>
  n == null
    ? '—'
    : n < 1000
      ? Math.round(n) + ' ms'
      : (n / 1000).toFixed(2) + ' s';
const time = (n) => new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
function node(tag, txt, cls) {
  const element = document.createElement(tag);
  if (txt != null) element.textContent = txt;
  if (cls) element.className = cls;
  return element;
}
async function get(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
function stateTag(r) {
  return node(
    'span',
    labels[r.state] || r.status || '—',
    'state ' +
      (r.state === 'pending' ? 'pending' : r.state === 'complete' ? '' : 'bad'),
  );
}
function drawList() {
  const target = $('calls');
  const top = target.scrollTop;
  target.replaceChildren();
  for (const r of rows) {
    const btn = node('button', null, 'call');
    btn.setAttribute('aria-pressed', String(r.id === selected));
    const head = node('span', null, 'rowtop');
    head.append(node('strong', r.model || r.endpoint), stateTag(r));
    const foot = node('span', null, 'rowbottom');
    foot.append(
      node('span', names[r.agent]),
      node('span', time(r.started) + ' · ' + elapsed(r.duration)),
    );
    btn.append(head, foot);
    btn.onclick = () => pick(r.id);
    target.append(btn);
  }
  if (!rows.length)
    target.append(
      node(
        'p',
        $('search').value || $('agent').value
          ? '没有匹配的调用'
          : '暂无调用记录',
        'emptylist',
      ),
    );
  target.scrollTop = top;
}
function drawStats(s) {
  $('total').textContent = s.total.toLocaleString();
  $('success').textContent =
    s.success == null ? '—' : (s.success * 100).toFixed(0) + '%';
  $('latency').textContent = elapsed(s.latency);
  $('tokens').textContent = s.tokens == null ? '—' : s.tokens.toLocaleString();
}
async function refresh() {
  const version = ++listVersion;
  $('runFilter').hidden = !runId || mode !== 'live';
  $('runShort').textContent = runId.slice(0, 8);
  $('runShort').title = runId;
  const q = $('search').value.trim().toLowerCase(),
    agent = $('agent').value;
  try {
    let data;
    if (mode === 'demo') {
      if (!samples.length) samples = await get('/demo.json');
      const all = samples.map((x) => x.meta);
      const filtered = all.filter(
        (r) =>
          (!agent || r.agent === agent) &&
          [r.id, r.model, r.endpoint, r.status, r.runId].some((x) =>
            String(x).toLowerCase().includes(q),
          ),
      );
      data = {
        rows: filtered,
        total: filtered.length,
        stats: {
          total: all.length,
          success:
            all.filter((x) => x.state === 'complete').length / all.length,
          latency: all.reduce((a, b) => a + b.duration, 0) / all.length,
          tokens: all.reduce((a, b) => a + b.inputTokens + b.outputTokens, 0),
        },
      };
    } else {
      data = await get(
        '/api/calls?' + new URLSearchParams({ q, agent, offset, run: runId }),
      );
    }
    if (version !== listVersion) return;
    if (offset && !data.rows.length) {
      offset = 0;
      return refresh();
    }
    $('connection').textContent = '本机已连接';
    $('connection').className = 'online';
    drawStats(data.stats);
    $('recordCount').textContent = data.total;
    $('more').hidden = mode === 'demo' || (!offset && data.total <= 100);
    $('more').textContent =
      offset + data.rows.length < data.total ? '下一页' : '返回最新记录';
    $('more').onclick = () => {
      offset = offset + data.rows.length < data.total ? offset + 100 : 0;
      refresh();
    };
    const snap = JSON.stringify(data.rows);
    const changed = snap !== lastList;
    rows = data.rows;
    lastList = snap;
    if (!rows.some((r) => r.id === selected)) await pick(rows[0]?.id || null);
    else {
      if (changed) drawList();
      const r = rows.find((x) => x.id === selected);
      if (
        loadingFor !== selected &&
        (!current ||
          current.meta.state !== r.state ||
          (r.state === 'pending' &&
            (r.responseBytes !== current.meta.responseBytes ||
              r.requestBytes !== current.meta.requestBytes)))
      )
        await pick(selected, true);
    }
    if (!selected) drawList();
  } catch (e) {
    if (version === listVersion) {
      $('connection').textContent = '连接中断';
      $('connection').className = 'online off';
    }
  }
}
async function pick(id, background = false) {
  const version = ++detailVersion;
  selected = id;
  drawList();
  $('emptyDetail').hidden = !!id;
  $('detail').hidden = !id;
  $('detailAgent').hidden = !id;
  loadingFor = id;
  if (!background) {
    current = null;
    $('code').textContent = '读取中…';
    $('note').textContent = '';
    $('download').hidden = true;
  }
  if (!id) return;
  try {
    const item =
      mode === 'demo'
        ? samples.find((x) => x.meta.id === id)
        : await get('/api/calls/' + id);
    if (version !== detailVersion) return;
    current = item;
    const r = item.meta;
    $('detailAgent').textContent = names[r.agent];
    $('endpoint').textContent = r.endpoint;
    $('facts').replaceChildren(
      ...[
        r.model || '等待模型信息',
        time(r.started),
        elapsed(r.duration),
        'HTTP ' + (r.status ?? '—'),
        'ID ' + r.id.slice(0, 8),
      ].map((v) => node('span', v)),
    );
    if (r.runId) {
      const b = node('button', '同次运行', 'runlink');
      b.title = r.runId;
      b.onclick = () => filterRun(r.runId);
      $('facts').append(b);
    }
    drawCode(background);
  } catch (e) {
    if (version === detailVersion)
      $('code').textContent = '读取失败 · ' + e.message;
  } finally {
    if (version === detailVersion) loadingFor = null;
  }
}
function bodyText() {
  if (!current) return '';
  if (tab === 'output') return String(current.output || '');
  const body = current[tab];
  if (tab === 'request' && !body.truncated) {
    try {
      return JSON.stringify(JSON.parse(body.text), null, 2);
    } catch {}
  }
  return body.text;
}
function drawCode(keepScroll = false) {
  document
    .querySelectorAll('[data-tab]')
    .forEach((b) =>
      b.setAttribute('aria-selected', String(b.dataset.tab === tab)),
    );
  if (!current) return;
  const text = bodyText(),
    max = 48000,
    shown = text.slice(0, max),
    p = $('code');
  $('format').textContent =
    tab === 'output'
      ? 'TEXT'
      : tab === 'response' && current.events
        ? 'SSE · ' + current.events + ' 个事件'
        : 'JSON / BODY';
  const scroll = keepScroll ? p.scrollTop : 0;
  p.replaceChildren();
  if (tab === 'output') p.textContent = shown;
  else {
    const parts = shown.split(
      /("(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|\b(?:true|false|null|\d+)\b)/g,
    );
    const frag = document.createDocumentFragment();
    parts.forEach((s, i) =>
      frag.append(
        i % 2
          ? node(
              'span',
              s,
              s.endsWith(':') ? 'key' : s.startsWith('"') ? 'str' : 'num',
            )
          : document.createTextNode(s),
      ),
    );
    p.append(frag);
  }
  if (!text)
    p.textContent =
      current.meta.state === 'pending'
        ? '调用进行中…'
        : tab === 'output'
          ? '此调用没有可展示的文本输出。'
          : '暂无可预览内容。';
  p.scrollTop = scroll;
  const download = $('download');
  download.hidden = tab === 'output' || mode === 'demo';
  download.href = '/api/calls/' + current.meta.id + '/' + tab;
  $('note').textContent =
    current.meta.error ||
    (text.length > max || current[tab]?.truncated
      ? '预览已截取，可下载完整原始字节。'
      : mode === 'demo'
        ? '示例数据'
        : '');
}
for (const b of document.querySelectorAll('[data-tab]'))
  b.onclick = () => {
    tab = b.dataset.tab;
    drawCode();
  };
$('copy').onclick = async () => {
  if (!current) return;
  try {
    await navigator.clipboard.writeText(bodyText());
    $('note').textContent = '已复制当前内容';
  } catch {
    $('note').textContent = '浏览器未允许复制，可选中内容复制。';
  }
};
function switchMode(value) {
  mode = value;
  selected = null;
  offset = 0;
  lastList = '';
  detailVersion++;
  current = null;
  $('live').setAttribute('aria-pressed', String(value === 'live'));
  $('demo').setAttribute('aria-pressed', String(value === 'demo'));
  refresh();
}
$('live').onclick = () => switchMode('live');
$('demo').onclick = () => switchMode('demo');
$('agent').onchange = $('search').oninput = () => {
  offset = 0;
  refresh();
};
async function page(guide) {
  $('desk').hidden = guide;
  $('guide').hidden = !guide;
  for (const [id, active] of [
    ['guideNav', guide],
    ['deskNav', !guide],
  ]) {
    if (active) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  if (!guide) return;
  const target = $('guides');
  try {
    info = await get('/api/info');
    target.replaceChildren();
    for (const agent of info.agents) {
      const c = node('article', null, 'guidecard');
      c.append(
        node('h2', names[agent]),
        node('p', '上游模型服务'),
        node('p', info.upstreams[agent]),
        node('p', '已加载终端接入时的启动命令'),
        node('code', agent),
        node('p', '单次显式采集'),
        node('code', 'unillmapi run ' + agent),
        node('p', '手工接入的模型基地址'),
        node('code', location.origin + '/p/' + agent),
      );
      target.append(c);
    }
  } catch (e) {
    target.textContent = '读取接入配置失败 · ' + e.message;
  }
}
$('guideNav').onclick = $('showGuide').onclick = () => page(true);
$('deskNav').onclick = () => page(false);
refresh();
setInterval(() => {
  if (mode === 'live' && !$('desk').hidden && !document.hidden) refresh();
}, 2200);
