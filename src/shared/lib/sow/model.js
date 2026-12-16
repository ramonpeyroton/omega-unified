// Scope of Work — pure rules (no network, no React). Unit-tested in
// tests/scopeOfWork.test.js.
//
// A scope lives in scopes_of_work.data:
//   { v, job_label, estimate_label, brief, areas[], questions[], lost[],
//     trades[], corrections[] }
// - areas    : drawings. Each one is a canvas in INCHES with movable modules.
// - trades   : one sheet per subcontractor, in the order the work happens.
// - questions: what the AI could not decide. `blocker` ones lock the screen
//              until somebody answers (or says "don't know yet").

export const SOW_EDIT_ROLES = new Set(['sales', 'salesperson', 'owner', 'admin']);
export const canEditScope = (user) => SOW_EDIT_ROLES.has(user?.role);

export const LANGS = [
  { id: 'en', label: 'EN', name: 'English' },
  { id: 'pt', label: 'PT', name: 'Portuguese' },
  { id: 'es', label: 'ES', name: 'Spanish' },
];

export const TRADE_LISTS = ['stop', 'forget', 'confirm', 'not', 'done'];

let seq = 0;
export const newId = (p = 'x') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function emptyScope() {
  return { v: 1, job_label: '', estimate_label: '', brief: '', areas: [], questions: [], lost: [], trades: [], corrections: [] };
}

// ─── feet / inches ───────────────────────────────────────────────
export function fmtFtIn(inches) {
  const n = Math.round(Number(inches) || 0);
  const ft = Math.floor(Math.abs(n) / 12);
  const inch = Math.abs(n) % 12;
  const sign = n < 0 ? '-' : '';
  if (!ft) return `${sign}${inch}"`;
  return inch ? `${sign}${ft}'${inch}"` : `${sign}${ft}'`;
}

// "15'4", "15 4", "15ft 4in", "184"" , "5.5'" → inches (null when unreadable)
export function parseFtIn(text) {
  const s = String(text ?? '').trim().toLowerCase().replace(/[”″]/g, '"').replace(/[’′]/g, "'");
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:'|ft|feet)\s*(?:(\d+(?:\.\d+)?)\s*(?:"|in|inch|inches)?)?$/);
  if (m) return Math.round(parseFloat(m[1]) * 12 + (m[2] ? parseFloat(m[2]) : 0));
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:"|in|inch|inches)$/);
  if (m) return Math.round(parseFloat(m[1]));
  m = s.match(/^(\d+)\s+(\d+(?:\.\d+)?)$/);
  if (m) return Math.round(parseInt(m[1], 10) * 12 + parseFloat(m[2]));
  m = s.match(/^(\d+(?:\.\d+)?)$/);
  if (m) return Math.round(parseFloat(m[1]) * 12); // a bare number is feet
  return null;
}

// ─── what still needs a person ───────────────────────────────────
export const isOpenQuestion = (q) => !q?.answer && !q?.skipped;
export const openBlockers = (scope) => (scope?.questions || []).filter((q) => q.blocker && isOpenQuestion(q));
export const openIssues = (area) => (area?.issues || []).filter((i) => i.status === 'open');

export function areaNeedsReview(area) {
  return openIssues(area).length > 0 || !area?.reviewed_at;
}

// Open questions that belong to one sub, and the ones that belong to none
// (about the whole job). Each open question shows up in exactly one of the two.
export const tradeQuestions = (scope, trade) => (scope?.questions || [])
  .filter((q) => isOpenQuestion(q) && (q.trade_ids || []).includes(trade?.id));
export function generalQuestions(scope) {
  const alive = new Set((scope?.trades || []).map((t) => t.id));
  return (scope?.questions || []).filter((q) => isOpenQuestion(q) && !(q.trade_ids || []).some((id) => alive.has(id)));
}

// Drawings live on the subs' sheets. One that no sheet uses is printed
// nowhere, so nobody is asked to check it.
export const usedAreaIds = (scope) => new Set((scope?.trades || []).flatMap((t) => t.area_ids || []));

// Why a trade still shows the red "?" — empty list means it is clear.
export function tradeReviewReasons(scope, trade) {
  const out = [];
  if (!trade) return out;
  const qs = tradeQuestions(scope, trade);
  if (qs.length) out.push(`${qs.length} open question${qs.length > 1 ? 's' : ''}`);
  const areas = (scope?.areas || []).filter((a) => (trade.area_ids || []).includes(a.id));
  const drawIssues = areas.reduce((n, a) => n + openIssues(a).length, 0);
  if (drawIssues) out.push(`${drawIssues} drawing issue${drawIssues > 1 ? 's' : ''}`);
  const unchecked = areas.filter((a) => !a.reviewed_at).length;
  if (unchecked) out.push(`${unchecked} drawing${unchecked > 1 ? 's' : ''} not checked`);
  if (!trade.reviewed_at) out.push('not reviewed');
  return out;
}
export const tradeNeedsReview = (scope, trade) => tradeReviewReasons(scope, trade).length > 0;

export function reviewSummary(scope) {
  const trades = scope?.trades || [];
  const pending = trades.filter((t) => tradeNeedsReview(scope, t));
  const openQs = (scope?.questions || []).filter(isOpenQuestion);
  return { total: trades.length, pending: pending.length, pendingNames: pending.map((t) => t.name), openQuestions: openQs.length };
}

// Questions somebody answered with "don't know yet": they go on the sheet as
// something the sub must ask Omega.
export const deferredFor = (scope, trade) => (scope?.questions || [])
  .filter((q) => q.skipped && !q.answer && (q.trade_ids || []).includes(trade.id)).map((q) => q.text);

// What still stands between this scope and an approval. Empty = ready.
// One line per sub (its questions, its drawings, its review) plus the questions
// about the whole job, so each line says where to go to clear it.
export function approvalBlockers(scope) {
  const out = [];
  const general = generalQuestions(scope).length;
  if (general) out.push(`${general} question${general > 1 ? 's' : ''} about the whole job not answered`);
  for (const t of scope?.trades || []) {
    const reasons = tradeReviewReasons(scope, t);
    if (reasons.length) out.push(`${t.name}: ${reasons.join(', ')}`);
  }
  return out;
}

// One line for the history: what a manual save changed.
export function describeChanges(before, after) {
  const parts = [];
  const bT = new Map((before?.trades || []).map((t) => [t.id, t]));
  const aT = new Map((after?.trades || []).map((t) => [t.id, t]));
  const text = []; const reviewed = []; const subs = [];
  for (const [id, t] of aT) {
    const old = bT.get(id);
    if (!old) { text.push(`${t.name} (added)`); continue; }
    if (tradeHash(old) !== tradeHash(t) || JSON.stringify(old.photos || []) !== JSON.stringify(t.photos || [])) text.push(t.name);
    if (!old.reviewed_at && t.reviewed_at) reviewed.push(t.name);
    if ((old.sub_id || '') !== (t.sub_id || '')) subs.push(`${t.name} → ${t.sub_name || 'no sub'}`);
  }
  for (const [id, t] of bT) if (!aT.has(id)) text.push(`${t.name} (removed)`);
  if (text.length) parts.push(`Text: ${text.join(', ')}`);
  const bA = new Map((before?.areas || []).map((a) => [a.id, a]));
  const draw = []; const checked = []; let resolved = 0;
  for (const a of after?.areas || []) {
    const old = bA.get(a.id);
    if (!old) continue;
    if (old.w !== a.w || old.h !== a.h || JSON.stringify(old.modules) !== JSON.stringify(a.modules)) draw.push(a.name);
    if (!old.reviewed_at && a.reviewed_at) checked.push(a.name);
    resolved += Math.max(0, openIssues(old).length - openIssues(a).length);
  }
  if (draw.length) parts.push(`Drawings: ${draw.join(', ')}`);
  if (resolved) parts.push(`${resolved} drawing issue${resolved > 1 ? 's' : ''} resolved`);
  if (checked.length) parts.push(`Drawings checked: ${checked.join(', ')}`);
  if (reviewed.length) parts.push(`Reviewed: ${reviewed.join(', ')}`);
  if (subs.length) parts.push(`Sub: ${subs.join(', ')}`);
  const defer = (after?.questions || []).filter((q) => q.skipped).length - (before?.questions || []).filter((q) => q.skipped).length;
  if (defer > 0) parts.push(`${defer} question${defer > 1 ? 's' : ''} left for the sub to ask`);
  return parts.join(' · ') || 'Small edits';
}

// ─── translations are tied to the English text they came from ────
export function tradeText(trade) {
  return {
    name: trade.name || '', when: trade.when || '',
    stop: trade.stop || [], forget: trade.forget || [],
    sections: (trade.sections || []).map((s) => ({ title: s.title || '', tasks: s.tasks || [] })),
    confirm: trade.confirm || [], not: trade.not || [], done: trade.done || [],
  };
}
export function hashText(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
export const tradeHash = (trade) => hashText(tradeText(trade));
export const areaLabels = (area) => Object.fromEntries((area?.modules || []).filter((m) => m.label).map((m) => [m.id, m.label]));
export const areaHash = (area) => hashText({ name: area?.name || '', labels: areaLabels(area) });

// The sheet in the language asked for. Falls back to English when the
// translation is missing or older than the English text.
export function tradeInLang(trade, lang) {
  if (lang === 'en' || !lang) return { text: tradeText(trade), lang: 'en', stale: false };
  const tr = trade?.tr?.[lang];
  if (!tr || tr.hash !== tradeHash(trade)) return { text: tradeText(trade), lang: 'en', stale: true };
  return { text: tr, lang, stale: false };
}
export function areaInLang(area, lang) {
  const tr = lang && lang !== 'en' ? area?.tr?.[lang] : null;
  if (!tr || tr.hash !== areaHash(area)) return { name: area?.name || '', labels: {} };
  return { name: tr.name || area.name, labels: tr.labels || {} };
}
export function needsTranslation(scope, trade, lang) {
  if (!trade || lang === 'en') return false;
  if (tradeInLang(trade, lang).stale) return true;
  return (scope?.areas || []).some((a) => (trade.area_ids || []).includes(a.id) && a.tr?.[lang]?.hash !== areaHash(a));
}

// ─── applying what the AI sends back after answers / corrections ─
// patch = { brief?, trades_upsert[], trades_remove[], order[], questions_add[],
//           questions_close[], area_issues[{area_id,text}], summary }
export function applyPatch(scope, patch, who) {
  const next = structuredCloneSafe(scope);
  const at = who?.at || new Date().toISOString();
  if (patch.brief) next.brief = String(patch.brief);

  const remove = new Set(patch.trades_remove || []);
  next.trades = next.trades.filter((t) => !remove.has(t.id));
  for (const up of patch.trades_upsert || []) {
    if (!up?.id) continue;
    const i = next.trades.findIndex((t) => t.id === up.id);
    const clean = normalizeTrade(up, i >= 0 ? next.trades[i] : null);
    // A rewritten sheet has to be looked at again.
    delete clean.reviewed_at; delete clean.reviewed_by;
    if (i >= 0) next.trades[i] = clean; else next.trades.push(clean);
  }
  if (Array.isArray(patch.order) && patch.order.length) {
    const pos = new Map(patch.order.map((id, i) => [id, i]));
    next.trades = [...next.trades].sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 999) - (pos.has(b.id) ? pos.get(b.id) : 999));
  }
  // When subs are merged, a drawing must not fall off every sheet: the sheets
  // rewritten by this change keep the drawings that lost their last sub.
  if (remove.size) {
    const still = usedAreaIds(next);
    const dropped = [...usedAreaIds(scope)].filter((id) => !still.has(id));
    const touched = new Set((patch.trades_upsert || []).map((u) => String(u?.id)));
    if (dropped.length) for (const t of next.trades) if (touched.has(t.id)) t.area_ids = [...new Set([...(t.area_ids || []), ...dropped])];
  }
  const alive = new Set(next.trades.map((t) => t.id));
  const close = new Set(patch.questions_close || []);
  next.questions = next.questions
    .map((q) => (close.has(q.id) && !q.answer ? { ...q, answer: 'Resolved by the correction', by: who?.name || null, at } : q))
    .map((q) => ({ ...q, trade_ids: (q.trade_ids || []).filter((id) => alive.has(id)) }));
  for (const q of patch.questions_add || []) {
    if (!q?.text) continue;
    next.questions.push(normalizeQuestion(q, alive, new Set(next.areas.map((a) => a.id))));
  }
  for (const ai of patch.area_issues || []) {
    const area = next.areas.find((a) => a.id === ai?.area_id);
    if (!area || !ai?.text) continue;
    area.issues = [...(area.issues || []), { id: newId('i'), text: String(ai.text), status: 'open' }];
    delete area.reviewed_at; delete area.reviewed_by;
  }
  return next;
}

const strList = (v, max = 40) => (Array.isArray(v) ? v : []).map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, max);

export function normalizeTrade(raw, prev) {
  return {
    ...(prev || {}),
    id: String(raw.id || prev?.id || newId('t')),
    name: String(raw.name || prev?.name || 'Trade').trim().slice(0, 80),
    when: String(raw.when ?? prev?.when ?? '').trim(),
    stop: strList(raw.stop), forget: strList(raw.forget),
    sections: (Array.isArray(raw.sections) ? raw.sections : [])
      .map((s) => ({ title: String(s?.title || '').trim(), tasks: strList(s?.tasks, 60) }))
      .filter((s) => s.tasks.length),
    confirm: strList(raw.confirm), not: strList(raw.not), done: strList(raw.done),
    area_ids: strList(raw.area_ids ?? prev?.area_ids, 20),
    photos: Array.isArray(raw.photos) ? raw.photos.filter(Boolean).slice(0, 12) : (prev?.photos || []),
    lang: prev?.lang || 'en',
    sub_id: prev?.sub_id || null, sub_name: prev?.sub_name || null,
    tr: prev?.tr || {},
  };
}

export function normalizeQuestion(raw, tradeIds, areaIds) {
  return {
    id: String(raw.id || newId('q')),
    text: String(raw.text || '').trim(),
    why: String(raw.why || '').trim(),
    options: strList(raw.options, 5),
    blocker: !!raw.blocker,
    trade_ids: strList(raw.trade_ids, 30).filter((id) => !tradeIds || tradeIds.has(id)),
    area_ids: strList(raw.area_ids, 20).filter((id) => !areaIds || areaIds.has(id)),
    answer: null, skipped: false,
  };
}

// Module types the drawing knows. w/h are the default size in inches.
export const MODULE_TYPES = {
  wall:      { label: 'Wall',            w: 96, h: 5,  resizable: true },
  partition: { label: 'Partition',       w: 60, h: 2,  resizable: true },
  door:      { label: 'Door',            w: 32, h: 32, resizable: true, square: true },
  opening:   { label: 'Opening',         w: 36, h: 6,  resizable: true },
  window:    { label: 'Window',          w: 36, h: 5,  resizable: true },
  toilet:    { label: 'Toilet',          w: 18, h: 28 },
  urinal:    { label: 'Urinal',          w: 16, h: 13 },
  sink:      { label: 'Sink',            w: 20, h: 17 },
  vanity:    { label: 'Vanity',          w: 60, h: 22, resizable: true },
  tub:       { label: 'Tub',             w: 60, h: 30, resizable: true },
  shower:    { label: 'Shower',          w: 48, h: 36, resizable: true },
  niche:     { label: 'Niche',           w: 14, h: 4,  resizable: true },
  box:       { label: 'Cabinet / item',  w: 36, h: 24, resizable: true },
  light:     { label: 'Recessed light',  w: 8,  h: 8 },
  sconce:    { label: 'Sconce',          w: 16, h: 4 },
  fan:       { label: 'Exhaust fan',     w: 12, h: 12 },
  vent:      { label: 'Air vent',        w: 14, h: 14 },
  switch:    { label: 'Switch',          w: 7,  h: 7 },
  outlet:    { label: 'Outlet',          w: 7,  h: 7 },
  gfci:      { label: 'GFCI outlet',     w: 7,  h: 7 },
  tile:      { label: 'Tile area',       w: 72, h: 48, resizable: true, zone: true },
  floor:     { label: 'Floor area',      w: 96, h: 72, resizable: true, zone: true },
  mirror:    { label: 'Mirror',          w: 48, h: 24, resizable: true },
  dim:       { label: 'Measurement',     w: 48, h: 0,  resizable: true, line: true },
  label:     { label: 'Text',            w: 40, h: 8 },
};
export const MODULE_STATES = ['existing', 'new', 'remove'];

export function normalizeModule(raw) {
  const type = MODULE_TYPES[raw?.type] ? raw.type : 'box';
  const def = MODULE_TYPES[type];
  const num = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
  return {
    id: String(raw?.id || newId('m')),
    type,
    x: num(raw?.x, 0), y: num(raw?.y, 0),
    w: Math.max(type === 'dim' ? 6 : 2, num(raw?.w, def.w)),
    h: type === 'dim' ? 0 : Math.max(1, num(raw?.h, def.h)),
    rot: ((num(raw?.rot, 0) % 360) + 360) % 360,
    label: String(raw?.label || '').slice(0, 80),
    state: MODULE_STATES.includes(raw?.state) ? raw.state : 'existing',
    ...(raw?.tile ? { tile: String(raw.tile).slice(0, 20) } : {}),
    ...(raw?.flip ? { flip: true } : {}),
  };
}

export function normalizeArea(raw) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : d);
  return {
    id: String(raw?.id || newId('a')),
    name: String(raw?.name || 'Area').trim().slice(0, 80),
    kind: raw?.kind === 'elevation' ? 'elevation' : 'plan',
    w: num(raw?.w, 120), h: num(raw?.h, 96),
    note: String(raw?.note || '').trim(),
    modules: (Array.isArray(raw?.modules) ? raw.modules : []).slice(0, 120).map(normalizeModule),
    issues: (Array.isArray(raw?.issues) ? raw.issues : [])
      .map((i) => (typeof i === 'string' ? { text: i } : i))
      .filter((i) => i?.text)
      .map((i) => ({ id: String(i.id || newId('i')), text: String(i.text).trim(), status: i.status === 'fixed' || i.status === 'ok' ? i.status : 'open', by: i.by || null, at: i.at || null })),
    tr: raw?.tr || {},
    ...(raw?.reviewed_at ? { reviewed_at: raw.reviewed_at, reviewed_by: raw.reviewed_by } : {}),
  };
}

// ─── history line: "v1 · edited by Attila Dasilva · Dec 16, 2026 3:10 PM" ─
export const ACTION_LABEL = {
  generated: 'generated', answered: 'answered the open questions', corrected: 'asked for a correction',
  edited: 'edited', approved: 'approved', reopened: 'reopened for changes', translated: 'translated',
  redrawn: 'redrew a drawing',
};
export function fmtWhen(iso, timeZone = 'America/New_York') {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit', year: '2-digit', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  } catch { return String(iso); }
}
export function trailLine(entry) {
  const what = ACTION_LABEL[entry.action] || entry.action;
  return `Version ${entry.version} · ${what} by ${entry.user_name || 'unknown'} · ${fmtWhen(entry.created_at)}`;
}

// ─── real cost of an AI call (USD per 1M tokens) ─────────────────
export const MODEL_PRICES = {
  'claude-fable-5-2':  { in: 8,   out: 40,  read: 0.2,  write: 10 },
  'claude-opus-5-5':   { in: 4,   out: 20,  read: 0.2,  write: 5 },
  'claude-sonnet-5-5': { in: 2,   out: 10,  read: 0.1,  write: 2.5 },
  'claude-haiku-5-5':  { in: 0.1, out: 0.5, read: 0.01, write: 0.125 },
};
export function usageCost(model, usage) {
  const p = MODEL_PRICES[model];
  if (!p || !usage) return 0;
  const M = 1_000_000;
  return ((usage.input_tokens || 0) * p.in + (usage.output_tokens || 0) * p.out
    + (usage.cache_read_input_tokens || 0) * p.read + (usage.cache_creation_input_tokens || 0) * p.write) / M;
}
export function sumUsage(list) {
  const out = { calls: 0, input: 0, output: 0, usd: 0 };
  for (const u of list || []) {
    out.calls += 1;
    out.input += (u.usage?.input_tokens || 0) + (u.usage?.cache_read_input_tokens || 0) + (u.usage?.cache_creation_input_tokens || 0);
    out.output += u.usage?.output_tokens || 0;
    out.usd += usageCost(u.model, u.usage);
  }
  out.usd = Math.round(out.usd * 100) / 100;
  return out;
}

export function structuredCloneSafe(v) {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

// Pulls the JSON object out of an AI answer (it may add a word before/after).
export function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('The AI answer did not contain the expected data.');
  try { return JSON.parse(s.slice(start, end + 1)); } catch (e) {
    throw new Error(`The AI answer could not be read (${e.message}).`);
  }
}
