'use strict';
/* Complaint Assignment Simulator — GUI (no build step, no external libraries). */

// ── Small helpers ────────────────────────────────────────────────────────────
const $ = (s, r = document) => r.querySelector(s);
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'value') n.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') n[k] = !!v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid.nodeType ? kid : String(kid));
  }
  return n;
}
const svgNS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, ...kids) {
  const n = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) n.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return n;
}
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || res.statusText);
    err.data = data;
    throw err;
  }
  return data;
}
let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 2500);
}
const IST_MS = 5.5 * 3600e3;
function ist(iso) {
  const d = new Date(new Date(iso).getTime() + IST_MS);
  const s = d.toISOString();
  return { date: s.slice(0, 10), time: s.slice(11, 16), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()] };
}
function fmtDur(ms) {
  if (ms === null || ms === undefined) return '–';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 24) return r ? `${h}h ${r}m` : `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const clone = (x) => JSON.parse(JSON.stringify(x));

// ── Vocabulary ───────────────────────────────────────────────────────────────
const DEVICES = ['air_conditioner', 'fridge', 'washing_machine', 'geyser', 'master_purifier'];
const DEVICE_LABEL = { air_conditioner: 'AC', fridge: 'Fridge', washing_machine: 'Washing machine', geyser: 'Geyser', master_purifier: 'Purifier' };
const SETTINGS = [
  ['maxDistanceKm', 15, 'Max distance (km)'],
  ['maxOpenJobs', 4, 'Max open jobs'],
  ['offerTimeoutMinutes', 5, 'Offer timeout (min)'],
  ['workloadWindowDays', 7, 'Workload window (days)'],
  ['missedOffersBeforeOffDuty', 3, 'Misses → off duty'],
  ['waitingMaxAgeDays', 7, 'Pool max age (days)'],
  ['poolReleaseHourIst', 9, 'Daily release (hour)'],
  ['poolMinRoundMinutes', 60, 'Min round age (min)'],
  ['pushHoursStartIst', 9, 'Push hours start'],
  ['pushHoursEndIst', 17, 'Push hours end'],
  ['onlineWindowSeconds', 150, 'Online window (s)'],
];
const AUTO_OPTIONS = [
  ['none', 'Answers manually (steps)'],
  ['accept', 'Bot: always accepts'],
  ['reject', 'Bot: always rejects'],
  ['ignore', 'Bot: ignores (never answers)'],
  ['accept,reject', 'Bot: accept, then reject, …'],
  ['reject,accept', 'Bot: reject, then accept, …'],
  ['accept,ignore', 'Bot: accept, then ignore, …'],
];
const STEP_DEFS = [
  ['raise', '🆕 Customer raises'],
  ['advance', '⏩ Wait'],
  ['advanceTo', '⏩ Wait until'],
  ['accept', '✅ Provider accepts'],
  ['reject', '❌ Provider rejects'],
  ['dutyOn', '🟢 Provider ON duty'],
  ['dutyOff', '⚪ Provider OFF duty'],
  ['adminDutyOff', '👮 Admin: provider off duty'],
  ['appOpen', '📱 Provider opens app'],
  ['appClose', '📴 Provider closes app'],
  ['appKilled', '🔋 Provider phone dies'],
  ['complete', '🏁 Job completed'],
  ['adminAssign', '👮 Admin force-assigns'],
  ['sweep', '🔄 Run sweep now'],
  ['note', '📝 Note'],
  ['expect', '✔ Check'],
];
const PROVIDER_STEPS = ['accept', 'reject', 'dutyOn', 'dutyOff', 'adminDutyOff', 'appOpen', 'appClose', 'appKilled'];
// Check properties: [key, label, value kind]
const PROPS = {
  complaint: [
    ['offeredTo', 'is offered to', 'provider'],
    ['assignedTo', 'is accepted by / assigned to', 'provider'],
    ['waiting', 'is waiting in the pool', 'waiting'],
    ['unassigned', 'has no provider', 'bool'],
    ['round', 'is in round', 'number'],
    ['offerOrder', 'was offered in order', 'providers'],
    ['neverOfferedTo', 'was never offered to', 'providers'],
    ['pushedTo', 'popup pushed to', 'provider'],
  ],
  provider: [
    ['onDuty', 'is on duty', 'bool'],
    ['online', 'is online (app open)', 'bool'],
    ['missedOffers', 'missed offers in a row', 'number'],
    ['pendingOffer', 'pending offer', 'complaintOrNone'],
    ['offers', 'offers received', 'number'],
    ['accepted', 'jobs accepted', 'number'],
  ],
  global: [
    ['telegramAlerts', 'admin "no provider" alerts', 'number'],
    ['waitingCount', 'complaints waiting in pool', 'number'],
  ],
};

// ── State ────────────────────────────────────────────────────────────────────
const state = {
  scenarios: [],
  filter: '',
  mode: 'welcome',      // welcome | case | runall
  file: null,           // saved file (relative), null for a new case
  tab: 'run',           // run | build | yaml
  doc: null,            // the case in builder form
  dirty: false,
  result: null,
  runError: null,
  idx: 0,
  playing: null,
  busy: false,
  runAll: null,
  placing: null,        // { kind: 'providers'|'complaints', i }
  errors: [],
  yamlText: '',
  readOnly: false,      // shared (hosted) copy: no saving, download instead
  runAllProgress: '',
};

// ── Builder model <-> YAML-shaped case ──────────────────────────────────────
function fromLoc(loc) {
  if (loc === 'none') return { mode: 'none' };
  if (!loc || typeof loc !== 'object') return { mode: 'offset', north: 0, east: 0, city: '' };
  if ('lat' in loc) return { mode: 'pin', lat: loc.lat, lng: loc.lng, city: loc.city || '' };
  const hasOffset = ['north', 'south', 'east', 'west'].some((k) => k in loc);
  if (!hasOffset && loc.city) return { mode: 'city', city: loc.city };
  return { mode: 'offset', north: (loc.north || 0) - (loc.south || 0), east: (loc.east || 0) - (loc.west || 0), city: loc.city || '' };
}
function toLoc(l) {
  if (l.mode === 'none') return 'none';
  if (l.mode === 'city') return { city: l.city || '' };
  if (l.mode === 'pin') return Object.assign({ lat: Number(l.lat), lng: Number(l.lng) }, l.city ? { city: l.city } : {});
  const o = {};
  const n = Math.round(Number(l.north || 0) * 10) / 10, e = Math.round(Number(l.east || 0) * 10) / 10;
  if (n > 0) o.north = n; if (n < 0) o.south = -n;
  if (e > 0) o.east = e; if (e < 0) o.west = -e;
  if (l.city) o.city = l.city;
  return Object.keys(o).length ? o : undefined;
}
function fromAuto(a) {
  if (a === undefined) return { mode: 'none', after: 1 };
  if (typeof a === 'string') return { mode: a, after: 1 };
  return { mode: [].concat(a.action).join(','), after: a.afterMinutes ?? 1 };
}
function toAuto(a) {
  if (!a || a.mode === 'none') return undefined;
  const actions = a.mode.split(',');
  const after = Number(a.after);
  if (actions.length === 1 && after === 1) return actions[0];
  return { action: actions.length === 1 ? actions[0] : actions, afterMinutes: isNaN(after) ? 1 : after };
}
function propKind(type, key) {
  const p = (PROPS[type] || []).find((x) => x[0] === key);
  return p ? p[2] : 'text';
}
function expectFromRaw(raw) {
  return [].concat(raw).map((g) => {
    const type = 'complaint' in g ? 'complaint' : 'provider' in g ? 'provider' : 'global';
    const props = Object.entries(g).filter(([k]) => k !== type).map(([key, v]) => ({
      key, value: Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? String(v) : String(v),
    }));
    return { type, subject: type === 'global' ? '' : g[type], props };
  });
}
function expectToRaw(groups) {
  const out = groups.map((g) => {
    const o = g.type === 'global' ? {} : { [g.type]: g.subject };
    for (const { key, value } of g.props) {
      if (!key) continue;
      const kind = propKind(g.type, key);
      if (kind === 'bool') o[key] = value === 'true';
      else if (kind === 'number') o[key] = Number(value);
      else if (kind === 'providers') o[key] = String(value).split(',').map((s) => s.trim()).filter(Boolean);
      else if (kind === 'waiting') o[key] = value === 'true' ? true : value === 'false' ? false : value;
      else o[key] = value;
    }
    return o;
  });
  return out.length === 1 ? out[0] : out;
}
function fromRaw(raw) {
  raw = raw || {};
  const [date, time] = String(raw.start || '').split(/[ T]/);
  return {
    id: raw.id || '',
    name: raw.name || '',
    description: (raw.description || '').trimEnd(),
    tags: (raw.tags || []).join(', '),
    date: date || '2026-12-15',
    time: time || '11:00',
    cron: raw.cron !== false,
    center: raw.center ? clone(raw.center) : null,
    settings: clone(raw.settings || {}),
    providers: (raw.providers || []).map((p) => ({
      name: p.name || '',
      loc: fromLoc(p.location),
      skills: p.skills ? [...p.skills] : ['air_conditioner'],
      onDuty: p.onDuty !== false,
      online: p.online !== false,
      active: p.active !== false,
      jobs: p.history?.jobs ?? 0,
      daysWorked: p.history?.daysWorked ?? 1,
      lastJobHoursAgo: p.history?.lastJobHoursAgo ?? '',
      openJobs: p.openJobs ?? 0,
      missedOffers: p.missedOffers ?? 0,
      auto: fromAuto(p.autoRespond),
    })),
    complaints: (raw.complaints || []).map((c) => ({
      name: c.name || '',
      device: c.device || 'air_conditioner',
      loc: fromLoc(c.location),
      raisedAt: c.raisedAt || '',
      declinedBy: [...(c.declinedBy || [])],
    })),
    steps: (raw.steps || []).map((s) => ('expect' in s ? { expect: expectFromRaw(s.expect) } : clone(s))),
  };
}
function toRaw(d) {
  const o = {};
  if (d.id) o.id = d.id;
  o.name = d.name;
  if (d.description.trim()) o.description = d.description.trim() + '\n';
  const tags = d.tags.split(',').map((s) => s.trim()).filter(Boolean);
  if (tags.length) o.tags = tags;
  o.start = `${d.date} ${d.time}`;
  if (!d.cron) o.cron = false;
  if (d.center) o.center = d.center;
  const settings = {};
  for (const [k] of SETTINGS) if (d.settings[k] !== undefined && d.settings[k] !== '' && !isNaN(Number(d.settings[k]))) settings[k] = Number(d.settings[k]);
  if (Object.keys(settings).length) o.settings = settings;
  o.providers = d.providers.map((p) => {
    const x = { name: p.name };
    const loc = toLoc(p.loc);
    if (loc !== undefined) x.location = loc;
    if (!(p.skills.length === 1 && p.skills[0] === 'air_conditioner')) x.skills = p.skills;
    if (!p.onDuty) x.onDuty = false;
    if (!p.online) x.online = false;
    if (!p.active) x.active = false;
    const jobs = Number(p.jobs) || 0, days = Number(p.daysWorked) || 1;
    if (jobs || days !== 1 || p.lastJobHoursAgo !== '') {
      x.history = { jobs, daysWorked: days };
      if (p.lastJobHoursAgo !== '' && p.lastJobHoursAgo !== undefined) x.history.lastJobHoursAgo = Number(p.lastJobHoursAgo);
    }
    if (Number(p.openJobs)) x.openJobs = Number(p.openJobs);
    if (Number(p.missedOffers)) x.missedOffers = Number(p.missedOffers);
    const auto = toAuto(p.auto);
    if (auto !== undefined) x.autoRespond = auto;
    return x;
  });
  o.complaints = d.complaints.map((c) => {
    const x = { name: c.name };
    if (c.device !== 'air_conditioner') x.device = c.device;
    const loc = toLoc(c.loc);
    if (loc !== undefined) x.location = loc;
    if (c.raisedAt) x.raisedAt = c.raisedAt;
    if (c.declinedBy.length) x.declinedBy = c.declinedBy;
    return x;
  });
  o.steps = d.steps.map((s) => {
    if ('expect' in s) return { expect: expectToRaw(s.expect) };
    if ('raise' in s) return { raise: Array.isArray(s.raise) && s.raise.length === 1 ? s.raise[0] : s.raise };
    return s;
  });
  return o;
}
function docWorld(d) {
  const center = d.center || { lat: 23.0225, lng: 72.5714, city: 'Ahmedabad' };
  const pos = (l) => {
    if (l.mode === 'offset') return { xKm: Number(l.east) || 0, yKm: Number(l.north) || 0, city: l.city || center.city };
    if (l.mode === 'pin') {
      const lat = Number(l.lat), lng = Number(l.lng);
      if (isNaN(lat) || isNaN(lng)) return { xKm: null, yKm: null, city: l.city };
      return { yKm: (lat - center.lat) * 111.32, xKm: (lng - center.lng) * 111.32 * Math.cos(center.lat * Math.PI / 180), city: l.city };
    }
    return { xKm: null, yKm: null, city: l.mode === 'city' ? l.city : null };
  };
  return {
    center,
    maxDistanceKm: Number(d.settings.maxDistanceKm) || 15,
    providers: d.providers.map((p) => ({ name: p.name, ...pos(p.loc), onDuty: p.onDuty, online: p.online, active: p.active })),
    complaints: d.complaints.map((c) => ({ name: c.name, ...pos(c.loc), device: c.device, preexisting: !!c.raisedAt })),
  };
}

// ── Map ──────────────────────────────────────────────────────────────────────
const MAP = 600;
function renderMap(world, st, opts = {}) {
  const pts = [...world.providers, ...world.complaints].filter((p) => p.xKm !== null);
  const ext = Math.max(18, ...pts.map((p) => Math.max(Math.abs(p.xKm), Math.abs(p.yKm)) + 4));
  const X = (x) => ((x + ext) / (2 * ext)) * MAP;
  const Y = (y) => ((ext - y) / (2 * ext)) * MAP;
  const K = MAP / (2 * ext);
  const svg = sv('svg', { class: 'map', viewBox: `0 0 ${MAP} ${MAP}` });

  // grid rings around the centre
  for (const r of [5, 10, 15, 20, 30, 40].filter((r) => r < ext)) {
    svg.append(sv('circle', { cx: X(0), cy: Y(0), r: r * K, fill: 'none', stroke: '#e6eaf0', 'stroke-dasharray': '2 4' }));
    svg.append(sv('text', { x: X(0) + 3, y: Y(r) + 11, 'font-size': 10, fill: '#a3acb9' }, `${r} km`));
  }
  svg.append(sv('line', { x1: X(0), y1: 0, x2: X(0), y2: MAP, stroke: '#eef1f5' }));
  svg.append(sv('line', { x1: 0, y1: Y(0), x2: MAP, y2: Y(0), stroke: '#eef1f5' }));
  svg.append(sv('text', { x: X(0) - 4, y: 14, 'font-size': 12, 'font-weight': 700, fill: '#a3acb9' }, 'N'));

  const cState = (name) => (st && st.c[name]) || null;
  const pState = (name) => (st && st.p[name]) || null;
  const where = {};
  for (const p of world.providers) if (p.xKm !== null) where['p:' + p.name] = [X(p.xKm), Y(p.yKm)];
  for (const c of world.complaints) if (c.xKm !== null) where['c:' + c.name] = [X(c.xKm), Y(c.yKm)];
  // Several things at (almost) the same spot — e.g. every complaint at the
  // centre — are spread around a small ring so each stays visible.
  const buckets = {};
  for (const [k, [x, y]] of Object.entries(where)) {
    const b = `${Math.round(x / 12)}:${Math.round(y / 12)}`;
    (buckets[b] = buckets[b] || []).push(k);
  }
  for (const keys of Object.values(buckets)) {
    if (keys.length < 2) continue;
    const [cx, cy] = where[keys[0]];
    const radius = 16 + keys.length * 3;
    keys.forEach((k, j) => {
      const a = (2 * Math.PI * j) / keys.length - Math.PI / 2;
      where[k] = [cx + radius * Math.cos(a), cy + radius * Math.sin(a)];
    });
  }

  // range circle around the focused complaint
  const focus = opts.focus && where['c:' + opts.focus];
  if (focus) {
    svg.append(sv('circle', { cx: focus[0], cy: focus[1], r: world.maxDistanceKm * K, fill: 'rgba(37,99,235,.05)', stroke: '#93b4f5', 'stroke-dasharray': '6 5' }));
  }

  // offer / assignment lines
  for (const c of world.complaints) {
    const s = cState(c.name);
    if (!s || !s.provider || !['offered', 'accepted'].includes(s.status)) continue;
    const a = where['c:' + c.name], b = where['p:' + s.provider];
    if (!a || !b) continue;
    svg.append(sv('line', {
      x1: a[0], y1: a[1], x2: b[0], y2: b[1],
      stroke: s.status === 'accepted' ? '#16a34a' : '#2563eb', 'stroke-width': s.status === 'accepted' ? 3 : 2.5,
      'stroke-dasharray': s.status === 'offered' ? '7 5' : null, opacity: 0.85,
    }));
  }

  // providers
  for (const p of world.providers) {
    const at = where['p:' + p.name];
    if (!at) continue;
    const s = pState(p.name) || p;
    const fill = !s.active ? '#fff' : !s.onDuty ? '#c3c9d2' : s.online ? '#0c8d6e' : '#7fd3bd';
    const g = sv('g', { style: opts.onPick ? 'cursor:pointer' : null });
    g.append(sv('circle', { cx: at[0], cy: at[1], r: 11, fill, stroke: !s.active ? '#d93025' : '#fff', 'stroke-width': 2.5 }));
    g.append(sv('text', { x: at[0], y: at[1] + 4, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700, fill: s.onDuty && s.active ? '#fff' : '#4b5563' }, (p.name[0] || '?').toUpperCase()));
    g.append(sv('text', { x: at[0], y: at[1] + 26, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 600, fill: '#374151' }, p.name));
    svg.append(g);
  }

  // complaints
  for (const c of world.complaints) {
    const at = where['c:' + c.name];
    if (!at) continue;
    const s = cState(c.name) || { status: c.preexisting ? 'pool' : 'hidden' };
    if (s.status === 'hidden' && !opts.showHidden) {
      svg.append(sv('rect', { x: at[0] - 8, y: at[1] - 8, width: 16, height: 16, rx: 3, fill: 'none', stroke: '#c3c9d2', 'stroke-dasharray': '3 3' }));
      svg.append(sv('text', { x: at[0], y: at[1] - 13, 'text-anchor': 'middle', 'font-size': 11, fill: '#a3acb9' }, c.name));
      continue;
    }
    const fill = { pool: '#e8890c', waiting: '#e8890c', offered: '#2563eb', accepted: '#16a34a', completed: '#4b5563', hidden: '#e8890c' }[s.status] || '#e8890c';
    svg.append(sv('rect', { x: at[0] - 9, y: at[1] - 9, width: 18, height: 18, rx: 4, fill, stroke: '#fff', 'stroke-width': 2.5 }));
    svg.append(sv('text', { x: at[0], y: at[1] - 14, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 700, fill: '#1f2937' }, c.name));
  }

  if (opts.onPick) {
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * MAP, py = ((e.clientY - r.top) / r.height) * MAP;
      opts.onPick(Math.round(((px / MAP) * 2 * ext - ext) * 10) / 10, Math.round((ext - (py / MAP) * 2 * ext) * 10) / 10);
    });
  }
  return svg;
}
function legend() {
  return el('div', { class: 'legend' },
    el('span', {}, el('i', { class: 'dot', style: 'background:#0c8d6e' }), 'on duty, app open'),
    el('span', {}, el('i', { class: 'dot', style: 'background:#7fd3bd' }), 'on duty, app closed'),
    el('span', {}, el('i', { class: 'dot', style: 'background:#c3c9d2' }), 'off duty'),
    el('span', {}, el('i', { class: 'sq', style: 'background:#e8890c' }), 'waiting'),
    el('span', {}, el('i', { class: 'sq', style: 'background:#2563eb' }), 'offered (- - -)'),
    el('span', {}, el('i', { class: 'sq', style: 'background:#16a34a' }), 'accepted (—)'),
    el('span', {}, el('i', { class: 'sq', style: 'background:#4b5563' }), 'completed'),
  );
}
function noPinNote(world) {
  const list = [...world.providers, ...world.complaints].filter((p) => p.xKm === null)
    .map((p) => `${p.name} (${p.city ? p.city + ', no pin' : 'no address'})`);
  return list.length ? el('div', { class: 'nopin' }, 'Not on the map: ', list.join(' · ')) : null;
}

// ── Playback state from the timeline ─────────────────────────────────────────
function computeState(result, idx) {
  const c = {}, p = {};
  for (const x of result.world.complaints) c[x.name] = { status: x.preexisting ? 'pool' : 'hidden', provider: null, round: 1 };
  for (const x of result.world.providers) p[x.name] = { onDuty: x.onDuty, online: x.online, active: x.active };
  let focus = null;
  for (let i = 0; i <= idx && i < result.timeline.length; i++) {
    const entry = result.timeline[i];
    const e = entry.ev;
    if (entry.subject && c[entry.subject]) focus = entry.subject;
    if (!e) continue;
    const cs = e.complaint && c[e.complaint];
    switch (e.type) {
      case 'raised': if (cs) cs.status = 'pool'; break;
      case 'offered': if (cs) Object.assign(cs, { status: 'offered', provider: e.provider }); break;
      case 'accepted': case 'assigned': if (cs) Object.assign(cs, { status: 'accepted', provider: e.provider }); break;
      case 'rejected': case 'expired': case 'withdrawn': if (cs) Object.assign(cs, { status: 'pool', provider: null }); break;
      case 'waiting': if (cs) Object.assign(cs, { status: 'waiting', reason: e.reason }); break;
      case 'release': if (cs) cs.round += 1; break;
      case 'completed': if (cs) cs.status = 'completed'; break;
      case 'duty': if (p[e.provider]) p[e.provider].onDuty = e.on; break;
      case 'online': if (p[e.provider]) p[e.provider].online = e.on; break;
    }
  }
  return { c, p, focus };
}

// ── Sidebar ──────────────────────────────────────────────────────────────────
function folderTitle(f) {
  if (!f) return 'Other';
  const [letter, ...rest] = f.split('-');
  const name = rest.join(' ');
  return `${letter.toUpperCase()} · ${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}
function renderSidebar() {
  const list = $('#case-list');
  list.innerHTML = '';
  const q = state.filter.toLowerCase();
  const shown = state.scenarios.filter((s) => !q || [s.id, s.name, s.file, ...(s.tags || [])].join(' ').toLowerCase().includes(q));
  const groups = {};
  for (const s of shown) (groups[s.folder] = groups[s.folder] || []).push(s);
  for (const folder of Object.keys(groups).sort()) {
    list.append(el('div', { class: 'group-title' }, folderTitle(folder)));
    for (const s of groups[folder]) {
      const badge = s.errors ? el('span', { class: 'badge err' }, 'invalid')
        : s.last ? el('span', { class: 'badge ' + (s.last.passed ? 'pass' : 'fail') }, s.last.passed ? '✓ pass' : '✗ fail') : null;
      list.append(el('div', {
        class: 'case' + (state.file === s.file && state.mode === 'case' ? ' active' : ''),
        onclick: () => openCase(s.file),
        title: s.file,
      }, el('span', { class: 'cid' }, s.id || '—'), el('span', { class: 'cname' }, s.name), badge));
    }
  }
  if (!shown.length) list.append(el('div', { class: 'empty', style: 'padding:20px' }, 'No cases match.'));
}
async function loadScenarios() {
  state.scenarios = await api('/api/scenarios');
  renderSidebar();
}

// ── Actions ──────────────────────────────────────────────────────────────────
function confirmLeave() {
  return !state.dirty || confirm('You have unsaved changes to this case. Discard them?');
}
async function openCase(file) {
  if (!confirmLeave()) return;
  stopPlay();
  const data = await api('/api/scenario?file=' + encodeURIComponent(file));
  Object.assign(state, {
    mode: 'case', file, doc: fromRaw(data.raw), dirty: false, result: null, runError: null,
    errors: data.errors || [], tab: 'run', placing: null, yamlText: data.yaml,
  });
  history.replaceState(null, '', '#case=' + encodeURIComponent(file));
  renderSidebar();
  renderMain();
  if (data.ok) await runCurrent(false);
}
function nextTeamId() {
  const nums = state.scenarios.map((s) => /^Z-(\d+)$/.exec(s.id || '')).filter(Boolean).map((m) => Number(m[1]));
  return `Z-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(2, '0')}`;
}
function newCase() {
  if (!confirmLeave()) return;
  stopPlay();
  const today = ist(new Date().toISOString()).date;
  Object.assign(state, {
    mode: 'case', file: null, dirty: true, result: null, runError: null, errors: [], tab: 'build', placing: null,
    doc: fromRaw({
      id: nextTeamId(), name: '', tags: ['team'], start: `${today} 11:00`,
      providers: [{ name: 'ravi', location: { north: 3 } }, { name: 'amit', location: { north: 9 } }],
      complaints: [{ name: 'c1' }],
      steps: [{ raise: 'c1' }, { expect: { complaint: 'c1', offeredTo: 'ravi' } }],
    }),
  });
  renderSidebar();
  renderMain();
}
async function runCurrent(switchTab = true) {
  stopPlay();
  state.busy = true;
  state.runError = null;
  renderMain();
  try {
    const body = { scenario: toRaw(state.doc) };
    if (state.file && !state.dirty) body.file = state.file;
    state.result = await api('/api/run', body);
    state.idx = state.result.timeline.length - 1;
    if (switchTab) state.tab = 'run';
    if (body.file) {
      const s = state.scenarios.find((x) => x.file === body.file);
      if (s) s.last = { passed: state.result.passed, checks: state.result.checks };
      renderSidebar();
    }
  } catch (err) {
    state.runError = err.data?.errors ? err.data.errors.join('\n') : err.message;
    state.result = null;
  } finally {
    state.busy = false;
    renderMain();
  }
}
async function runAll() {
  if (!confirmLeave()) return;
  stopPlay();
  Object.assign(state, { mode: 'runall', runAll: null, file: null, dirty: false });
  renderSidebar();
  renderMain();
  // One request per case (not one long request), so the shared copy stays
  // within hosting time limits and shows progress.
  const results = [];
  const cases = state.scenarios.filter((s) => !s.errors);
  for (const [n, s] of cases.entries()) {
    state.runAllProgress = `${n + 1} / ${cases.length} — ${s.id || ''} ${s.name}`;
    renderMain();
    try {
      const data = await api('/api/scenario?file=' + encodeURIComponent(s.file));
      const r = await api('/api/run', { yaml: data.yaml, file: s.file });
      results.push({ file: s.file, id: r.id, name: r.name, passed: r.passed, checks: r.checks, failures: r.failures });
      s.last = { passed: r.passed, checks: r.checks };
    } catch (err) {
      results.push({ file: s.file, id: s.id, name: s.name, passed: false, checks: 0, failures: [err.message] });
      s.last = { passed: false, checks: 0 };
    }
    renderSidebar();
    if (state.mode !== 'runall') return; // user opened something else
  }
  state.runAll = results;
  renderMain();
}
async function downloadCase(fromYaml) {
  try {
    const yaml = fromYaml ? $('#yaml-text').value : (await api('/api/stringify', { scenario: toRaw(state.doc) })).yaml;
    const name = (state.file ? state.file.split('/').pop()
      : `${(state.doc.id + '-' + state.doc.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'new-case'}.yaml`);
    const a = el('a', { href: URL.createObjectURL(new Blob([yaml], { type: 'text/yaml' })), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    toast(`Downloaded ${name} — add it to nexus/simulator/scenarios/z-team/ in the repo to keep it`);
  } catch (err) {
    toast(err.message, true);
  }
}
async function saveCase(fromYaml) {
  if (state.readOnly) return downloadCase(fromYaml);
  let file = state.file;
  const existing = !!file;
  if (!file) {
    const slug = (state.doc.id + '-' + state.doc.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
    file = prompt('Save as (inside simulator/scenarios):', `z-team/${slug || 'new-case'}.yaml`);
    if (!file) return;
  }
  try {
    const body = fromYaml ? { file, yaml: $('#yaml-text').value, overwrite: existing } : { file, scenario: toRaw(state.doc), overwrite: existing };
    const res = await api('/api/save', body);
    if (fromYaml) {
      const parsed = await api('/api/parse', { yaml: body.yaml });
      if (parsed.raw) state.doc = fromRaw(parsed.raw);
    }
    state.file = res.file;
    state.dirty = false;
    toast(`Saved ${res.file}`);
    await loadScenarios();
    renderMain();
  } catch (err) {
    toast(err.message, true);
  }
}
let validateTimer;
function changed(structural) {
  state.dirty = true;
  if (structural) renderMain();
  else refreshSide();
  clearTimeout(validateTimer);
  validateTimer = setTimeout(async () => {
    try {
      const r = await api('/api/parse', { scenario: toRaw(state.doc) });
      state.errors = r.errors;
    } catch (err) {
      state.errors = [err.message];
    }
    refreshSide();
  }, 350);
}

// ── Playback ─────────────────────────────────────────────────────────────────
function stopPlay() {
  if (state.playing) clearInterval(state.playing);
  state.playing = null;
}
function setIdx(i) {
  if (!state.result) return;
  state.idx = Math.max(0, Math.min(state.result.timeline.length - 1, i));
  updatePlayback();
}
function togglePlay() {
  if (state.playing) {
    stopPlay();
    updatePlayback();
    return;
  }
  if (state.idx >= state.result.timeline.length - 1) state.idx = 0;
  state.playing = setInterval(() => {
    if (state.idx >= state.result.timeline.length - 1) {
      stopPlay();
      updatePlayback();
      return;
    }
    setIdx(state.idx + 1);
  }, 700);
  updatePlayback();
}
function updatePlayback() {
  const r = state.result;
  if (!r || !$('#map-slot')) return;
  const st = computeState(r, state.idx);
  const entry = r.timeline[state.idx];
  $('#map-slot').replaceChildren(renderMap(r.world, st, { focus: st.focus }));
  const t = ist(entry.at);
  $('#clock').textContent = `${t.wd} ${t.date.slice(5)}  ${t.time}`;
  $('#scrub').value = state.idx;
  $('#btn-play').textContent = state.playing ? '⏸' : '▶';
  $('#now-event').replaceChildren(
    entry.kind === 'day' ? el('b', {}, `New day — ${t.wd} ${t.date}`)
      : el('span', {}, entry.subject ? el('b', {}, entry.subject + ' ') : '', entry.text),
  );
  const rows = document.querySelectorAll('#timeline [data-i]');
  rows.forEach((row) => {
    const i = Number(row.dataset.i);
    row.classList.toggle('current', i === state.idx);
    row.classList.toggle('future', i > state.idx);
  });
  const cur = $(`#timeline [data-i="${state.idx}"]`);
  if (cur && state.playing) cur.scrollIntoView({ block: 'nearest' });
}

// ── Main views ───────────────────────────────────────────────────────────────
function renderMain() {
  const main = $('#main');
  main.replaceChildren();
  if (state.mode === 'welcome') return main.append(welcomeView());
  if (state.mode === 'runall') return main.append(runAllView());
  main.append(caseHeader(), tabs());
  if (state.tab === 'run') main.append(runView());
  else if (state.tab === 'build') main.append(buildView());
  else main.append(yamlView());
  if (state.tab === 'run') updatePlayback();
}
function welcomeView() {
  return el('div', { class: 'empty' },
    el('h2', {}, 'Complaint assignment, simulated'),
    el('p', {}, 'Pick a case on the left to watch it play out on the map, or create your own.'),
    el('p', {}, 'Everything runs locally on a throwaway database with a simulated clock — nothing is sent to anyone.'),
    el('div', { class: 'inline', style: 'justify-content:center;margin-top:16px' },
      el('button', { class: 'btn primary', onclick: runAll }, '▶ Run all cases'),
      el('button', { class: 'btn', onclick: newCase }, '＋ New case')),
  );
}
function runAllView() {
  const card = el('div', { class: 'card' }, el('h3', {}, 'All cases'));
  if (!state.runAll) {
    card.append(el('p', {}, el('span', { class: 'spinner' }), '  Running every case… ', el('b', {}, state.runAllProgress)));
    return card;
  }
  const failed = state.runAll.filter((r) => !r.passed).length;
  const banner = el('div', { class: 'banner ' + (failed ? 'fail' : 'pass') },
    failed ? `${failed} of ${state.runAll.length} cases failed` : `All ${state.runAll.length} cases passed`);
  for (const r of state.runAll) {
    card.append(el('div', { class: 'runall-row', onclick: () => openCase(r.file) },
      el('span', { class: 'badge ' + (r.passed ? 'pass' : 'fail') }, r.passed ? '✓ pass' : '✗ fail'),
      el('b', {}, r.id || ''),
      el('span', {}, r.name, r.passed ? '' : el('div', { class: 'hint', style: 'color:var(--red)' }, (r.failures || []).join(' · '))),
      el('span', { class: 'hint' }, `${r.checks} checks`)));
  }
  return el('div', {}, banner, card);
}
function caseHeader() {
  const d = state.doc;
  return el('div', { class: 'card case-head' },
    el('div', {},
      el('h2', {}, d.id ? el('span', { style: 'color:var(--brand)' }, d.id + '  ') : '', d.name || el('i', { style: 'color:var(--muted)' }, 'Untitled case')),
      el('div', { class: 'hint' }, state.file ? `simulator/scenarios/${state.file}` : 'not saved yet', state.dirty ? ' · unsaved changes' : ''),
      d.description ? el('p', { class: 'desc' }, d.description) : null,
      el('div', { class: 'tags' }, d.tags.split(',').map((t) => t.trim()).filter(Boolean).map((t) => el('span', { class: 'tag' }, t)))),
    el('div', { class: 'head-actions' },
      el('button', { class: 'btn primary', onclick: runCurrent, disabled: state.busy }, state.busy ? 'Running…' : '▶ Run'),
      state.readOnly
        ? el('button', { class: 'btn', onclick: () => downloadCase(false) }, '⬇ Download .yaml')
        : el('button', { class: 'btn', onclick: () => saveCase(false), disabled: !state.dirty && !!state.file }, '💾 Save')));
}
function tabs() {
  const t = (id, label) => el('div', {
    class: 'tab' + (state.tab === id ? ' active' : ''),
    onclick: async () => {
      if (id === 'yaml') {
        try {
          state.yamlText = (await api('/api/stringify', { scenario: toRaw(state.doc) })).yaml;
        } catch (err) {
          toast(err.message, true);
        }
      }
      state.tab = id;
      stopPlay();
      renderMain();
    },
  }, label);
  return el('div', { class: 'tabs' }, t('run', '▶ Run & watch'), t('build', '✎ Build / edit'), t('yaml', '{ } YAML'));
}

// ── Run & watch ──────────────────────────────────────────────────────────────
function runView() {
  if (state.busy) return el('div', { class: 'card' }, el('span', { class: 'spinner' }), '  Simulating…');
  if (state.runError) {
    return el('div', {}, el('div', { class: 'errors' }, 'This case can\'t run yet:\n' + state.runError),
      el('button', { class: 'btn', onclick: () => { state.tab = 'build'; renderMain(); } }, '✎ Fix it in the builder'));
  }
  const r = state.result;
  if (!r) {
    const world = docWorld(state.doc);
    return el('div', { class: 'run-grid' },
      el('div', { class: 'card' }, el('h3', {}, 'Starting position'), renderMap(world, null, { showHidden: false }), legend(), noPinNote(world)),
      el('div', { class: 'card' }, el('h3', {}, 'Not run yet'), el('p', {}, 'Press ▶ Run to play this case.')));
  }

  const banner = el('div', { class: 'banner ' + (r.passed ? 'pass' : 'fail') },
    el('div', {}, r.passed ? `✔ PASS — all ${r.checks} checks passed` : `✘ FAIL — ${r.failures.length} problem(s)`,
      r.failures.length ? el('ul', { class: 'failures' }, r.failures.map((f) => el('li', {}, f))) : null),
    el('span', { class: 'meta' }, `simulated ${ist(r.startedAt).wd} ${ist(r.startedAt).time} → ${ist(r.endedAt).wd} ${ist(r.endedAt).time} IST · ran in ${(r.runtimeMs / 1000).toFixed(1)}s`));

  const last = r.timeline.length - 1;
  const mapCard = el('div', { class: 'card' },
    el('h3', {}, 'Map'),
    el('div', { id: 'map-slot', class: 'map-wrap' }),
    legend(),
    noPinNote(r.world),
    el('div', { class: 'player' },
      el('button', { class: 'btn small', title: 'Start', onclick: () => { stopPlay(); setIdx(0); } }, '⏮'),
      el('button', { class: 'btn small', title: 'Previous event', onclick: () => { stopPlay(); setIdx(state.idx - 1); } }, '◀'),
      el('button', { class: 'btn small blue', id: 'btn-play', title: 'Play', onclick: togglePlay }, '▶'),
      el('button', { class: 'btn small', title: 'Next event', onclick: () => { stopPlay(); setIdx(state.idx + 1); } }, '▶|'),
      el('button', { class: 'btn small', title: 'End', onclick: () => { stopPlay(); setIdx(last); } }, '⏭'),
      el('input', { type: 'range', id: 'scrub', min: 0, max: last, value: state.idx, oninput: (e) => { stopPlay(); setIdx(Number(e.target.value)); } }),
      el('span', { class: 'clock', id: 'clock' })),
    el('div', { class: 'now-event', id: 'now-event' }));

  const tl = el('div', { class: 'timeline', id: 'timeline' });
  r.timeline.forEach((e, i) => {
    if (e.kind === 'day') {
      const t = ist(e.at);
      tl.append(el('div', { class: 'tl-day', 'data-i': i }, `${t.wd} ${t.date}`));
      return;
    }
    tl.append(el('div', { class: `tl ${e.kind}`, 'data-i': i, onclick: () => { stopPlay(); setIdx(i); } },
      el('span', { class: 't' }, ist(e.at).time),
      el('span', { class: 's', title: e.subject }, e.subject),
      el('span', { class: 'x' }, e.kind === 'action' ? '▶ ' + e.text : e.text)));
  });
  const tlCard = el('div', { class: 'card' }, el('h3', {}, 'Timeline ', el('span', { class: 'hint' }, '— click any line to see the map at that moment')), tl);

  const providers = el('table', { class: 'stats' },
    el('tr', {}, ['Provider', 'Offers', 'Accepted', 'Rejected', 'Missed', 'Withdrawn', 'Duty at end'].map((h) => el('th', {}, h))),
    r.providers.map((p) => el('tr', {}, el('td', {}, el('b', {}, p.name)), el('td', {}, p.offers), el('td', {}, p.accepted),
      el('td', {}, p.rejected), el('td', {}, p.missed), el('td', {}, p.withdrawn), el('td', {}, p.onDuty ? 'on' : 'off'))));
  const complaints = el('table', { class: 'stats' },
    el('tr', {}, ['Complaint', 'Final state', 'Offers', 'Round', 'Raised → accepted'].map((h) => el('th', {}, h))),
    r.complaints.map((c) => el('tr', {}, el('td', {}, el('b', {}, c.name)), el('td', {}, c.state), el('td', {}, c.offers),
      el('td', {}, c.round), el('td', {}, fmtDur(c.waitMs)))));

  return el('div', {}, banner,
    el('div', { class: 'run-grid' }, mapCard, tlCard),
    el('div', { class: 'two' }, el('div', { class: 'card' }, el('h3', {}, 'Providers'), providers),
      el('div', { class: 'card' }, el('h3', {}, 'Complaints'), complaints)));
}

// ── Build / edit ─────────────────────────────────────────────────────────────
function bind(obj, key, opts = {}) {
  return (e) => {
    const t = e.target;
    obj[key] = t.type === 'checkbox' ? t.checked : opts.number ? (t.value === '' ? '' : Number(t.value)) : t.value;
    changed(!!opts.structural);
  };
}
function input(obj, key, attrs = {}, opts = {}) {
  const ev = opts.structural ? 'onchange' : 'oninput';
  return el('input', Object.assign({ type: 'text', value: obj[key] ?? '', [ev]: bind(obj, key, opts) }, attrs));
}
function select(obj, key, options, opts = {}) {
  return el('select', { class: opts.class, onchange: bind(obj, key, { structural: opts.structural !== false }) },
    options.map(([v, label]) => el('option', { value: v, selected: String(obj[key]) === String(v) }, label)));
}
function checkbox(obj, key, label, structural) {
  return el('label', {}, el('input', { type: 'checkbox', checked: !!obj[key], onchange: bind(obj, key, { structural }) }), label);
}
function moveItem(arr, i, delta) {
  const j = i + delta;
  if (j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  changed(true);
}
function locationEditor(item, kind, i) {
  const l = item.loc;
  const placing = state.placing && state.placing.kind === kind && state.placing.i === i;
  const fields = [];
  if (l.mode === 'offset') {
    fields.push(el('span', { class: 'lbl' }, 'N'), input(l, 'north', { type: 'number', step: '0.5', class: 'num', title: 'km north of centre (negative = south)' }, { number: true }),
      el('span', { class: 'lbl' }, 'E'), input(l, 'east', { type: 'number', step: '0.5', class: 'num', title: 'km east of centre (negative = west)' }, { number: true }),
      el('span', { class: 'lbl' }, 'km'));
  } else if (l.mode === 'pin') {
    fields.push(input(l, 'lat', { type: 'number', step: '0.0001', class: 'num', placeholder: 'lat' }, { number: true }),
      input(l, 'lng', { type: 'number', step: '0.0001', class: 'num', placeholder: 'lng' }, { number: true }));
  }
  if (l.mode === 'city' || l.mode === 'pin' || l.mode === 'offset') {
    fields.push(input(l, 'city', { placeholder: l.mode === 'city' ? 'City' : 'city (optional)', style: 'width:110px' }));
  }
  return el('div', { style: 'grid-column: 1 / -1' },
    el('span', { class: 'lbl' }, 'Location'),
    el('div', { class: 'inline' },
      select(l, 'mode', [['offset', 'km from centre'], ['pin', 'map pin (lat/lng)'], ['city', 'city only (no pin)'], ['none', 'no address']]),
      fields,
      l.mode === 'offset' ? el('button', {
        class: 'btn small' + (placing ? ' blue' : ''),
        onclick: () => { state.placing = placing ? null : { kind, i }; renderMain(); },
      }, placing ? '📍 click the map…' : '📍 place on map') : null));
}
function providerCard(p, i) {
  const d = state.doc;
  const placing = state.placing && state.placing.kind === 'providers' && state.placing.i === i;
  return el('div', { class: 'entity' + (placing ? ' placing' : '') },
    el('div', { class: 'entity-head' },
      el('div', { class: 'inline' }, el('b', {}, '👷'), input(p, 'name', { placeholder: 'name', style: 'width:130px;font-weight:700' }, { structural: true })),
      el('div', { class: 'step-actions' },
        el('button', { class: 'btn ghost small', title: 'Up', onclick: () => moveItem(d.providers, i, -1) }, '↑'),
        el('button', { class: 'btn ghost small', title: 'Down', onclick: () => moveItem(d.providers, i, 1) }, '↓'),
        el('button', { class: 'btn ghost small danger', title: 'Remove', onclick: () => { d.providers.splice(i, 1); state.placing = null; changed(true); } }, '✕'))),
    el('div', { class: 'entity-grid' },
      locationEditor(p, 'providers', i),
      el('div', { style: 'grid-column: 1 / -1' }, el('span', { class: 'lbl' }, 'Skills'),
        el('div', { class: 'checks' }, DEVICES.map((k) => el('label', {},
          el('input', { type: 'checkbox', checked: p.skills.includes(k), onchange: (e) => {
            p.skills = e.target.checked ? [...p.skills, k] : p.skills.filter((x) => x !== k);
            changed(false);
          } }), DEVICE_LABEL[k])))),
      el('div', {}, el('span', { class: 'lbl' }, 'Status'), el('div', { class: 'checks' },
        checkbox(p, 'onDuty', 'on duty', true), checkbox(p, 'online', 'app open', true), checkbox(p, 'active', 'active', true))),
      el('div', {}, el('span', { class: 'lbl' }, 'Last 7 days'), el('div', { class: 'inline' },
        input(p, 'jobs', { type: 'number', min: 0, class: 'num', title: 'jobs accepted' }, { number: true }), 'jobs in',
        input(p, 'daysWorked', { type: 'number', min: 1, class: 'num', title: 'days worked' }, { number: true }), 'days')),
      el('div', {}, el('span', { class: 'lbl' }, 'Last job (hours ago)'), input(p, 'lastJobHoursAgo', { type: 'number', min: 0, class: 'num', placeholder: '24' }, { number: true })),
      el('div', {}, el('span', { class: 'lbl' }, 'Open jobs now'), input(p, 'openJobs', { type: 'number', min: 0, class: 'num' }, { number: true })),
      el('div', {}, el('span', { class: 'lbl' }, 'Missed offers in a row'), input(p, 'missedOffers', { type: 'number', min: 0, class: 'num' }, { number: true })),
      el('div', { style: 'grid-column: span 2' }, el('span', { class: 'lbl' }, 'How they answer offers'), el('div', { class: 'inline' },
        select(p.auto, 'mode', AUTO_OPTIONS),
        p.auto.mode !== 'none' && p.auto.mode !== 'ignore'
          ? el('span', { class: 'inline' }, 'after', input(p.auto, 'after', { type: 'number', min: 0, class: 'num' }, { number: true }), 'min') : null))));
}
function complaintCard(c, i) {
  const d = state.doc;
  const placing = state.placing && state.placing.kind === 'complaints' && state.placing.i === i;
  return el('div', { class: 'entity' + (placing ? ' placing' : '') },
    el('div', { class: 'entity-head' },
      el('div', { class: 'inline' }, el('b', {}, '🧾'), input(c, 'name', { placeholder: 'name', style: 'width:130px;font-weight:700' }, { structural: true }),
        select(c, 'device', DEVICES.map((k) => [k, DEVICE_LABEL[k]]))),
      el('div', { class: 'step-actions' },
        el('button', { class: 'btn ghost small', onclick: () => moveItem(d.complaints, i, -1) }, '↑'),
        el('button', { class: 'btn ghost small', onclick: () => moveItem(d.complaints, i, 1) }, '↓'),
        el('button', { class: 'btn ghost small danger', onclick: () => { d.complaints.splice(i, 1); state.placing = null; changed(true); } }, '✕'))),
    el('div', { class: 'entity-grid' },
      locationEditor(c, 'complaints', i),
      el('div', {}, el('span', { class: 'lbl' }, 'Already waiting since'), input(c, 'raisedAt', { placeholder: 'empty = raised by a step', title: 'e.g. -10h or 2026-12-14 22:00' }, { structural: true })),
      c.raisedAt ? el('div', { style: 'grid-column: span 2' }, el('span', { class: 'lbl' }, 'Declined earlier by'),
        el('div', { class: 'checks' }, d.providers.map((p) => el('label', {},
          el('input', { type: 'checkbox', checked: c.declinedBy.includes(p.name), onchange: (e) => {
            c.declinedBy = e.target.checked ? [...c.declinedBy, p.name] : c.declinedBy.filter((x) => x !== p.name);
            changed(false);
          } }), p.name)))) : null));
}
const providerOptions = () => state.doc.providers.map((p) => [p.name, p.name]);
const complaintOptions = () => state.doc.complaints.map((c) => [c.name, c.name]);
function defaultStep(type) {
  const p = state.doc.providers[0]?.name || '', c = state.doc.complaints[0]?.name || '';
  switch (type) {
    case 'raise': return { raise: c ? [c] : [] };
    case 'advance': return { advance: '6m' };
    case 'advanceTo': return { advanceTo: `${state.doc.date} 17:00` };
    case 'complete': return { complete: c };
    case 'adminAssign': return { adminAssign: { complaint: c, provider: p } };
    case 'sweep': return { sweep: true };
    case 'note': return { note: '' };
    case 'expect': return { expect: [{ type: 'complaint', subject: c, props: [{ key: 'offeredTo', value: p }] }] };
    default: return { [type]: p };
  }
}
function valueInput(prop, kind) {
  if (kind === 'provider') return select(prop, 'value', providerOptions(), { structural: false });
  if (kind === 'complaintOrNone') return select(prop, 'value', [['none', 'none'], ...complaintOptions()], { structural: false });
  if (kind === 'bool') return select(prop, 'value', [['true', 'yes'], ['false', 'no']], { structural: false });
  if (kind === 'waiting') return select(prop, 'value', [['true', 'yes (any reason)'], ['no-provider', 'yes — no provider'], ['providers-busy', 'yes — providers busy'], ['false', 'no']], { structural: false });
  if (kind === 'number') return input(prop, 'value', { type: 'number', class: 'num' });
  if (kind === 'providers') return input(prop, 'value', { placeholder: 'ravi, amit', style: 'width:160px' });
  return input(prop, 'value');
}
function defaultValue(kind) {
  return { provider: state.doc.providers[0]?.name || '', complaintOrNone: 'none', bool: 'true', waiting: 'true', number: '1', providers: '' }[kind] ?? '';
}
function checkGroupEditor(groups, gi) {
  const g = groups[gi];
  const subjects = [
    ...state.doc.complaints.map((c) => [`complaint:${c.name}`, `complaint ${c.name}`]),
    ...state.doc.providers.map((p) => [`provider:${p.name}`, `provider ${p.name}`]),
    ['global:', 'overall'],
  ];
  const holder = { v: `${g.type}:${g.subject}` };
  return el('div', { class: 'check-group' },
    el('div', { class: 'inline' },
      el('select', { onchange: (e) => {
        const [type, subject] = e.target.value.split(':');
        g.type = type; g.subject = subject;
        g.props = [{ key: PROPS[type][0][0], value: defaultValue(PROPS[type][0][2]) }];
        changed(true);
      } }, subjects.map(([v, label]) => el('option', { value: v, selected: v === holder.v }, label))),
      el('button', { class: 'btn ghost small danger', title: 'Remove this check', onclick: () => { groups.splice(gi, 1); changed(true); } }, '✕')),
    g.props.map((prop, pi) => el('div', { class: 'prop-row' },
      el('select', { onchange: (e) => {
        prop.key = e.target.value;
        prop.value = defaultValue(propKind(g.type, prop.key));
        changed(true);
      } }, PROPS[g.type].map(([k, label]) => el('option', { value: k, selected: k === prop.key }, label))),
      valueInput(prop, propKind(g.type, prop.key)),
      el('button', { class: 'btn ghost small', title: 'Remove', onclick: () => { g.props.splice(pi, 1); changed(true); } }, '−'))),
    el('button', { class: 'btn ghost small', onclick: () => {
      const used = new Set(g.props.map((p) => p.key));
      const next = PROPS[g.type].find(([k]) => !used.has(k)) || PROPS[g.type][0];
      g.props.push({ key: next[0], value: defaultValue(next[2]) });
      changed(true);
    } }, '＋ and also…'));
}
function stepEditor(step, i) {
  const steps = state.doc.steps;
  const type = Object.keys(step)[0];
  let body;
  if (type === 'raise') {
    const sel = [].concat(step.raise);
    body = el('div', { class: 'checks' }, state.doc.complaints.map((c) => el('label', {},
      el('input', { type: 'checkbox', checked: sel.includes(c.name), onchange: (e) => {
        const cur = [].concat(step.raise).filter(Boolean);
        step.raise = e.target.checked ? [...cur, c.name] : cur.filter((x) => x !== c.name);
        changed(false);
      } }), c.name)));
  } else if (type === 'advance') {
    body = el('div', { class: 'inline' }, input(step, 'advance', { style: 'width:90px' }),
      ['1m', '6m', '30m', '1h', '1d'].map((v) => el('button', { class: 'btn ghost small', onclick: () => { step.advance = v; changed(true); } }, v)),
      el('span', { class: 'hint' }, 'tip: offers expire at minute 6'));
  } else if (type === 'advanceTo') {
    const [dd, tt] = String(step.advanceTo).split(' ');
    const holder = { d: dd, t: tt };
    const upd = () => { step.advanceTo = `${holder.d} ${holder.t}`; changed(false); };
    body = el('div', { class: 'inline' },
      el('input', { type: 'date', value: holder.d, onchange: (e) => { holder.d = e.target.value; upd(); } }),
      el('input', { type: 'time', value: holder.t, onchange: (e) => { holder.t = e.target.value; upd(); } }), el('span', { class: 'hint' }, 'IST'));
  } else if (PROVIDER_STEPS.includes(type)) {
    body = select(step, type, providerOptions(), { structural: false });
  } else if (type === 'complete') {
    body = select(step, 'complete', complaintOptions(), { structural: false });
  } else if (type === 'adminAssign') {
    body = el('div', { class: 'inline' }, select(step.adminAssign, 'complaint', complaintOptions(), { structural: false }), 'to',
      select(step.adminAssign, 'provider', providerOptions(), { structural: false }));
  } else if (type === 'note') {
    body = input(step, 'note', { class: 'w-full', placeholder: 'comment shown in the timeline' });
  } else if (type === 'expect') {
    body = el('div', {}, step.expect.map((_, gi) => checkGroupEditor(step.expect, gi)),
      el('button', { class: 'btn ghost small', onclick: () => {
        step.expect.push(defaultStep('expect').expect[0]);
        changed(true);
      } }, '＋ another subject'));
  } else {
    body = el('span', { class: 'hint' }, 'runs the every-minute sweep right now');
  }
  return el('div', { class: 'step' + (type === 'expect' ? ' expect' : '') },
    el('span', { class: 'n' }, i + 1),
    el('select', { class: 'type', onchange: (e) => { steps[i] = defaultStep(e.target.value); changed(true); } },
      STEP_DEFS.map(([k, label]) => el('option', { value: k, selected: k === type }, label))),
    el('div', { class: 'body' }, body),
    el('div', { class: 'step-actions' },
      el('button', { class: 'btn ghost small', title: 'Up', onclick: () => moveItem(steps, i, -1) }, '↑'),
      el('button', { class: 'btn ghost small', title: 'Down', onclick: () => moveItem(steps, i, 1) }, '↓'),
      el('button', { class: 'btn ghost small', title: 'Duplicate', onclick: () => { steps.splice(i + 1, 0, clone(step)); changed(true); } }, '⧉'),
      el('button', { class: 'btn ghost small danger', title: 'Remove', onclick: () => { steps.splice(i, 1); changed(true); } }, '✕')));
}
function buildView() {
  const d = state.doc;
  const basics = el('div', { class: 'card' }, el('h3', {}, 'Case'),
    el('div', { class: 'form-row' }, el('label', {}, 'ID'), input(d, 'id', { placeholder: 'Z-01', style: 'width:100px' }, { structural: true })),
    el('div', { class: 'form-row' }, el('label', {}, 'What must happen'), input(d, 'name', { class: 'w-full', placeholder: 'One sentence' }, { structural: true })),
    el('div', { class: 'form-row' }, el('label', {}, 'Why it matters'), el('textarea', { rows: 3, value: d.description, oninput: bind(d, 'description') })),
    el('div', { class: 'form-row' }, el('label', {}, 'Tags'), input(d, 'tags', { class: 'w-full', placeholder: 'pool, team' })),
    el('div', { class: 'form-row' }, el('label', {}, 'Starts at (IST)'), el('div', { class: 'inline' },
      el('input', { type: 'date', value: d.date, onchange: bind(d, 'date') }),
      el('input', { type: 'time', value: d.time, onchange: bind(d, 'time') }),
      checkbox(d, 'cron', 'sweep runs every minute (like production)', false))));

  const settings = el('details', { class: 'card' }, el('summary', { style: 'cursor:pointer;font-weight:700' }, 'Settings for this case ', el('span', { class: 'hint' }, '(blank = production default)')),
    el('div', { class: 'settings-grid', style: 'margin-top:10px' }, SETTINGS.map(([k, def, label]) => el('label', {}, label,
      el('input', { type: 'number', class: 'num', placeholder: String(def), value: d.settings[k] ?? '', oninput: (e) => {
        if (e.target.value === '') delete d.settings[k]; else d.settings[k] = Number(e.target.value);
        changed(false);
      } })))));
  if (Object.keys(d.settings).length) settings.open = true;

  const providers = el('div', { class: 'card' }, el('h3', {}, `Providers (${d.providers.length})`),
    d.providers.map(providerCard),
    el('button', { class: 'btn small', onclick: () => {
      const n = d.providers.length + 1;
      d.providers.push(fromRaw({ providers: [{ name: `p${n}`, location: { east: n * 2 } }] }).providers[0]);
      changed(true);
    } }, '＋ Add provider'));

  const complaints = el('div', { class: 'card' }, el('h3', {}, `Complaints (${d.complaints.length})`),
    d.complaints.map(complaintCard),
    el('button', { class: 'btn small', onclick: () => {
      d.complaints.push(fromRaw({ complaints: [{ name: `c${d.complaints.length + 1}` }] }).complaints[0]);
      changed(true);
    } }, '＋ Add complaint'));

  const addType = { v: 'advance' };
  const steps = el('div', { class: 'card' }, el('h3', {}, 'What happens, in order'),
    el('div', {}, d.steps.map(stepEditor)),
    el('div', { class: 'inline', style: 'margin-top:10px' },
      el('select', { onchange: (e) => { addType.v = e.target.value; } }, STEP_DEFS.map(([k, label]) => el('option', { value: k, selected: k === 'advance' }, label))),
      el('button', { class: 'btn small', onclick: () => { d.steps.push(defaultStep(addType.v)); changed(true); } }, '＋ Add step'),
      el('button', { class: 'btn small', onclick: () => { d.steps.push(defaultStep('expect')); changed(true); } }, '＋ Add check')));

  const side = el('div', { class: 'sticky' }, el('div', { id: 'build-side' }));
  const view = el('div', {},
    el('div', { class: 'build-grid' }, el('div', {}, basics, settings, providers, complaints, steps), side),
    el('div', { class: 'footer-actions' },
      el('button', { class: 'btn', onclick: () => saveCase(false) }, state.readOnly ? '⬇ Download .yaml' : '💾 Save'),
      el('button', { class: 'btn primary', onclick: runCurrent }, '▶ Run this case')));
  setTimeout(refreshSide, 0);
  return view;
}
function refreshSide() {
  const slot = $('#build-side');
  if (!slot) return;
  const world = docWorld(state.doc);
  const onPick = state.placing ? (x, y) => {
    const item = state.doc[state.placing.kind][state.placing.i];
    if (item) Object.assign(item.loc, { mode: 'offset', north: y, east: x });
    state.placing = null;
    changed(true);
  } : null;
  slot.replaceChildren(...[
    state.errors.length ? el('div', { class: 'errors' }, 'Not runnable yet:\n• ' + state.errors.join('\n• ')) : null,
    el('div', { class: 'card' },
      el('h3', {}, 'Starting position ', state.placing ? el('span', { class: 'hint', style: 'color:var(--blue)' }, '— click where it should be') : ''),
      renderMap(world, null, { showHidden: true, onPick }),
      legend(), noPinNote(world),
      el('p', { class: 'hint' }, `The dashed rings are 5 / 10 / 15 km from the centre (${world.center.city}). Max offer distance: ${world.maxDistanceKm} km.`)),
  ].filter(Boolean));
}

// ── YAML ─────────────────────────────────────────────────────────────────────
function yamlView() {
  return el('div', { class: 'card' },
    el('h3', {}, 'YAML ', el('span', { class: 'hint' }, '— the file the case is saved as. Edit here for full control; comments are kept when you save from this tab.')),
    el('textarea', { id: 'yaml-text', class: 'yaml-editor', value: state.yamlText, spellcheck: 'false', oninput: (e) => { state.yamlText = e.target.value; state.dirty = true; } }),
    el('div', { class: 'footer-actions' },
      el('button', { class: 'btn', onclick: async () => {
        try {
          const r = await api('/api/parse', { yaml: $('#yaml-text').value });
          if (!r.raw) throw new Error(r.errors.join('\n'));
          state.doc = fromRaw(r.raw);
          state.errors = r.errors;
          state.dirty = true;
          state.tab = 'build';
          renderMain();
          if (r.errors.length) toast('Loaded into the builder, but it has errors — see the right-hand panel', true);
        } catch (err) {
          toast(err.message, true);
        }
      } }, '⇦ Load into builder'),
      el('button', { class: 'btn', onclick: () => saveCase(true) }, state.readOnly ? '⬇ Download .yaml' : '💾 Save YAML'),
      el('button', { class: 'btn primary', onclick: async () => {
        try {
          const r = await api('/api/parse', { yaml: $('#yaml-text').value });
          if (!r.raw || !r.ok) throw new Error((r.errors || []).join('\n'));
          state.doc = fromRaw(r.raw);
          await runCurrent();
        } catch (err) {
          toast(err.message, true);
        }
      } }, '▶ Run')));
}

// ── Boot ─────────────────────────────────────────────────────────────────────
$('#search').addEventListener('input', (e) => { state.filter = e.target.value; renderSidebar(); });
$('#btn-new').addEventListener('click', newCase);
$('#btn-run-all').addEventListener('click', runAll);
window.addEventListener('beforeunload', (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('keydown', (e) => {
  if (state.mode !== 'case' || state.tab !== 'run' || !state.result) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (e.key === 'ArrowRight') { stopPlay(); setIdx(state.idx + 1); }
  if (e.key === 'ArrowLeft') { stopPlay(); setIdx(state.idx - 1); }
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
});
(async () => {
  try {
    const info = await api('/api/info');
    state.readOnly = !!info.readOnly;
    $('#dbinfo').textContent = info.hosted
      ? `shared test environment · runs one at a time · nothing is sent to real users`
      : `local virtual environment · database ${info.db}`;
    await loadScenarios();
  } catch (err) {
    toast('Cannot reach the simulator server: ' + err.message, true);
  }
  renderMain();
  const m = /^#case=([^&]+)(?:&tab=(\w+))?$/.exec(location.hash);
  if (m) {
    await openCase(decodeURIComponent(m[1])).catch((err) => toast(err.message, true));
    if (m[2] && ['run', 'build', 'yaml'].includes(m[2]) && m[2] !== 'run') { state.tab = m[2]; renderMain(); }
  }
})();
