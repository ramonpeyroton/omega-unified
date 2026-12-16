import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, FileText, ImageIcon, Loader2, MessageSquare, PencilRuler, Send, Sparkles, Wand2, X } from 'lucide-react';
import Drawing from './Drawing';
import Sheet from './Sheet';
import { NeedsYou, AllGood, QuestionCard, HelpHint } from './Dialogs';
import { loadEstimateChoices } from '../../lib/sow/source';
import { loadJobPhotos } from '../../lib/estimatePhotos';
import {
  LANGS, openIssues, areaNeedsReview, tradeNeedsReview, tradeReviewReasons, isOpenQuestion, generalQuestions, fmtWhen,
} from '../../lib/sow/model';

const card = 'bg-white rounded-2xl border border-gray-200 p-4 sm:p-5';

// ─── first visit: nothing generated yet ──────────────────────────
export function GenerateScreen({ job, canEdit, onGenerate }) {
  const [choices, setChoices] = useState(null);
  const [photos, setPhotos] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!canEdit) return undefined;
    let alive = true;
    Promise.all([loadEstimateChoices(job.id), loadJobPhotos(job.id)])
      .then(([c, p]) => { if (alive) { setChoices(c); setPhotos(p.length); } })
      .catch((e) => alive && setError(e.message || String(e)));
    return () => { alive = false; };
  }, [job.id, canEdit]);

  // People who only read the scope (field, front desk, office) see no estimate list.
  if (!canEdit) {
    return (
      <div className={`${card} max-w-3xl mx-auto flex items-start gap-3`}>
        <span className="w-11 h-11 rounded-xl bg-omega-pale flex items-center justify-center shrink-0"><PencilRuler className="w-6 h-6 text-omega-orange" /></span>
        <div>
          <h2 className="text-xl font-black text-omega-charcoal">Scope of Work</h2>
          <p className="text-sm text-omega-slate mt-1">This job has no scope of work yet. Attila or Inácio generate it from the estimate; when it is ready you can read and print each sub's sheet here.</p>
        </div>
      </div>
    );
  }
  if (error) return <div className={`${card} border-red-200 bg-red-50 text-sm text-red-800`}><b>Could not read this job's data.</b><br />{error}</div>;
  if (!choices) return <div className={`${card} flex justify-center py-12`}><Loader2 className="w-6 h-6 animate-spin text-omega-stone" /></div>;

  const picked = choices.filter((c) => c.checked);
  const toggle = (id) => setChoices((list) => list.map((c) => (c.id === id ? { ...c, checked: !c.checked } : c)));
  const answers = Object.keys(job.answers || {}).filter((k) => !k.startsWith('_')).length;

  return (
    <div className={`${card} max-w-3xl mx-auto`}>
      <div className="flex items-start gap-3">
        <span className="w-11 h-11 rounded-xl bg-omega-pale flex items-center justify-center shrink-0"><PencilRuler className="w-6 h-6 text-omega-orange" /></span>
        <div>
          <h2 className="text-xl font-black text-omega-charcoal">Scope of Work</h2>
          <p className="text-sm text-omega-slate mt-1">One sheet for each subcontractor, in the order the work happens, with drawings. Built from everything this job has: estimates, visit notes, questionnaire, messages and photos. No prices.</p>
        </div>
      </div>

      {!choices.length ? (
        <p className="mt-5 text-sm font-semibold text-omega-warning bg-amber-50 border border-amber-200 rounded-xl p-3">This job has no estimate yet. Write the estimate first, then come back here.</p>
      ) : (
        <>
          <h3 className="mt-6 text-xs font-bold uppercase tracking-wide text-omega-stone">Estimates to build from</h3>
          <ul className="mt-2 space-y-1.5">
            {choices.map((c) => (
              <li key={c.id}>
                <label className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 cursor-pointer ${c.checked ? 'border-omega-orange bg-omega-pale/60' : 'border-gray-200'}`}>
                  <input type="checkbox" checked={c.checked} onChange={() => toggle(c.id)} className="w-5 h-5" />
                  <span className="font-bold text-omega-charcoal">Estimate {c.label}</span>
                  <span className="text-xs font-semibold uppercase text-omega-stone">{c.status}</span>
                  <span className="ml-auto text-xs text-omega-stone">{c.lines} lines · {c.date}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-4 grid grid-cols-3 gap-2 text-center">
            {[[ImageIcon, photos, 'photos'], [FileText, answers, 'questionnaire answers'], [MessageSquare, picked.length, picked.length === 1 ? 'estimate' : 'estimates']].map(([Icon, n, label]) => (
              <div key={label} className="rounded-xl bg-omega-cloud border border-gray-100 py-3">
                <Icon className="w-4 h-4 mx-auto text-omega-stone" />
                <div className="text-xl font-black text-omega-charcoal mt-1">{n}</div>
                <div className="text-[11px] text-omega-stone">{label}</div>
              </div>
            ))}
          </div>
          <button type="button" disabled={!picked.length} onClick={() => onGenerate(picked.map((c) => c.id))}
            className="mt-5 w-full h-12 rounded-xl bg-omega-orange text-white font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50">
            <Sparkles className="w-5 h-5" /> Generate scope of work
          </button>
          <div className="mt-3"><HelpHint>Takes about 5 to 10 minutes on a big job. The screen stays locked while it works. You review and approve it before any sub sees it.</HelpHint></div>
        </>
      )}
    </div>
  );
}

// ─── left list: the subs, in the order of work ───────────────────
// Only the subs. The red "?" on a sub covers everything that is still open
// for it: its questions, its drawings and its own review.
export function Nav({ scope, active, onGo, langs, onLang, busyLang }) {
  const [open, setOpen] = useState(false);
  const item = (id, on) => `w-full flex items-center gap-2 text-left rounded-lg px-2.5 py-2 min-h-[44px] text-sm ${on ? 'bg-omega-charcoal text-white font-bold' : 'text-omega-charcoal hover:bg-gray-100'}`;
  const go = (id) => { onGo(id); setOpen(false); };
  const pending = scope.trades.filter((t) => tradeNeedsReview(scope, t)).length;
  const curIdx = scope.trades.findIndex((t) => `t:${t.id}` === active);
  return (
    <nav className="bg-white rounded-2xl border border-gray-200 p-2 lg:sticky lg:top-2 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto print:hidden">
      <button type="button" onClick={() => setOpen((v) => !v)} className="lg:hidden w-full flex items-center justify-between px-2.5 py-2 min-h-[44px] font-bold text-omega-charcoal">
        <span className="truncate">{curIdx >= 0 ? `${curIdx + 1}. ${scope.trades[curIdx].name}` : 'Subs'}</span>
        <span className="flex items-center gap-2 shrink-0">
          {pending > 0 && <span className="inline-flex items-center gap-1.5 text-xs font-bold text-red-700"><NeedsYou />{pending} to review</span>}
          <ChevronDown className={`w-5 h-5 transition-transform ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>
      <div className={`${open ? 'block' : 'hidden'} lg:block`}>
        <div className="px-2.5 pt-2 pb-1 text-[11px] font-bold uppercase tracking-wide text-omega-stone">Subs · order of work</div>
        {scope.trades.map((t, i) => {
          const on = active === `t:${t.id}`;
          const reasons = tradeReviewReasons(scope, t);
          return (
            <div key={t.id} className={`rounded-lg ${on ? 'bg-omega-charcoal' : ''}`}>
              <button type="button" onClick={() => go(`t:${t.id}`)} className={`${item(t.id, on)} !bg-transparent`}>
                <b className={`w-5 text-center ${on ? 'text-omega-orange' : 'text-omega-stone'}`}>{i + 1}</b>
                <span className="flex-1 min-w-0">
                  <span className="block leading-tight">{t.name}</span>
                  {t.sub_name && <span className={`block text-[11px] truncate ${on ? 'text-white/70' : 'text-omega-stone'}`}>{t.sub_name}</span>}
                </span>
                {reasons.length ? <NeedsYou title={reasons.join(' · ')} /> : <AllGood />}
              </button>
              <div className="flex gap-1 px-2.5 pb-2 pl-9">
                {LANGS.map((l) => {
                  const cur = (langs[t.id] || 'en') === l.id;
                  return (
                    <button key={l.id} type="button" title={l.name} disabled={!!busyLang} onClick={() => onLang(t.id, l.id)}
                      className={`h-7 px-2 rounded-md text-[11px] font-bold border ${cur ? 'bg-omega-orange border-omega-orange text-white' : on ? 'border-white/30 text-white/80' : 'border-gray-300 text-omega-stone'}`}>{l.label}</button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </nav>
  );
}

// ─── the box at the top: first corrections, in the person's own words ─
export function CorrectionsBox({ onApply, last }) {
  const [text, setText] = useState('');
  const ready = text.trim().length >= 4;
  return (
    <div className="bg-white rounded-2xl border border-omega-orange/40 p-3 sm:p-4 print:hidden">
      <div className="flex items-start gap-3">
        <span className="hidden sm:flex w-10 h-10 rounded-xl bg-omega-pale items-center justify-center shrink-0"><Wand2 className="w-5 h-5 text-omega-orange" /></span>
        <div className="flex-1 min-w-0">
          <label htmlFor="sow-correction" className="block text-sm font-bold text-omega-charcoal">Corrections <span className="font-normal text-omega-slate">· write what has to change, in any language. The AI rewrites the sheets it affects and regroups the subs.</span></label>
          <div className="mt-2 flex flex-col sm:flex-row gap-2">
            <textarea id="sow-correction" rows={text.length > 90 || text.includes('\n') ? 3 : 1} value={text} onChange={(e) => setText(e.target.value)}
              placeholder='e.g. "Drywall and tile will be the same subcontractor."'
              className="flex-1 min-w-0 rounded-xl border border-gray-300 px-3 py-2.5 text-base resize-y" />
            <button type="button" disabled={!ready} onClick={() => { onApply(text.trim()); setText(''); }}
              className="shrink-0 h-12 px-4 rounded-xl bg-omega-charcoal text-white text-sm font-bold inline-flex items-center justify-center gap-2 disabled:opacity-40">
              <Send className="w-4 h-4" /> Apply correction
            </button>
          </div>
          {last ? <p className="mt-2 text-xs text-omega-stone"><b>Last correction:</b> {last.summary || last.text} <span className="whitespace-nowrap">({last.by}, {fmtWhen(last.at)})</span></p> : null}
        </div>
      </div>
    </div>
  );
}

// ─── questions (used by the lock screen and by the overview) ─────
export function Questions({ scope, questions, onApply, applyLabel = 'Apply answers', requireAll = false }) {
  const [values, setValues] = useState({});
  const filled = questions.filter((q) => values[q.id]?.skipped || values[q.id]?.answer?.trim());
  const ready = requireAll ? filled.length === questions.length : filled.length > 0;
  const names = (ids, list) => (ids || []).map((id) => list.find((x) => x.id === id)?.name).filter(Boolean);
  return (
    <div>
      <div className="space-y-2.5">
        {questions.map((q) => (
          <QuestionCard key={q.id} q={q} value={values[q.id]} onChange={(v) => setValues((s) => ({ ...s, [q.id]: v }))}
            tradeNames={names(q.trade_ids, scope.trades)} areaNames={names(q.area_ids, scope.areas)} />
        ))}
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="text-sm text-omega-stone">{filled.length} of {questions.length} answered</span>
        <button type="button" disabled={!ready} onClick={() => onApply(Object.fromEntries(filled.map((q) => [q.id, values[q.id]])))}
          className="h-12 px-5 rounded-xl bg-omega-orange text-white font-bold disabled:opacity-40">{applyLabel}</button>
      </div>
    </div>
  );
}

// ─── one drawing with its issues ─────────────────────────────────
export function AreaCard({ area, editable, onChange, onRedraw, user }) {
  const [hint, setHint] = useState(null);
  const issues = area.issues || [];
  const open = openIssues(area);
  const stamp = { by: user?.name || null, at: new Date().toISOString() };
  const resolve = (id, status) => onChange({ ...area, issues: issues.map((i) => (i.id === id ? { ...i, status, ...stamp } : i)) });
  return (
    <section className={card}>
      <div className="flex items-center gap-2 mb-3">
        {areaNeedsReview(area) ? <NeedsYou /> : <AllGood />}
        <h3 className="font-bold text-omega-charcoal text-lg">{area.name}</h3>
        <span className="text-xs font-semibold text-omega-stone uppercase">{area.kind === 'elevation' ? 'Wall, seen from the front' : 'Floor plan'}</span>
      </div>
      <Drawing area={area} editable={editable} onChange={onChange} />
      {area.note && <p className="mt-2 text-sm text-omega-slate">{area.note}</p>}

      {issues.length > 0 && (
        <ul className="mt-3 space-y-2">
          {issues.map((i) => (
            <li key={i.id} className={`rounded-xl border p-3 ${i.status === 'open' ? 'border-red-200 bg-red-50/60' : 'border-gray-200 bg-gray-50'}`}>
              <div className="flex items-start gap-2">
                {i.status === 'open' ? <NeedsYou className="mt-0.5" /> : <AllGood className="mt-0.5" />}
                <div className="flex-1 min-w-0">
                  <p className={`text-sm ${i.status === 'open' ? 'font-semibold text-omega-charcoal' : 'text-omega-stone'}`}>{i.text}</p>
                  {i.status !== 'open' && <p className="text-xs text-omega-stone mt-0.5">{i.status === 'fixed' ? 'Fixed in the drawing' : 'Confirmed right as drawn'} by {i.by} · {fmtWhen(i.at)}</p>}
                  {i.status === 'open' && editable && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" onClick={() => resolve(i.id, 'fixed')} className="h-10 px-3 rounded-lg bg-omega-charcoal text-white text-sm font-semibold">I fixed it in the drawing</button>
                      <button type="button" onClick={() => resolve(i.id, 'ok')} className="h-10 px-3 rounded-lg border border-gray-300 bg-white text-sm font-semibold text-omega-charcoal">It is right as drawn</button>
                    </div>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editable && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {area.reviewed_at
            ? <span className="text-sm font-semibold text-emerald-700 inline-flex items-center gap-1.5"><Check className="w-4 h-4" />Drawing checked by {area.reviewed_by} · {fmtWhen(area.reviewed_at)}</span>
            : <button type="button" disabled={open.length > 0} onClick={() => onChange({ ...area, reviewed_at: stamp.at, reviewed_by: stamp.by })}
                className="h-11 px-4 rounded-xl bg-emerald-600 text-white text-sm font-bold disabled:opacity-40 inline-flex items-center gap-2"><Check className="w-4 h-4" />This drawing is right</button>}
          {open.length > 0 && !area.reviewed_at && <span className="text-xs text-red-700 font-semibold">Resolve the {open.length} issue{open.length > 1 ? 's' : ''} above first.</span>}
          <span className="flex-1" />
          {hint === null
            ? <button type="button" onClick={() => setHint('')} className="h-10 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal inline-flex items-center gap-1.5"><Sparkles className="w-4 h-4" />Redraw with AI</button>
            : (
              <div className="w-full flex flex-wrap gap-2">
                <input value={hint} onChange={(e) => setHint(e.target.value)} placeholder="Optional: what is wrong (e.g. the vanity is on the left wall)" className="flex-1 min-w-[12rem] h-11 rounded-lg border border-gray-300 px-3 text-base" />
                <button type="button" onClick={() => { onRedraw(area, hint); setHint(null); }} className="h-11 px-4 rounded-lg bg-omega-charcoal text-white text-sm font-bold">Redraw</button>
                <button type="button" onClick={() => setHint(null)} className="h-11 px-3 rounded-lg border border-gray-300 text-sm font-semibold">Cancel</button>
              </div>
            )}
        </div>
      )}
    </section>
  );
}

// ─── open questions on a page (a sub's, or the whole job's) ──────
export function QuestionsCard({ scope, title, questions, editable, onApply }) {
  if (!questions.length) return null;
  return (
    <section className={`${card} border-red-200 print:hidden`}>
      <div className="flex items-center gap-2">
        <NeedsYou />
        <h3 className="font-bold text-omega-charcoal text-lg">{title}</h3>
      </div>
      {editable ? (
        <>
          <p className="text-sm text-omega-slate mt-1 mb-3">Answer what you know; the AI updates the sheets with each answer. "Don't know yet" leaves it on the sheet for the sub to ask Omega.</p>
          <Questions scope={scope} questions={questions} onApply={onApply} />
        </>
      ) : <ul className="mt-2 space-y-1.5">{questions.map((q) => <li key={q.id} className="text-sm text-omega-charcoal flex gap-2"><span className="text-red-600 font-black">?</span>{q.text}</li>)}</ul>}
    </section>
  );
}

// ─── what is still missing before the scope can be approved ──────
export function PendingList({ scope, onGo, onClose }) {
  const general = generalQuestions(scope).length;
  const subs = scope.trades.map((t, i) => ({ t, i, reasons: tradeReviewReasons(scope, t) })).filter((x) => x.reasons.length);
  return (
    <div className="bg-red-50 border border-red-200 rounded-2xl p-3.5 print:hidden">
      <div className="flex items-start gap-3">
        <p className="flex-1 text-sm font-bold text-red-900">Before this scope can be approved:</p>
        <button type="button" onClick={onClose} className="text-sm font-bold text-red-800">Close</button>
      </div>
      <ul className="mt-2 space-y-1">
        {general > 0 && <li className="flex items-center gap-2 text-sm text-omega-charcoal"><NeedsYou />{general} question{general > 1 ? 's' : ''} about the whole job (above the list of subs)</li>}
        {subs.map(({ t, i, reasons }) => (
          <li key={t.id}>
            <button type="button" onClick={() => onGo(`t:${t.id}`)} className="w-full min-h-[40px] flex items-center gap-2 text-left text-sm text-omega-charcoal rounded-lg px-1 hover:bg-red-100">
              <NeedsYou /><b>{i + 1}. {t.name}</b><span className="text-omega-slate">{reasons.join(', ')}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─── background of the job, closed until somebody wants it ───────
export function JobNotes({ scope }) {
  const closed = scope.questions.filter((q) => !isOpenQuestion(q));
  const lost = scope.lost || [];
  if (!closed.length && !lost.length && !scope.brief) return null;
  return (
    <details className={`${card} print:hidden`}>
      <summary className="font-bold text-omega-charcoal cursor-pointer">
        About this job
        <span className="font-normal text-omega-stone"> · {[lost.length ? `${lost.length} found outside the estimate` : '', closed.length ? `${closed.length} answered question${closed.length > 1 ? 's' : ''}` : '', scope.brief ? 'summary' : ''].filter(Boolean).join(' · ')}</span>
      </summary>
      {lost.length > 0 && (
        <>
          <h4 className="mt-4 text-sm font-bold text-omega-charcoal">Found outside the estimate</h4>
          <p className="text-sm text-omega-slate">Said at the visit, written in the notes or visible in the photos, but missing from the estimate text. Already on the right sub's sheet when it was clearly part of the job.</p>
          <ul className="mt-2 space-y-1.5">
            {lost.map((l, i) => <li key={i} className="text-sm text-omega-charcoal flex gap-2"><span className="text-omega-orange font-bold">•</span><span>{l.text}{l.source ? <span className="text-omega-stone"> ({l.source})</span> : null}</span></li>)}
          </ul>
        </>
      )}
      {closed.length > 0 && (
        <>
          <h4 className="mt-4 text-sm font-bold text-omega-charcoal">Answered questions</h4>
          <ul className="mt-2 space-y-2">
            {closed.map((q) => (
              <li key={q.id} className="text-sm">
                <div className="font-semibold text-omega-charcoal">{q.text}</div>
                <div className="text-omega-slate">{q.skipped && !q.answer ? 'Left for the sub to ask Omega' : q.answer}{q.by ? <span className="text-omega-stone"> · {q.by}, {fmtWhen(q.at)}</span> : null}</div>
              </li>
            ))}
          </ul>
        </>
      )}
      {scope.brief && (
        <>
          <h4 className="mt-4 text-sm font-bold text-omega-charcoal">Job summary the AI wrote</h4>
          <p className="mt-1 text-sm text-omega-slate whitespace-pre-wrap">{scope.brief}</p>
        </>
      )}
    </details>
  );
}

// ─── add photos to a sheet ───────────────────────────────────────
export function PhotoPicker({ jobId, taken, onAdd, onClose }) {
  const [photos, setPhotos] = useState(null);
  const [error, setError] = useState('');
  const [sel, setSel] = useState([]);
  useEffect(() => { loadJobPhotos(jobId).then(setPhotos).catch((e) => setError(e.message || String(e))); }, [jobId]);
  const list = (photos || []).filter((p) => !taken.includes(p.url));
  return (
    <div className="fixed inset-0 z-[80] bg-black/55 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-3xl bg-white rounded-2xl shadow-2xl max-h-[90vh] flex flex-col">
        <div className="p-4 border-b border-gray-200 flex items-center justify-between">
          <h3 className="font-bold text-omega-charcoal">Add photos to this sheet</h3>
          <button type="button" onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-omega-stone" /></button>
        </div>
        <div className="p-4 overflow-y-auto flex-1">
          {error && <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">Could not load the photos: {error}</p>}
          {!photos && !error && <div className="py-10 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-omega-stone" /></div>}
          {photos && !list.length && <p className="text-sm text-omega-stone">No other photos on this job.</p>}
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
            {list.map((p) => {
              const on = sel.includes(p.url);
              return (
                <button key={p.url} type="button" onClick={() => setSel((s) => (on ? s.filter((u) => u !== p.url) : [...s, p.url]))}
                  className={`relative rounded-lg overflow-hidden border-4 ${on ? 'border-omega-orange' : 'border-transparent'}`}>
                  <img src={p.url} alt="" loading="lazy" className="w-full aspect-square object-cover" />
                  {on && <span className="absolute top-1 right-1 w-6 h-6 rounded-full bg-omega-orange text-white flex items-center justify-center"><Check className="w-4 h-4" /></span>}
                </button>
              );
            })}
          </div>
        </div>
        <div className="p-4 border-t border-gray-200 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-11 px-4 rounded-lg border border-gray-300 text-sm font-semibold">Cancel</button>
          <button type="button" disabled={!sel.length} onClick={() => onAdd(sel)} className="h-11 px-4 rounded-lg bg-omega-orange text-white text-sm font-bold disabled:opacity-40">Add {sel.length || ''}</button>
        </div>
      </div>
    </div>
  );
}

// ─── printing: the sheets alone on the page, one sub per page ────
export function PrintSheets({ scope, row, tradeIds, langs, onDone }) {
  useEffect(() => {
    document.body.classList.add('sow-printing');
    const root = document.getElementById('sow-print-root');
    const imgs = [...(root?.querySelectorAll('img') || [])];
    const ready = Promise.all(imgs.map((im) => (im.complete ? null : new Promise((res) => { im.onload = res; im.onerror = res; }))));
    const timeout = new Promise((res) => setTimeout(res, 6000));
    let done = false;
    const finish = () => { if (done) return; done = true; document.body.classList.remove('sow-printing'); onDone(); };
    window.addEventListener('afterprint', finish);
    Promise.race([ready, timeout]).then(() => { if (!done) window.print(); });
    return () => { window.removeEventListener('afterprint', finish); document.body.classList.remove('sow-printing'); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return createPortal(
    <div id="sow-print-root">
      {tradeIds.map((id) => {
        const i = scope.trades.findIndex((t) => t.id === id);
        if (i < 0) return null;
        return <Sheet key={id} scope={scope} trade={scope.trades[i]} index={i} lang={langs[id] || 'en'} row={row} />;
      })}
    </div>,
    document.body,
  );
}
