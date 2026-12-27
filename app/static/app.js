'use strict';
// Everything from a VM is shown as text, never as HTML.
let state = null, failedAt = 0;
const history = {}, loaded = {};
const main = document.getElementById('main');

function el(tag, attrs = {}, ...kids) {
  const svg = ['svg', 'rect', 'path', 'line', 'title'].includes(tag);
  const n = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
  }
  n.append(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false && k !== ''));
  return n;
}

const GB = 1024 ** 3, MB = 1024 ** 2;
const size = b => b === null || b === undefined ? '–' : b >= GB ? (b / GB).toFixed(1) + ' GB' : b >= MB ? Math.round(b / MB) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const count = n => n === null || n === undefined ? '–' : n.toLocaleString('en-GB');
const plural = (n, w) => `${count(n)} ${w}${n === 1 ? '' : 's'}`;
function span(s) {
  if (s < 60) return 'under a minute';
  for (const [len, w] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']]) if (s >= len) return plural(Math.floor(s / len), w);
}
const ago = t => t ? span(Math.max(0, state.now - t)) + ' ago' : 'never';
const until = t => !t ? '–' : t <= state.now ? 'now' : 'in ' + span(t - state.now);
function since(s) {  // systemd writes "Tue 2026-12-15 23:15:02 UTC"
  const m = s.match(/(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/);
  return m ? clock(Date.parse(`${m[1]}T${m[2]}Z`) / 1000) : s;
}
const clock = t => new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function health(v) {
  const r = v.report;
  if (!r) return ['none', 'No report yet'];
  if (state.now - v.received > 300) return ['bad', `No report for ${span(state.now - v.received)}`];
  const x = r.resources, bad = [], warn = [];
  if (r.failed.length) bad.push(`${plural(r.failed.length, 'service')} failed`);
  if (x.disk_used / x.disk_total > .85) bad.push('Disk nearly full');
  if (x.mem_available < 80 * MB) bad.push('Memory nearly full');
  const late = r.jobs.filter(j => !j.ok && j.last);
  if (late.length) warn.push(`${plural(late.length, 'scheduled job')} failed`);
  if (bad.length) return ['bad', bad.join(', ')];
  if (warn.length) return ['warn', warn.join(', ')];
  return ['good', r.reboot_required ? 'Running normally. Needs a restart to finish updates' : 'Running normally'];
}

// What a VM runs, biggest memory user first. Docker's own service is left out: its containers are listed instead.
function workloads(r) {
  return [...r.containers.map(c => ({ name: c.name, about: c.image, memory: c.memory, since: c.status, container: true })),
    ...r.services.filter(s => !(s.unit === 'docker' && r.containers.length)).map(s => ({ name: s.unit, about: s.about, memory: s.memory, since: s.since, restarts: s.restarts }))]
    .sort((a, b) => (b.memory || 0) - (a.memory || 0));
}

const KINDS = { app: 'Apps', net: 'Tunnels and VPN', dns: 'Ad-blocking DNS', data: 'Databases', sys: 'Ubuntu and small services' };
const kind = n => /adguard/i.test(n) ? 'dns' : /redis|postgres|mysql|mongo/i.test(n) ? 'data' : /tailscale|tunnel|cloudflared|wireguard/i.test(n) ? 'net' : 'app';

// Memory in use, split by service. One list feeds the 3D board, the bars and the lists.
function memory(r) {
  const total = r.resources.mem_total, used = total - r.resources.mem_available;
  const list = workloads(r).filter(w => w.memory);
  // A service's figure includes file cache the kernel can take back, so scale down when they add up to more than is in use.
  const sum = list.reduce((s, w) => s + w.memory, 0), k = Math.min(1, used * .8 / (sum || 1));
  const parts = list.map(w => ({ name: w.name, value: w.memory * k, kind: kind(w.name), label: size(w.memory) + ' of memory' }));
  const rest = used - parts.reduce((s, p) => s + p.value, 0);
  parts.push({ name: 'Ubuntu', value: rest, kind: 'sys', label: size(rest) + ' for Ubuntu and small services' });
  return { total, used, parts };
}
const board = v => {
  const m = v.report ? memory(v.report) : { total: 1, used: 0, parts: [] };
  return { id: v.id, health: health(v)[0], received: v.received, free: v.report ? size(m.total - m.used) + ' free' : 'no report', ...m };
};
const swatch = k => el('span', { class: 'swatch ' + k });
function parts(v) {
  const list = [...memory(v.report).parts].sort((a, b) => b.value - a.value), shown = list.slice(0, 6), rest = list.slice(6);
  return el('ul', { class: 'parts' }, shown.map(p => el('li', {}, swatch(p.kind), el('span', {}, p.name), el('b', {}, size(p.value)))),
    rest.length ? el('li', {}, swatch(''), el('span', {}, `${rest.length} more`), el('b', {}, size(rest.reduce((s, p) => s + p.value, 0)))) : null);
}

function meters(r) {
  const x = r.resources, m = (label, value) => el('span', {}, label + ' ', el('b', {}, value));
  return el('p', { class: 'meters' }, m('Storage', `${size(x.disk_total - x.disk_used)} free of ${size(x.disk_total)}`),
    m('Processor', Math.round(x.cpu) + '%'), m('Up', span(x.uptime)), x.swap_total ? m('Swap', size(x.swap_used)) : null);
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => toast('SSH command copied'), () => toast('Copy failed. Select the command and copy it by hand.'));
}
let toastTimer;
function toast(t) {
  const n = document.getElementById('toast');
  n.textContent = t; n.className = 'on';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { n.className = ''; }, 2600);
}

const stateLine = v => { const [c, t] = health(v); return el('p', { class: 'state ' + c }, el('span', { class: 'dot ' + c }), t); };

const jump = id => document.getElementById('step-' + id).scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: innerWidth <= 760 ? 'start' : 'center' });
function stage(cls, label) {
  Stage.canvas.setAttribute('aria-label', label);
  return el('div', { class: cls }, Stage.canvas, Stage.tip);
}

function overview() {
  const sick = state.vms.filter(v => health(v)[0] !== 'good'), live = state.vms.filter(v => v.report);
  const totals = {};
  for (const v of live) for (const p of memory(v.report).parts) totals[p.kind] = (totals[p.kind] || 0) + p.value;
  const free = live.reduce((s, v) => s + v.report.resources.mem_available, 0), all = live.reduce((s, v) => s + v.report.resources.mem_total, 0);
  const day = id => history[id] && history[id].filter(r => r[0] > state.now - 86400);
  const times = state.vms.flatMap(v => (day(v.id) || []).map(r => r[0]));  // one time axis for all, so the graphs line up
  const range = times.length ? [times.reduce((x, y) => Math.min(x, y)), times.reduce((x, y) => Math.max(x, y))] : null;
  return [
    el('div', { class: 'story' },
      stage('stage', 'The VMs as stacked circuit boards. Each chip is a service, sized by the memory it uses. The same figures are listed beside it.'),
      el('div', { class: 'steps' },
        el('header', { class: 'step hero' },
          el('h1', {}, sick.length ? `${plural(sick.length, 'VM')} ${sick.length === 1 ? 'needs' : 'need'} a look` : `All ${state.vms.length} VMs are running normally`),
          el('p', { class: 'lead' }, `${size(free)} of ${size(all)} memory is free. Each board is a VM and each chip is a service: the bigger the chip, the more memory it uses.`),
          el('ul', { class: 'roll' }, state.vms.map(v => el('li', {}, el('button', { type: 'button', onclick: () => jump(v.id) }, el('span', { class: 'dot ' + health(v)[0] }), el('span', {}, v.id), el('b', {}, v.report ? size(v.report.resources.mem_available) + ' free' : 'No report'))))),
          el('ul', { class: 'legend' }, Object.keys(KINDS).filter(k => totals[k]).map(k => el('li', {}, swatch(k), KINDS[k], el('b', {}, size(totals[k])))))),
        state.vms.map(v => el('article', { class: 'step', id: 'step-' + v.id },
          el('h2', {}, el('a', { href: '#/' + v.id }, v.id)),
          el('p', { class: 'quiet' }, `${v.purpose}. ${v.provider}, ${v.place}.`), stateLine(v),
          v.report ? [parts(v), meters(v.report)] : el('p', { class: 'quiet' }, 'Nothing received from this VM yet. Its reporter may not be installed.'),
          el('div', { class: 'acts' }, v.ssh ? el('button', { type: 'button', onclick: () => copy(v.ssh) }, 'Copy SSH') : null, el('a', { class: 'btn', href: '#/' + v.id }, 'Everything about it')))))),
    el('div', { class: 'below' },
      section('The last 24 hours', 'Share of each VM\'s memory and processor in use. Point at a graph to compare every VM at the same moment.',
        chartKey(), state.vms.map(v => el('div', { class: 'lane', 'data-rv': '' }, el('h3', {}, el('a', { href: '#/' + v.id }, v.id)), chart(day(v.id), v.id, range)))),
      section('Storage', null, live.map(v => {
        const x = v.report.resources, share = x.disk_used / x.disk_total, bar = el('span', { class: 'fill' + (share > .85 ? ' bad' : '') });
        bar.style.width = share * 100 + '%';
        return el('div', { class: 'bar', 'data-rv': '' }, el('h3', {}, v.id), el('div', { class: 'track' }, bar), el('p', {}, el('b', {}, Math.round(share * 100) + '%'), ` ${size(x.disk_used)} of ${size(x.disk_total)}`));
      })),
      section('What changed', null, events(state.events.slice(0, 12), true))),
  ];
}

const section = (title, note, ...body) => el('section', { 'data-rv': '' }, el('h2', {}, title), note ? el('p', { class: 'quiet small' }, note) : null, ...body);
const table = (heads, rows) => el('div', { class: 'scroll' }, el('table', {},
  el('thead', {}, el('tr', {}, heads.map(h => el('th', { scope: 'col', class: h.startsWith('#') ? 'n' : null }, h.replace('#', ''))))),
  el('tbody', {}, rows.map(r => el('tr', {}, r.map((c, i) => el('td', { class: heads[i].startsWith('#') ? 'n' : null }, c)))))));
const two = (a, b) => [a, b ? el('small', {}, b) : null];
const events = (list, withVm) => list.length
  ? el('ul', { class: 'events' }, list.map(e => el('li', {}, el('time', { title: clock(e.at) }, ago(e.at)), el('span', {}, withVm ? `${e.vm}: ${e.text}` : e.text))))
  : el('p', { class: 'quiet' }, 'Nothing has changed since monitoring began.');

const chartKey = () => el('ul', { class: 'legend' }, el('li', {}, swatch('k-mem'), 'Memory'), el('li', {}, swatch('k-cpu'), 'Processor'));
let charts = [];
function chart(rows, id, range) {
  if (!rows) return el('p', { class: 'quiet' }, 'Loading history…');
  if (rows.length < 2) return el('p', { class: 'quiet' }, 'The graph appears after about ten minutes of reports.');
  const [a, b] = range || [rows[0][0], rows[rows.length - 1][0]], X = t => 1000 * (t - a) / (b - a), Y = v => 100 - Math.min(100, v);
  const runs = [];  // split at gaps, so silence is visible
  rows.forEach((r, i) => { if (!i || r[0] - rows[i - 1][0] > 1200) runs.push([]); runs[runs.length - 1].push(r); });
  const line = (i, cls) => el('path', { class: cls, d: runs.map(q => 'M' + q.map(r => X(r[0]).toFixed(1) + ' ' + Y(r[i]).toFixed(1)).join('L')).join('') });
  const area = el('path', { class: 'area', d: runs.map(q => `M${X(q[0][0]).toFixed(1)} 100L` + q.map(r => X(r[0]).toFixed(1) + ' ' + Y(r[2]).toFixed(1)).join('L') + `L${X(q[q.length - 1][0]).toFixed(1)} 100Z`).join('') });
  const top = i => Math.round(Math.max(...rows.map(r => r[i]))), last = rows[rows.length - 1];
  const hair = el('span', { class: 'hair' }), read = el('p', { class: 'read' });
  const rest = () => { hair.hidden = true; read.replaceChildren('Now ', el('b', {}, Math.round(last[2]) + '%'), ' memory, ', el('b', {}, Math.round(last[1]) + '%'), ' processor. ', el('span', { class: 'quiet' }, `Highest ${top(2)}% and ${top(1)}%`)); };
  const show = t => {
    if (t < a - 600 || t > b + 600) return rest();
    const q = rows.reduce((m, r) => Math.abs(r[0] - t) < Math.abs(m[0] - t) ? r : m);
    hair.hidden = false; hair.style.left = X(q[0]) / 10 + '%';
    read.replaceChildren(clock(q[0]) + ': ', el('b', {}, Math.round(q[2]) + '%'), ' memory, ', el('b', {}, Math.round(q[1]) + '%'), ' processor');
  };
  rest(); charts.push({ show, rest });
  const move = e => { const r = plot.getBoundingClientRect(), t = a + (b - a) * (e.clientX - r.left) / r.width; charts.forEach(c => c.show(t)); };
  const plot = el('div', { class: 'plot', onpointermove: move, onpointerdown: move, onpointerleave: () => charts.forEach(c => c.rest()) },
    el('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${id}: memory now ${Math.round(last[2])}%, highest ${top(2)}%. Processor now ${Math.round(last[1])}%, highest ${top(1)}%.` },
      [0, 50, 100].map(y => el('line', { x1: 0, x2: 1000, y1: y, y2: y })), area, line(1, 'k-cpu'), line(2, 'k-mem')), hair);
  return el('div', { class: 'chart' }, read, plot, el('p', { class: 'axis' }, el('span', {}, clock(a)), el('span', {}, clock(b))));
}

const who = ip => state.known_ips[ip] || ip;
function withKey(r, w) {
  const fp = (w.match(/SHA256:\S+/) || [])[0], k = r.logins.keys.find(k => k.fingerprint === fp);
  if (/-CERT|ID /.test(w)) return 'a signed certificate';
  return k ? k.comment : 'a key that is no longer allowed';
}

function detail(v) {
  const r = v.report, mine = state.links.filter(l => l.vm === v.id);
  const head = el('header', { class: 'intro' },
    el('div', {}, el('h1', {}, v.id), el('p', { class: 'lead' }, `${v.purpose}. ${v.provider}, ${v.place}.`), stateLine(v), r ? meters(r) : null,
      el('div', { class: 'acts' }, mine.map(a => el('a', { class: 'btn', href: a.url, target: '_blank', rel: 'noopener' }, `Open ${a.name}${a.tailscale ? ' (needs Tailscale)' : ''}`)))),
    stage('stage small', `${v.id} as a circuit board. Each chip is a service, sized by the memory it uses. The table below lists them.`));
  const command = v.ssh ? el('div', { class: 'command' }, el('code', {}, v.ssh), el('button', { type: 'button', onclick: () => copy(v.ssh) }, 'Copy')) : null;
  const fact = (k, x) => el('div', {}, el('dt', {}, k), el('dd', {}, x));
  if (!r) return [head, section('Log in', null, command), el('p', { class: 'notice' }, 'This VM has not sent a report yet.')];
  const L = r.logins;
  const open = L.keys.filter(k => !k.blocked);
  return [
    head,
    r.failed.length ? el('p', { class: 'notice bad' }, 'Failed: ' + r.failed.join(', ')) : null,
    section('What it is running', 'Read from the VM itself, so new services appear here without any setup.',
      table(['Name', 'Since', '#Memory'], workloads(r).map(w => [el('span', { class: 'named' }, swatch(kind(w.name)), el('span', {}, two(w.name, w.about))), w.container ? w.since : since(w.since) + (w.restarts ? `, ${plural(w.restarts, 'crash restart')}` : ''), size(w.memory)]))),
    section('Memory and processor', 'Share in use over the last 7 days.', chartKey(), chart(history[v.id], v.id)),
    section('Data stored here', null, r.data.length
      ? table(['Data', 'Contents', '#Size'], r.data.map(d => [two(d.name, d.about), d.error ? 'Could not be read: ' + d.error : two(d.facts.map(f => `${count(f.value)} ${f.label.toLowerCase()}`).join(', ') || '–', d.newest ? 'Newest ' + ago(d.newest) : ''), size(d.size)]))
      : el('p', { class: 'quiet' }, 'No app data on this VM.')),
    section('Scheduled jobs', null, table(['Job', 'Last run', 'Result', 'Next'], r.jobs.map(j => [two(j.unit, j.about), ago(j.last), !j.last ? '–' : j.ok ? 'Succeeded' : 'Failed', until(j.next)]))),
    section('Log in', 'Your private key stays on your computer. This dashboard never holds it.', command,
      el('dl', { class: 'facts' }, fact('Password login', L.password_login ? 'On' : 'Off'), fact('Root login', L.root_login === 'no' || !L.keys.some(k => k.user === 'root' && !k.blocked) ? 'Off' : 'Key only'),
        fact('Rejected in 24 hours', count(L.rejected_24h)), fact('Logged in now', count(r.sessions.length)))),
    section('Who can log in', null, table(['Key', 'User', 'Fingerprint'], open.map(k => [two(k.comment, k.type), k.user, el('span', { class: 'mono' }, k.fingerprint)]))),
    section('Logins in the last 7 days', null, L.recent.length
      ? table(['From', 'User', 'With', '#Times', '#Last'], L.recent.map(x => [two(who(x.from), who(x.from) === x.from ? '' : x.from), x.user, withKey(r, x.with), count(x.count), ago(x.last)]))
      : el('p', { class: 'quiet' }, 'Nobody has logged in.')),
    section('What changed', null, events(state.events.filter(e => e.vm === v.id).slice(0, 20), false)),
    section('System', null, el('dl', { class: 'facts' }, fact('Ubuntu', r.os.replace('Ubuntu ', '')), fact('Kernel', r.kernel), fact('Updates waiting', r.updates === null ? 'Unknown' : count(r.updates)), fact('Host name', r.hostname), fact('Private address', v.address || '–'), fact('Public address', v.public_ip || '–'), fact('Last report', ago(v.received)))),
  ];
}

function nav() {
  const here = location.hash.slice(2);
  const item = (href, dot, text, note, ext) => el('li', {}, el('a', { href, 'aria-current': !ext && href === '#/' + here ? 'page' : null, target: ext ? '_blank' : null, rel: ext ? 'noopener' : null }, el('span', { class: 'dot ' + dot }), text, note ? el('small', {}, note) : null));
  document.getElementById('vm-nav').replaceChildren(el('h2', {}, 'VMs'), el('ul', {}, state.vms.map(v => item('#/' + v.id, health(v)[0], v.id))));
  document.getElementById('app-nav').replaceChildren(el('h2', {}, 'Apps'), el('ul', {}, state.links.map(l =>
    item(l.url, !l.state ? '' : l.state.up ? 'good' : 'bad', l.name, l.state && !l.state.up ? 'Not answering' : l.tailscale ? 'Tailscale' : '', true))));
}

const calm = matchMedia('(prefers-reduced-motion: reduce)');
let shown = null;
function render() {
  const v = state.vms.find(x => x.id === location.hash.slice(2)), page = v ? v.id : '';
  const stops = () => [...main.querySelectorAll('a, button')], held = shown === page ? stops().indexOf(document.activeElement) : -1;
  document.body.classList.add('swap');  // new nodes appear as they were, without fading in again
  nav();
  charts = [];
  main.className = v ? 'detail' : 'overview';
  main.replaceChildren(...[failedAt ? el('p', { class: 'notice bad' }, `The dashboard stopped answering ${span(Date.now() / 1000 - failedAt)} ago. Showing the last known state. If this stays, reload the page to sign in again.`) : null,
    v ? detail(v) : overview()].flat(Infinity).filter(Boolean));
  Stage.set(state.vms.map(board));
  if (shown !== page) { shown = page; Stage.mode(!!v, v ? state.vms.indexOf(v) + 1 : 0, v ? null : id => story() < .5 ? jump(id) : location.hash = '#/' + id); }
  if (held >= 0 && stops()[held]) stops()[held].focus({ preventScroll: true });  // a refresh must not lose the keyboard's place
  motion();
  document.body.offsetWidth;  // settle the styles before transitions come back
  document.body.classList.remove('swap');
  document.title = (v ? v.id + ' in ' : '') + 'VM Atlas';
}

// Everything that moves with the scroll is worked out from the scroll position, so it runs backwards too.
const layoutTop = n => { let y = 0; for (; n; n = n.offsetParent) y += n.offsetTop; return y; };
function story() {  // 0 while the stack is closed, then 1 for the first VM, 2 for the second, and so on
  const steps = [...document.querySelectorAll('.step')], over = innerWidth <= 760 ? Stage.canvas.clientHeight : 0;
  const eye = scrollY + over + (innerHeight - over) / 2, mid = steps.map(n => layoutTop(n) + n.offsetHeight / 2);
  let k = 0;
  while (k < mid.length - 1 && eye >= mid[k + 1]) k++;
  return k + (k < mid.length - 1 ? Math.max(0, (eye - mid[k]) / (mid[k + 1] - mid[k])) : 0);
}
function motion() {
  const end = document.documentElement.scrollHeight, low = scrollY + innerHeight;
  for (const n of document.querySelectorAll('[data-rv]')) {
    const top = layoutTop(n), need = Math.max(1, Math.min(innerHeight * .4, end - top - 1));
    n.style.setProperty('--rv', calm.matches ? 1 : Math.min(1, Math.max(0, (low - top) / need)).toFixed(3));
  }
  if (main.className !== 'overview') return;
  const at = story();
  Stage.go(at);
  const near = Math.round(at) - 1;
  document.querySelectorAll('.step').forEach((n, i) => n.classList.toggle('on', i === near + 1));
  document.querySelectorAll('#vm-nav a').forEach((n, i) => n.classList.toggle('near', i === near && scrollY < layoutTop(document.querySelector('.below')) - innerHeight / 2));
}
let queued = false;
const queue = () => { if (!queued && state) { queued = true; requestAnimationFrame(() => { queued = false; motion(); }); } };
addEventListener('scroll', queue, { passive: true });
addEventListener('resize', queue);
calm.addEventListener('change', queue);

async function get(path) {
  const r = await fetch(path, { redirect: 'manual' });  // an expired Access session redirects to its login page
  if (!r.ok) throw new Error(r.status);
  return r.json();
}
async function loadHistory() {
  const id = location.hash.slice(2);
  if (!state) return;
  const want = state.vms.some(v => v.id === id) ? [id] : state.vms.map(v => v.id);
  await Promise.all(want.map(async x => {  // samples are kept every 5 minutes, so there is no need to ask more often
    if (!history[x] || Date.now() - (loaded[x] || 0) > 240000) { history[x] = await get('/api/history?vm=' + encodeURIComponent(x)); loaded[x] = Date.now(); }
  }));
}
async function refresh() {
  if (document.hidden && state) return;
  try {
    const first = !state;
    state = await get('/api/state');
    failedAt = 0;
    if (first) render();
    await loadHistory();
  } catch (e) {
    failedAt = failedAt || Date.now() / 1000;
    if (!state) { main.replaceChildren(el('p', { class: 'notice bad' }, 'The dashboard did not answer. Reload the page to sign in again.')); return; }
  }
  if (!String(getSelection())) render();  // do not wipe text the user is selecting
}
addEventListener('hashchange', async () => { if (!state) return; render(); scrollTo(0, 0); main.focus({ preventScroll: true }); try { await loadHistory(); render(); } catch (e) { /* next refresh retries */ } });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(refresh, 30000);
refresh();
