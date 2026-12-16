// Scope of Work — everything that talks to the AI (through /api/ai-proxy).
//
// One generation is several short requests instead of one huge one, so each
// fits the server's time limit and the progress window can show real steps:
//   1. photos  → what each site photo shows (batches of 9)
//   2. plan    → job brief, areas, who does what in which order, open questions
//   3. sheets  → one request per subcontractor
//   4. draw    → one request per area (movable modules)
// Answers, written corrections and translations are single requests.
//
// Every call records its token usage in ctx.usage so the history can show
// what the action really cost.
import { apiFetch } from '../apiFetch';
import { shrinkPhoto, PHOTO_BATCH } from './source';
import {
  extractJson, normalizeTrade, normalizeArea, normalizeQuestion, tradeText, tradeHash,
  areaHash, areaLabels, MODULE_TYPES, MODEL_PRICES, emptyScope,
} from './model';

// Which model does which step. Change here only.
//   Fable 5.2 = the strongest (thinking parts) · Opus 5.5 = half the price
//   (reading photos, writing sheets) · Haiku 5.5 = translations (cents).
export const SOW_AI = {
  photos:    { model: 'claude-opus-5-5',  effort: 'medium', maxTokens: 9000,  timeoutMs: 200_000 },
  plan:      { model: 'claude-fable-5-2', effort: 'high',   maxTokens: 24000, timeoutMs: 280_000 },
  sheet:     { model: 'claude-opus-5-5',  effort: 'medium', maxTokens: 10000, timeoutMs: 200_000 },
  draw:      { model: 'claude-fable-5-2', effort: 'medium', maxTokens: 14000, timeoutMs: 260_000 },
  patch:     { model: 'claude-fable-5-2', effort: 'medium', maxTokens: 24000, timeoutMs: 280_000 },
  translate: { model: 'claude-haiku-5-5', effort: null,     maxTokens: 12000, timeoutMs: 150_000 },
};
const FALLBACK_MODEL = 'claude-opus-5-5';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const priceKey = (m) => Object.keys(MODEL_PRICES).find((k) => String(m || '').startsWith(k));

export const newCtx = () => ({ usage: [], b64: new Map(), photoNotes: {}, photoFails: [], plan: null, sheets: {}, drawings: {} });

async function post(body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 8000);
  try {
    const res = await apiFetch('/api/ai-proxy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  } catch (e) {
    if (e.name === 'AbortError') return { status: 504, data: { error: 'The AI took too long to answer.' } };
    throw new Error(`Could not reach the server (${e.message}). Check the internet connection and try again.`);
  } finally {
    clearTimeout(timer);
  }
}

// One request, with the retries that make sense for each kind of failure.
// `note(text)` shows a line in the progress window while it waits.
export async function callAI(step, content, { ctx, note, effort: startEffort } = {}) {
  const cfg = SOW_AI[step];
  let model = cfg.model;
  let effort = cfg.effort ? (startEffort || cfg.effort) : null;
  const lower = () => { if (effort === 'high') { effort = 'medium'; return true; } if (effort === 'medium') { effort = 'low'; return true; } return false; };
  let last = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const { status, data } = await post({
      provider: 'claude', model, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs,
      ...(effort ? { effort } : {}),
      messages: [{ role: 'user', content }],
    }, cfg.timeoutMs);

    if (status === 200) {
      ctx?.usage.push({ step, model: priceKey(data.model) || model, usage: data.usage || null });
      if (data.stop_reason === 'refusal') {
        throw new Error("The AI's safety filter declined this request by mistake. Try again; if it repeats, tell Ramon which job it was.");
      }
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (data.stop_reason === 'max_tokens') {
        // Thinking counts in the same budget as the answer: think less and ask again.
        if (attempt < 3 && lower()) { note?.('The answer did not fit. Asking again with less thinking…'); continue; }
        throw new Error('The AI answer was too long and got cut off before the end. This job may be too big for one scope: try generating from fewer estimates.');
      }
      if (!text.trim()) throw new Error('The AI sent back an empty answer.');
      return text;
    }

    last = data?.error || `error ${status}`;
    if (status === 401) {
      throw new Error('The server refused the request (401): this device is running an old copy of the app. Reload the page and try again.');
    }
    if (status === 413) throw new Error('The request was too big for the server (too many or too large photos in one batch).');
    if (status === 429 || status === 529 || status === 503) {
      const wait = [20, 45, 90][attempt - 1];
      if (!wait) break;
      note?.(`The AI service is busy (${last}). Waiting ${wait}s, then trying again…`);
      await sleep(wait * 1000);
      continue;
    }
    if (status === 504) {
      if (attempt >= 3) break;
      lower();
      note?.('The AI took too long. Trying again with less thinking time…');
      continue;
    }
    if (status === 400 || status === 403 || status === 404) {
      if (model !== FALLBACK_MODEL && cfg.model !== FALLBACK_MODEL && step !== 'translate') {
        note?.(`${model} is not available for this request (${last}). Using ${FALLBACK_MODEL} instead…`);
        model = FALLBACK_MODEL;
        continue;
      }
      throw new Error(`The AI rejected the request: ${last}`);
    }
    if (attempt >= 3) break;
    await sleep(4000);
  }
  throw new Error(`${last} (after several tries)`);
}

async function askJson(step, content, opts) {
  try {
    return extractJson(await callAI(step, content, opts));
  } catch (e) {
    if (!/could not be read|did not contain/.test(e.message)) throw e;
    opts?.note?.('The AI answer came back malformed. Asking again…');
    return extractJson(await callAI(step, content, opts));
  }
}

// Runs fn over items, `size` at a time. The first failure stops the rest.
async function pool(items, size, fn) {
  let i = 0; let failed = null;
  const worker = async () => {
    while (i < items.length && !failed) {
      const idx = i++;
      try { await fn(items[idx], idx); } catch (e) { failed = failed || e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  if (failed) throw failed;
}

// ─── what the AI is told every time ──────────────────────────────
const HOUSE = `You are helping Omega Development LLC, a remodeling contractor in Fairfield County, Connecticut, prepare a SCOPE OF WORK for one job.

Why this document exists: information gets lost between the salesperson's walkthrough and the crews on site. A subcontractor reads the top of an estimate and misses what is written at the end, or something the client said at the visit never reaches the person doing the work. The scope of work fixes that: one sheet per subcontractor, in the order the work happens, holding only what that sub needs, written so that someone who never saw the estimate can do the job right the first time.

Who reads it: subcontractors on site, usually on a phone, many of whom read English as a second language. Use short plain sentences, exact quantities, sizes and locations, one action per task.

House rules:
- Never include prices, costs or allowances of any kind.
- Omega buys all rough material, and everything except finishes. Finish material (tile, fixtures, vanity, decorative lights, paint colors and the like) is selected and bought by the client; the sub checks it is on site before starting and calls Omega if something is missing.
- Bathrooms: cement board in the shower, waterproofed with RedGard. Hardie board behind tile in the rest of the bathroom.
- Say only what the sources support. Where the sources disagree, are silent, or a measurement is missing, do not guess: raise it as a question.
- These are work instructions, not a contract: no signature lines and no legal text.
- Write in English.`;

const src = (text) => ({ type: 'text', text: `${HOUSE}\n\n=== WRITTEN SOURCES FOR THIS JOB ===\n${text}\n=== END OF WRITTEN SOURCES ===`, cache_control: { type: 'ephemeral' } });
const img = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
const txt = (text) => ({ type: 'text', text });

function notesText(ctx, only) {
  const keys = Object.keys(ctx.photoNotes).map(Number).sort((a, b) => a - b).filter((n) => !only || only.includes(n));
  if (!keys.length) return '(no photos were read)';
  return keys.map((n) => {
    const p = ctx.photoNotes[n];
    return `Photo ${n} [${p.area || 'area unknown'}]: ${p.shows || ''}${p.flags?.length ? ` FLAGS: ${p.flags.join(' | ')}` : ''}`;
  }).join('\n');
}

async function photoData(ctx, photo) {
  if (ctx.b64.has(photo.n)) return ctx.b64.get(photo.n);
  const data = await shrinkPhoto(photo.url);
  ctx.b64.set(photo.n, data);
  return data;
}

// ─── 1. photos ───────────────────────────────────────────────────
async function readPhotoBatch(source, batch, ctx, note) {
  const content = [src(source.text), txt(`Below are ${batch.length} site photos from the sales visit, each one introduced by its number.`)];
  let sent = 0;
  for (const p of batch) {
    try {
      const data = await photoData(ctx, p);
      content.push(txt(`Photo ${p.n}:`), img(data));
      sent++;
    } catch (e) {
      if (!ctx.photoFails.some((f) => f.n === p.n)) ctx.photoFails.push({ n: p.n, label: p.label, why: e.message });
    }
  }
  if (!sent) return;
  content.push(txt(`For each photo, say what it shows that matters to the people who will do the work: which room or area it is, what is there now (fixtures, finishes, layout, counts, where things sit relative to walls and doors), conditions that change the work (water stains, old layers, damage, things in the way, things that must stay and be protected), and anything that contradicts the written sources. Be specific and concrete; this text replaces the photo for the next steps.

Answer with JSON only:
{"photos":[{"n":1,"area":"room or area name","shows":"...","flags":["only real risks or contradictions, else empty"]}]}`));
  const out = await askJson('photos', content, { ctx, note });
  for (const p of out.photos || []) {
    const n = Number(p?.n);
    if (!batch.some((b) => b.n === n)) continue;
    ctx.photoNotes[n] = { area: String(p.area || ''), shows: String(p.shows || ''), flags: (p.flags || []).map(String).filter(Boolean) };
  }
}

// ─── 2. plan ─────────────────────────────────────────────────────
const PLAN_ASK = `Plan the scope of work for this job.

Return JSON only, in this shape:
{
 "brief": "150-350 words in plain text: what the job is, each area with its size, what stays, the client's selections and the decisions already made. Another writer must be able to rely on it without the sources.",
 "areas": [{"id":"short_id","name":"Bathroom #1","kind":"plan","w_in":184,"h_in":159,"note":"ceiling height and anything about the room worth knowing","photos":[3,4]}],
 "trades": [{"id":"short_id","name":"Demolition","when":"one sentence: after what, before what, how many visits","area_ids":["..."],"items":["every scope line this sub owns, with its quantities and location"],"photos":[1,5]}],
 "questions": [{"id":"q1","text":"the question, answerable in one line","why":"what goes wrong if nobody answers","options":["2-4 likely answers, or empty"],"blocker":true,"trade_ids":["..."],"area_ids":["..."]}],
 "lost": [{"text":"something in the notes, questionnaire, photos or an earlier estimate that is missing from the base estimate","source":"where you saw it"}]
}

How to think about it:
- The approved estimate is what was sold. If none is approved, the newest one is the base and the others are context. When estimates disagree, ask.
- trades: one sheet per subcontractor Omega would actually hire (demolition, framing, plumbing, electrical, HVAC, insulation, drywall, tile, painting, finish carpentry, flooring and so on, only the ones this job needs). A sub who comes twice, like the plumber for rough-in and trim, still gets one sheet. Order them by each sub's first day on site.
- items: every line of the base estimate must land with exactly one trade, and nothing may be dropped, including what is written at the very end of a section. Split a line when two subs each own part of it. Work that the job clearly needs but no line covers (for example who hangs the board behind new tile) goes to the sub who normally does it AND into "lost".
- areas: one "plan" (seen from above; w_in = width left to right, h_in = depth top to bottom, in inches) for each room being worked on. For a bathroom, also add one "elevation" (a wall seen from the front; w_in = wall length, h_in = ceiling height) for each wall where tile height, a vanity, a mirror, a niche or a shower matters. If a size is not in the sources, give your best estimate from the photos and ask a question about it.
- questions: "blocker": true when the answer would change who does what, a quantity, a layout or a drawing. false for a detail the sub can confirm with Omega on site. Think about what a careful project manager would catch: safety (old flooring or glue that could hold asbestos, lead paint, exits, alarms), code (permits, accessibility in commercial bathrooms), conflicts between the estimate and what the photos show, missing models, colors and sizes, and who is responsible for what nobody was assigned.
- area_ids: every area must be listed by each sub who works in it. The drawings are printed on the subs' sheets, so an area that no sub lists is seen by nobody.
- photos: the photo numbers that help that area or that sub.`;

// ─── 3. sheets ───────────────────────────────────────────────────
function sheetAsk(plan, trade, ctx) {
  const order = plan.trades.map((t, i) => `${i + 1}. ${t.name}${t.id === trade.id ? '  <= THIS SHEET' : ''}`).join('\n');
  const qs = (plan.questions || []).filter((q) => (q.trade_ids || []).includes(trade.id));
  return `JOB BRIEF
${plan.brief}

AREAS
${plan.areas.map((a) => `- ${a.name} (${a.kind}): ${a.w_in}" x ${a.h_in}"${a.note ? `. ${a.note}` : ''}`).join('\n')}

ORDER OF THE SUBS ON THIS JOB
${order}

WHAT THE PHOTOS SHOW
${notesText(ctx)}

OPEN QUESTIONS THAT TOUCH THIS SUB
${qs.length ? qs.map((q) => `- ${q.text}`).join('\n') : '(none)'}

Write the sheet for: ${trade.name}
This sub owns these lines:
${(trade.items || []).map((i) => `- ${i}`).join('\n')}

Return JSON only:
{"when":"...","stop":["..."],"forget":["..."],"sections":[{"title":"area or visit, with the room size when known","tasks":["..."]}],"confirm":["..."],"not":["..."],"done":["..."],"photos":[1,5]}

- when: after what and before what this sub works, and how many visits.
- stop: only things that can hurt someone, damage the building or force expensive rework if missed. Usually 0 to 3. Start with the action in capitals when it is a prohibition.
- forget: what is easy to miss: something written at the end of the estimate, said only in the notes, or that sits in another sub's section but is this sub's job.
- sections: group by area (or by visit for a sub who comes twice). Tasks in the order to do them, each with its quantity, size and exact location. Cover every line this sub owns; do not add work that is not in the sources.
- confirm: what this sub must ask Omega before starting (the open questions above, plus sizes, models or colors that are missing).
- not: nearby work that belongs to another sub, so nobody does it twice and nobody assumes someone else will.
- done: how Omega will judge this sub finished.
- photos: up to 6 photo numbers that help this sub most.`;
}

// ─── 4. drawings ─────────────────────────────────────────────────
const MODULE_GUIDE = `Module types (sizes in inches):
- wall: a wall or half wall inside the room. partition: toilet partition panel (thin).
- door: w = h = the door width; the box is the area the door swings through. At rot 0 the doorway is on the TOP edge of the box, the hinge at its top-left corner, and the door opens downward. Use rot 90/180/270 to turn it and "flip": true to put the hinge on the other side.
- opening: a doorway with no door. window.
- toilet, urinal, sink, vanity, tub, shower: at rot 0 the back (tank, wall side) is at the TOP of the box. vanity: w = length along the wall, h = depth.
- niche, mirror, box (any cabinet, column, appliance or item, with a label).
- light (recessed light), sconce, fan (exhaust fan), vent (air register), switch, outlet, gfci.
- tile: an area that gets tile. floor: an area that gets new flooring. On an elevation, a tile module may carry "tile": "24x12" (installed tile width x height) and the pattern is drawn.
- dim: a measurement line. Starts at x,y and runs w inches to the right; with rot 90 it runs w inches down. Its label is written automatically from w.
- label: a short text, in capitals.
Each module: {"type":"...","x":0,"y":0,"w":0,"h":0,"rot":0,"label":"","state":"existing|new|remove"}
x,y is the top-left corner of the module before rotation. rot turns it clockwise around its own center.`;

function drawAsk(plan, area, ctx) {
  const items = plan.trades.flatMap((t) => (t.area_ids || []).includes(area.id) ? (t.items || []).map((i) => `- [${t.name}] ${i}`) : []);
  const elev = area.kind === 'elevation';
  return `JOB BRIEF
${plan.brief}

WHAT THE PHOTOS SHOW
${notesText(ctx, area.photos?.length ? area.photos : null)}

WORK IN THIS AREA
${items.join('\n') || '(see brief)'}

Draw: ${area.name} — ${elev ? 'ELEVATION (one wall seen from the front)' : 'FLOOR PLAN (seen from above)'}
Canvas: ${area.w_in} inches wide x ${area.h_in} inches ${elev ? 'high (y = 0 is the ceiling, y grows toward the floor)' : 'deep (x grows to the right, y grows downward)'}. The origin is the top-left inside corner.${area.note ? `\nNotes: ${area.note}` : ''}

The drawing shows the room AS IT WILL BE when the work is done, so each sub sees where things go. It is built from modules that the salesperson can drag afterwards, so place each one as truthfully as the photos and measurements allow: the right wall, the right order along that wall, the right size.

${MODULE_GUIDE}

- The four outer walls and the overall width and depth are drawn automatically. Do not add them.
- state "new" for anything being built or installed, "existing" for what stays, "remove" only when the removal itself is the instruction worth showing (a wall coming down).
- Add a dim for every inside measurement the sources give (closet width, vanity length, stall width, tile height and so on).
- Use the counts in the sources for lights, switches, outlets and fixtures. Spread recessed lights evenly unless the sources say otherwise.
- Keep labels short. Everything must sit inside the canvas.
- issues: one line for each thing in this drawing that you placed by guess or that the salesperson must check (for example "Toilet positions are a guess from photo 12: confirm"). Empty when nothing is uncertain.

Return JSON only: {"modules":[...],"issues":["..."]}`;
}

async function drawArea(plan, area, source, ctx, note) {
  const content = [];
  const pics = (area.photos || []).map((n) => source.photos.find((p) => p.n === n)).filter(Boolean).slice(0, 8);
  for (const p of pics) {
    try { content.push(txt(`Photo ${p.n}:`), img(await photoData(ctx, p))); } catch { /* the notes still describe it */ }
  }
  content.push(txt(`${HOUSE}\n\n${drawAsk(plan, area, ctx)}`));
  return askJson('draw', content, { ctx, note });
}

// ─── the whole generation ────────────────────────────────────────
// report(stepId, { status: 'run'|'done', done, total, note })
export async function runGeneration(source, ctx, report) {
  const note = (id) => (text) => report(id, { note: text });

  // 1. photos
  const batches = [];
  for (let i = 0; i < source.photos.length; i += PHOTO_BATCH) batches.push(source.photos.slice(i, i + PHOTO_BATCH));
  const todo = batches.filter((b) => b.some((p) => !ctx.photoNotes[p.n] && !ctx.photoFails.some((f) => f.n === p.n)));
  let seen = source.photos.length - todo.reduce((n, b) => n + b.length, 0);
  report('photos', { status: 'run', done: seen, total: source.photos.length });
  await pool(todo, 2, async (batch) => {
    await readPhotoBatch(source, batch, ctx, note('photos'));
    seen += batch.length;
    report('photos', { status: 'run', done: seen, total: source.photos.length });
  });
  report('photos', { status: 'done', done: source.photos.length, total: source.photos.length });

  // 2. plan
  if (!ctx.plan) {
    report('plan', { status: 'run' });
    // A very big job at full thinking depth does not fit in one server request
    // (5 minutes), so those start one level lower instead of failing first.
    const effort = source.text.length > 90_000 ? 'medium' : 'high';
    const raw = await askJson('plan', [src(source.text), txt(`WHAT THE SITE PHOTOS SHOW\n${notesText(ctx)}\n\n${PLAN_ASK}`)], { ctx, note: note('plan'), effort });
    if (!Array.isArray(raw.trades) || !raw.trades.length) throw new Error('The AI could not split this job into subcontractors. Check that the estimate has scope lines, then try again.');
    ctx.plan = {
      brief: String(raw.brief || ''),
      areas: (raw.areas || []).filter((a) => a?.id).map((a) => ({ ...a, id: String(a.id), name: String(a.name || a.id), kind: a.kind === 'elevation' ? 'elevation' : 'plan', w_in: Number(a.w_in) || 120, h_in: Number(a.h_in) || 96, photos: (a.photos || []).map(Number) })),
      trades: raw.trades.filter((t) => t?.id && t?.name).map((t) => ({ ...t, id: String(t.id), items: (t.items || []).map(String), photos: (t.photos || []).map(Number) })),
      questions: raw.questions || [],
      lost: (raw.lost || []).filter((l) => l?.text).map((l) => ({ text: String(l.text), source: String(l.source || '') })),
    };
    // Drawings are reviewed and printed on the subs' sheets. One that the plan
    // gave to nobody would never be seen, so it goes on every sheet instead.
    const used = new Set(ctx.plan.trades.flatMap((t) => t.area_ids || []));
    const loose = ctx.plan.areas.filter((a) => !used.has(a.id)).map((a) => a.id);
    if (loose.length) ctx.plan.trades = ctx.plan.trades.map((t) => ({ ...t, area_ids: [...(t.area_ids || []), ...loose] }));
  }
  report('plan', { status: 'done' });
  const plan = ctx.plan;

  // 3 + 4. sheets and drawings, a few at a time
  const jobs = [
    ...plan.trades.filter((t) => !ctx.sheets[t.id]).map((t) => ({ kind: 'sheets', t })),
    ...plan.areas.filter((a) => !ctx.drawings[a.id]).map((a) => ({ kind: 'draw', a })),
  ];
  const count = { sheets: plan.trades.length - jobs.filter((j) => j.kind === 'sheets').length, draw: plan.areas.length - jobs.filter((j) => j.kind === 'draw').length };
  report('sheets', { status: 'run', done: count.sheets, total: plan.trades.length });
  report('draw', { status: plan.areas.length ? 'run' : 'done', done: count.draw, total: plan.areas.length });
  await pool(jobs, 4, async (job) => {
    if (job.kind === 'sheets') {
      ctx.sheets[job.t.id] = await askJson('sheet', [src(source.text), txt(sheetAsk(plan, job.t, ctx))], { ctx, note: note('sheets') });
      count.sheets++;
      report('sheets', { status: count.sheets === plan.trades.length ? 'done' : 'run', done: count.sheets, total: plan.trades.length, note: '' });
    } else {
      ctx.drawings[job.a.id] = await drawArea(plan, job.a, source, ctx, note('draw'));
      count.draw++;
      report('draw', { status: count.draw === plan.areas.length ? 'done' : 'run', done: count.draw, total: plan.areas.length, note: '' });
    }
  });
  report('sheets', { status: 'done', done: plan.trades.length, total: plan.trades.length });
  report('draw', { status: 'done', done: plan.areas.length, total: plan.areas.length });

  return assemble(source, ctx);
}

function assemble(source, ctx) {
  const plan = ctx.plan;
  const urlOf = (n) => source.photos.find((p) => p.n === Number(n))?.url;
  const scope = emptyScope();
  scope.job_label = source.jobLabel;
  scope.estimate_label = source.estimateLabel;
  scope.brief = plan.brief;
  scope.lost = plan.lost;
  scope.areas = plan.areas.map((a) => normalizeArea({
    id: a.id, name: a.name, kind: a.kind, w: a.w_in, h: a.h_in, note: a.note,
    modules: ctx.drawings[a.id]?.modules || [], issues: ctx.drawings[a.id]?.issues || [],
  }));
  const areaIds = new Set(scope.areas.map((a) => a.id));
  scope.trades = plan.trades.map((t) => {
    const sheet = ctx.sheets[t.id] || {};
    const photos = [...new Set([...(sheet.photos || []), ...(t.photos || [])])].map(urlOf).filter(Boolean).slice(0, 6);
    return normalizeTrade({ ...sheet, id: t.id, name: t.name, when: sheet.when || t.when, area_ids: (t.area_ids || []).filter((id) => areaIds.has(id)), photos }, null);
  });
  const tradeIds = new Set(scope.trades.map((t) => t.id));
  scope.questions = (plan.questions || []).filter((q) => q?.text).map((q) => normalizeQuestion(q, tradeIds, areaIds));
  scope.photo_notes = ctx.photoNotes;
  return scope;
}

// ─── answers and written corrections ─────────────────────────────
function scopeForAI(scope) {
  return JSON.stringify({
    areas: scope.areas.map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: `${a.w}" x ${a.h}"`, note: a.note })),
    trades: scope.trades.map((t) => ({ id: t.id, area_ids: t.area_ids, ...tradeText(t) })),
    open_questions: scope.questions.filter((q) => !q.answer).map((q) => ({ id: q.id, text: q.text, trade_ids: q.trade_ids })),
  });
}

const PATCH_SHAPE = `Return JSON only:
{
 "summary": "one or two sentences, in plain words, saying what you changed",
 "brief": "the updated job brief, only if a fact in it changed",
 "trades_upsert": [{"id":"existing id, or a new short id","name":"...","when":"...","stop":[],"forget":[],"sections":[{"title":"...","tasks":[]}],"confirm":[],"not":[],"done":[],"area_ids":[]}],
 "trades_remove": ["ids that no longer exist, for example after two subs were merged"],
 "order": ["every trade id, in the new order of work"],
 "questions_close": ["ids of open questions that this change settles"],
 "questions_add": [{"text":"...","why":"...","options":[],"blocker":false,"trade_ids":[],"area_ids":[]}],
 "area_issues": [{"area_id":"...","text":"what the salesperson must now fix or check in that drawing"}]
}
Rules:
- Send a trade in trades_upsert only when its sheet really changes, and then send the WHOLE sheet, not a fragment.
- When a change moves work from one sub to another, update both sheets, including their "not" lists.
- Never lose a task: when subs are merged, the merged sheet keeps every task, grouped clearly.
- When the change affects where something sits or its size, add an area_issues line for that drawing instead of guessing a new layout.
- Leave everything else exactly as it is.`;

export async function applyAnswers(scope, answered, ctx, note) {
  const list = answered.map((q) => `- (${q.id}) ${q.text}\n  ANSWER: ${q.answer}`).join('\n');
  const text = `${HOUSE}

JOB BRIEF
${scope.brief}

CURRENT SCOPE OF WORK (JSON)
${scopeForAI(scope)}

The salesperson has now answered these open questions:
${list}

Update the scope so it says what is now known: turn each answer into firm instructions in the sheets it affects, and remove the matching "confirm" lines. Put the ids of the answered questions in questions_close.

${PATCH_SHAPE}`;
  return askJson('patch', [txt(text)], { ctx, note });
}

export async function applyCorrection(scope, correction, ctx, note) {
  const text = `${HOUSE}

JOB BRIEF
${scope.brief}

CURRENT SCOPE OF WORK (JSON)
${scopeForAI(scope)}

The salesperson reviewed it and asks for this correction (it may be written in Portuguese, Spanish or English):
"""
${correction}
"""

Apply exactly what was asked, and whatever follows from it, across the sheets. If the request is unclear or contradicts the estimate, change nothing in the sheets and add a question (blocker: true) asking what is needed.

${PATCH_SHAPE}`;
  return askJson('patch', [txt(text)], { ctx, note });
}

export async function redrawArea(scope, area, hint, ctx, note) {
  const plan = {
    brief: scope.brief,
    trades: scope.trades.map((t) => ({ name: t.name, area_ids: t.area_ids, items: t.sections.flatMap((s) => s.tasks) })),
  };
  const fake = { photoNotes: scope.photo_notes || {} };
  const ask = drawAsk(plan, { id: area.id, name: area.name, kind: area.kind, w_in: area.w, h_in: area.h, note: [area.note, hint ? `The salesperson says: ${hint}` : ''].filter(Boolean).join(' ') }, fake);
  return askJson('draw', [txt(`${HOUSE}\n\n${ask}`)], { ctx, note });
}

// ─── translation (Haiku: fractions of a cent) ────────────────────
const LANG_BRIEF = {
  pt: 'Brazilian Portuguese as construction crews in the United States speak it. Keep the trade words they use in English as they are (drywall, Sheetrock, rough-in, framing, trim, vanity, recessed light, GFCI, stall, closet, drop ceiling).',
  es: 'Latin American Spanish as construction crews in the United States speak it. Keep the trade words they use in English as they are (drywall, Sheetrock, rough-in, framing, trim, GFCI, closet).',
};

export async function translateTrade(scope, trade, lang, ctx, note) {
  const areas = scope.areas.filter((a) => (trade.area_ids || []).includes(a.id) && a.tr?.[lang]?.hash !== areaHash(a));
  const payload = { sheet: tradeText(trade), drawings: Object.fromEntries(areas.map((a) => [a.id, { name: a.name, labels: areaLabels(a) }])) };
  const text = `Translate this subcontractor work sheet from English into ${LANG_BRIEF[lang]}

Keep every number, measurement, product name and brand exactly as written. Keep capitals where the English uses them for emphasis. Keep the same JSON keys and the same number of items in every list, in the same order. Return JSON only, in the same shape.

${JSON.stringify(payload)}`;
  const out = await askJson('translate', [txt(text)], { ctx, note });
  const base = tradeText(trade);
  const s = out.sheet || {};
  const sameLen = (a, b) => (Array.isArray(a) && a.length === b.length ? a.map(String) : null);
  const tr = {
    hash: tradeHash(trade),
    name: String(s.name || base.name), when: String(s.when || base.when),
    stop: sameLen(s.stop, base.stop) || base.stop, forget: sameLen(s.forget, base.forget) || base.forget,
    confirm: sameLen(s.confirm, base.confirm) || base.confirm, not: sameLen(s.not, base.not) || base.not, done: sameLen(s.done, base.done) || base.done,
    sections: base.sections.map((sec, i) => ({
      title: String(s.sections?.[i]?.title || sec.title),
      tasks: sameLen(s.sections?.[i]?.tasks, sec.tasks) || sec.tasks,
    })),
  };
  const areaTr = {};
  for (const a of areas) {
    const d = out.drawings?.[a.id] || {};
    areaTr[a.id] = { hash: areaHash(a), name: String(d.name || a.name), labels: { ...areaLabels(a), ...(d.labels || {}) } };
  }
  return { tr, areaTr };
}

export { MODULE_TYPES };
