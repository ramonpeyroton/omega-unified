import { useCallback, useEffect, useRef, useState } from 'react';
import { BadgeCheck, Check, History, Loader2, Lock, Unlock, Printer, Save, Undo2 } from 'lucide-react';
import Sheet from './Sheet';
import { AreaCard, CorrectionsBox, GenerateScreen, JobNotes, Nav, PendingList, PhotoPicker, PrintSheets, Questions, QuestionsCard } from './Panels';
import { AllGood, ErrorDialog, HistoryDialog, NeedsYou, PinDialog, ProgressDialog } from './Dialogs';
import { loadSowSource } from '../../lib/sow/source';
import { applyAnswers, applyCorrection, newCtx, redrawArea, runGeneration, translateTrade } from '../../lib/sow/ai';
import { createScope, loadHistory, loadScope, loadSubs, saveScope } from '../../lib/sow/store';
import {
  LANGS, applyPatch, approvalBlockers, canEditScope, describeChanges, fmtWhen, generalQuestions, isOpenQuestion, needsTranslation,
  normalizeArea, openBlockers, structuredCloneSafe, sumUsage, tradeQuestions, tradeReviewReasons,
} from '../../lib/sow/model';

// Scope of Work tab of the job card (between Estimate and Phases).
//   nothing yet → "Generate" · open blocker questions → locked screen with
//   the questions · then review sub by sub (corrections box on top; on each
//   sub: its open questions, the sheet starting with the warnings, and its
//   drawings at the end; red "?" on every sub that still needs a person) ·
//   approve with PIN · print.
// Attila (sales) and Inácio (owner) edit and approve; everyone else reads.
export default function ScopeOfWorkTab({ job, user, skipPin = false }) {
  const canEdit = canEditScope(user);
  const [row, setRow] = useState(undefined); // undefined = loading · null = none yet
  const [draft, setDraft] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [active, setActive] = useState(''); // 't:<sub id>' · empty = the first sub
  const [showPending, setShowPending] = useState(false);
  const [langs, setLangs] = useState({});
  const [progress, setProgress] = useState(null);
  const [failure, setFailure] = useState(null);
  const [pin, setPin] = useState(null);
  const [history, setHistory] = useState(null);
  const [subs, setSubs] = useState([]);
  const [printing, setPrinting] = useState(null);
  const [photoPick, setPhotoPick] = useState(null);
  const [notice, setNotice] = useState('');
  const gen = useRef({ ctx: null, source: null, key: '' });
  const pageRef = useRef(null);

  const adopt = useCallback((r) => {
    setRow(r);
    setDraft(r ? r.data : null);
    if (r) setLangs((prev) => ({ ...Object.fromEntries((r.data.trades || []).map((t) => [t.id, t.lang || 'en'])), ...prev }));
  }, []);

  const reload = useCallback(async () => {
    setLoadError('');
    try { adopt(await loadScope(job.id)); } catch (e) { setRow(null); setLoadError(e.message || String(e)); }
  }, [job.id, adopt]);

  useEffect(() => { setRow(undefined); setActive(''); setShowPending(false); setLangs({}); reload(); loadSubs().then(setSubs); }, [job.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opens a page of the scope and brings its top into view (after it is drawn).
  const go = (id) => { setActive(id); requestAnimationFrame(() => pageRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })); };

  // Runs one blocking action behind the progress window. Any failure opens
  // the error window with the step it happened in and the real reason.
  const run = async ({ title, steps, work, failTitle, onFail }) => {
    const startedAt = Date.now();
    let cur = steps.map((s) => ({ status: 'todo', ...s }));
    const show = () => setProgress({ title, steps: cur, startedAt });
    const report = (id, patch) => { cur = cur.map((s) => (s.id === id ? { ...s, ...patch } : s)); show(); };
    const step = async (id, fn) => { report(id, { status: 'run' }); const out = await fn((note) => report(id, { note })); report(id, { status: 'done', note: '' }); return out; };
    show();
    try {
      await work({ report, step });
      setProgress(null);
      return true;
    } catch (e) {
      const failing = cur.find((s) => s.status === 'run');
      setProgress(null);
      const conflict = /changed.*while you had it open/.test(e.message || '');
      setFailure({
        title: failTitle || 'It did not finish', step: failing?.label, message: e.message || String(e),
        retryLabel: conflict ? 'Reload the scope' : 'Try again',
        retry: conflict ? () => { setFailure(null); reload(); } : () => { setFailure(null); run({ title, steps, work, failTitle, onFail }); },
      });
      onFail?.(e);
      return false;
    }
  };

  const withLangs = (data) => ({ ...data, trades: data.trades.map((t) => ({ ...t, lang: langs[t.id] || t.lang || 'en' })) });
  const usageOf = (ctx) => (ctx.usage.length ? { calls: ctx.usage, total: sumUsage(ctx.usage) } : null);
  const costNote = (ctx) => { const u = sumUsage(ctx.usage); return u.calls ? ` AI cost: $${u.usd.toFixed(2)}.` : ''; };

  // Saves pending manual edits first (inside another action), returns the fresh row.
  const flush = async (r, data) => {
    if (data === r.data) return r;
    return saveScope(r, withLangs(data), user, { action: 'edited', summary: describeChanges(r.data, data) });
  };

  // ── generate ───────────────────────────────────────────────────
  const generate = (estimateIds) => {
    const key = `${job.id}:${[...estimateIds].sort().join(',')}`;
    if (gen.current.key !== key) gen.current = { ctx: newCtx(), source: null, key };
    return run({
      title: 'Building the scope of work',
      failTitle: 'The scope of work was not generated',
      steps: [
        { id: 'collect', label: 'Reading estimates, notes and questionnaire' },
        { id: 'photos', label: 'Looking at the site photos' },
        { id: 'plan', label: 'Deciding who does what, and in which order' },
        { id: 'sheets', label: "Writing each sub's sheet" },
        { id: 'draw', label: 'Drawing each area' },
        { id: 'save', label: 'Saving' },
      ],
      work: async ({ report, step }) => {
        const g = gen.current;
        if (!g.source) g.source = await step('collect', () => loadSowSource(job, estimateIds)); else report('collect', { status: 'done' });
        const data = await runGeneration(g.source, g.ctx, report);
        const fails = g.ctx.photoFails.length;
        const summary = `${data.trades.length} subs · ${data.areas.length} drawings · ${data.questions.length} questions · ${Object.keys(g.ctx.photoNotes).length} photos read${fails ? ` · ${fails} photos could not be opened` : ''}`;
        const saved = await step('save', () => createScope(job.id, data, user, { usage: usageOf(g.ctx), summary }));
        const warn = [...(g.source.warnings || []), fails ? `${fails} photo(s) could not be opened and were left out: ${g.ctx.photoFails.slice(0, 5).map((f) => f.label).join(', ')}.` : ''].filter(Boolean);
        setNotice(`Generated: ${summary}.${costNote(g.ctx)}${warn.length ? `\n${warn.join('\n')}` : ''}`);
        gen.current = { ctx: null, source: null, key: '' };
        adopt(saved); setActive('');
      },
    });
  };

  // ── manual save ────────────────────────────────────────────────
  const dirty = !!row && draft !== row.data;
  const save = (next = draft, summary) => run({
    title: 'Saving', failTitle: 'Your changes were not saved',
    steps: [{ id: 'save', label: 'Saving your changes' }],
    work: async ({ step }) => {
      const saved = await step('save', () => saveScope(row, withLangs(next), user, { action: 'edited', summary: summary || describeChanges(row.data, next) }));
      adopt(saved);
    },
  });

  // ── written correction ─────────────────────────────────────────
  const correct = (text) => run({
    title: 'Applying your correction', failTitle: 'The correction was not applied',
    steps: [{ id: 'think', label: 'Rewriting the sheets it affects' }, { id: 'save', label: 'Saving' }],
    work: async ({ step }) => {
      const ctx = newCtx();
      const base = await flush(row, draft);
      const patch = await step('think', (note) => applyCorrection(base.data, text, ctx, note));
      const stamp = { name: user?.name, at: new Date().toISOString() };
      const next = applyPatch(base.data, patch, stamp);
      next.corrections = [...(next.corrections || []), { text, by: user?.name || null, at: stamp.at, summary: String(patch.summary || '') }];
      const saved = await step('save', () => saveScope(base, withLangs(next), user, { action: 'corrected', summary: `"${text}"\n→ ${patch.summary || 'done'}`, usage: usageOf(ctx) }));
      adopt(saved);
      // The open sub was merged away: land on the sheet the correction rewrote.
      if (!saved.data.trades.some((t) => `t:${t.id}` === active)) {
        const hit = (patch.trades_upsert || []).map((u) => String(u?.id)).find((id) => saved.data.trades.some((t) => t.id === id));
        setActive(hit ? `t:${hit}` : '');
      }
      setNotice(`Correction applied: ${String(patch.summary || 'done').replace(/\.+$/, '')}.${costNote(ctx)}`);
    },
  });

  // ── answers to open questions ──────────────────────────────────
  const answer = (values) => run({
    title: 'Updating the scope with your answers', failTitle: 'Your answers were not applied',
    steps: [{ id: 'think', label: 'Rewriting the sheets the answers affect' }, { id: 'save', label: 'Saving' }],
    work: async ({ report, step }) => {
      const ctx = newCtx();
      const base = await flush(row, draft);
      const stamp = { name: user?.name, at: new Date().toISOString() };
      let next = structuredCloneSafe(base.data);
      const answered = []; let deferred = 0;
      for (const q of next.questions) {
        const v = values[q.id];
        if (!v || !isOpenQuestion(q)) continue;
        if (v.skipped) {
          q.skipped = true; q.by = stamp.name; q.at = stamp.at; deferred += 1;
          // It becomes a line the sub must ask Omega about.
          for (const t of next.trades) if ((q.trade_ids || []).includes(t.id) && !t.confirm.includes(q.text)) t.confirm = [...t.confirm, q.text];
        } else if (v.answer?.trim()) answered.push({ id: q.id, text: q.text, answer: v.answer.trim() });
      }
      let summary = '';
      if (answered.length) {
        const patch = await step('think', (note) => applyAnswers(next, answered, ctx, note));
        next = applyPatch(next, patch, stamp);
        for (const a of answered) { const q = next.questions.find((x) => x.id === a.id); if (q) Object.assign(q, { answer: a.answer, skipped: false, by: stamp.name, at: stamp.at }); }
        summary = String(patch.summary || '');
      } else report('think', { status: 'done' });
      const line = [answered.length ? `${answered.length} answered` : '', deferred ? `${deferred} left for the sub to ask` : ''].filter(Boolean).join(' · ');
      const saved = await step('save', () => saveScope(base, withLangs(next), user, {
        action: 'answered', usage: usageOf(ctx),
        summary: `${line}${summary ? `\n→ ${summary}` : ''}${answered.length ? `\n${answered.map((a) => `• ${a.text} = ${a.answer}`).join('\n')}` : ''}`,
      }));
      adopt(saved);
      setNotice(`${line}.${summary ? ` ${summary}` : ''}${costNote(ctx)}`);
    },
  });

  // ── language per sub ───────────────────────────────────────────
  const translateInto = async (base, tradeId, lang, ctx, note) => {
    const trade = base.data.trades.find((t) => t.id === tradeId);
    const { tr, areaTr } = await translateTrade(base.data, trade, lang, ctx, note);
    const next = structuredCloneSafe(base.data);
    const t = next.trades.find((x) => x.id === tradeId);
    t.tr = { ...(t.tr || {}), [lang]: tr }; t.lang = lang;
    for (const a of next.areas) if (areaTr[a.id]) a.tr = { ...(a.tr || {}), [lang]: areaTr[a.id] };
    return next;
  };
  const pickLang = (tradeId, lang) => {
    const trade = draft.trades.find((t) => t.id === tradeId);
    setActive(`t:${tradeId}`);
    if (!needsTranslation(draft, trade, lang)) { setLangs((s) => ({ ...s, [tradeId]: lang })); return null; }
    const name = LANGS.find((l) => l.id === lang).name;
    return run({
      title: `Translating ${trade.name} to ${name}`, failTitle: 'The translation did not finish',
      steps: [{ id: 'tr', label: `Translating the sheet and the drawing labels to ${name}` }, { id: 'save', label: 'Saving' }],
      work: async ({ step }) => {
        const ctx = newCtx();
        const base = await flush(row, draft);
        const next = await step('tr', (note) => translateInto(base, tradeId, lang, ctx, note));
        const saved = await step('save', () => saveScope(base, next, user, { action: 'translated', summary: `${trade.name} → ${name}`, usage: usageOf(ctx) }));
        setLangs((s) => ({ ...s, [tradeId]: lang }));
        adopt(saved);
      },
    });
  };

  // ── redraw one area ────────────────────────────────────────────
  const redraw = (area, hint) => run({
    title: `Redrawing ${area.name}`, failTitle: 'The drawing was not redone',
    steps: [{ id: 'draw', label: 'Drawing the area again' }, { id: 'save', label: 'Saving' }],
    work: async ({ step }) => {
      const ctx = newCtx();
      const base = await flush(row, draft);
      const out = await step('draw', (note) => redrawArea(base.data, area, hint, ctx, note));
      const next = structuredCloneSafe(base.data);
      const i = next.areas.findIndex((a) => a.id === area.id);
      next.areas[i] = normalizeArea({ ...next.areas[i], modules: out.modules || [], issues: out.issues || [], reviewed_at: null, tr: {} });
      const saved = await step('save', () => saveScope(base, withLangs(next), user, { action: 'redrawn', summary: `${area.name}${hint ? `: "${hint}"` : ''}`, usage: usageOf(ctx) }));
      adopt(saved);
    },
  });

  // ── approve / reopen ───────────────────────────────────────────
  const approve = () => run({
    title: 'Approving', failTitle: 'The scope was not approved',
    steps: [{ id: 'save', label: `Recording the approval by ${user?.name}` }],
    work: async ({ step }) => {
      const base = await flush(row, draft);
      adopt(await step('save', () => saveScope(base, withLangs(base.data), user, { action: 'approved', status: 'approved', summary: `Version ${base.version} approved` })));
    },
  });
  const reopen = () => run({
    title: 'Reopening', failTitle: 'The scope was not reopened',
    steps: [{ id: 'save', label: `Opening version ${row.version + 1} for changes` }],
    work: async ({ step }) => {
      adopt(await step('save', () => saveScope(row, row.data, user, { action: 'reopened', status: 'draft', version: row.version + 1, summary: `Version ${row.version} was approved by ${row.approved_by}; version ${row.version + 1} opened for changes` })));
    },
  });

  // ── print (translates first when a sub's language is out of date) ─
  const print = (ids) => {
    const stale = ids.filter((id) => { const l = langs[id] || 'en'; return l !== 'en' && needsTranslation(draft, draft.trades.find((t) => t.id === id), l); });
    if (!stale.length && !dirty) { setPrinting({ ids, n: Date.now() }); return; }
    run({
      title: 'Getting the sheets ready to print', failTitle: 'The sheets were not prepared',
      steps: [{ id: 'tr', label: 'Updating translations', total: stale.length || undefined, done: 0 }, { id: 'save', label: 'Saving' }],
      work: async ({ report, step }) => {
        const ctx = newCtx();
        let base = await flush(row, draft);
        report('tr', { status: 'run' });
        let n = 0;
        for (const id of stale) {
          const next = await translateInto(base, id, langs[id], ctx, (note) => report('tr', { note }));
          base = await saveScope(base, next, user, { action: 'translated', summary: `${next.trades.find((t) => t.id === id).name} → ${LANGS.find((l) => l.id === langs[id]).name}`, usage: usageOf(ctx) });
          report('tr', { done: ++n });
        }
        report('tr', { status: 'done' });
        await step('save', async () => adopt(base));
        setPrinting({ ids, n: Date.now() });
      },
    });
  };

  const openHistory = async () => {
    setHistory({ loading: true });
    try { setHistory({ entries: await loadHistory(row.id) }); } catch (e) { setHistory({ error: e.message || String(e) }); }
  };

  // ── render ─────────────────────────────────────────────────────
  const overlays = (
    <>
      {progress && <ProgressDialog {...progress} />}
      {failure && <ErrorDialog title={failure.title} step={failure.step} message={failure.message} retryLabel={failure.retryLabel} onRetry={failure.retry} onClose={() => setFailure(null)} />}
    </>
  );

  if (row === undefined) return <div className="flex justify-center py-16"><Loader2 className="w-7 h-7 animate-spin text-omega-stone" /></div>;
  if (loadError) {
    return (
      <div className="bg-red-50 border border-red-200 rounded-2xl p-5 text-sm text-red-900">
        <b>The scope of work could not be opened.</b>
        <p className="mt-1 whitespace-pre-wrap">{loadError}</p>
        <button type="button" onClick={reload} className="mt-3 h-10 px-4 rounded-lg bg-red-700 text-white font-semibold">Try again</button>
      </div>
    );
  }
  if (!row) return <>{overlays}<GenerateScreen job={job} canEdit={canEdit} onGenerate={generate} /></>;

  const scope = draft;
  const approved = row.status === 'approved';
  const editable = canEdit && !approved;
  const blockers = openBlockers(scope);
  const locked = editable && blockers.length > 0;
  const pending = approvalBlockers(scope);
  const setScope = (fn) => setDraft((d) => fn(d));
  const setTrade = (t) => setScope((d) => ({ ...d, trades: d.trades.map((x) => (x.id === t.id ? t : x)) }));
  const setArea = (a) => setScope((d) => ({ ...d, areas: d.areas.map((x) => (x.id === a.id ? a : x)) }));

  // The page is always one sub; with nothing picked (or after the picked one
  // was merged away by a correction) it is the first of the list.
  const trade = scope.trades.find((t) => `t:${t.id}` === active) || scope.trades[0] || null;
  const tradeIdx = trade ? scope.trades.indexOf(trade) : -1;
  const lang = trade ? (langs[trade.id] || 'en') : 'en';
  const reasons = trade ? tradeReviewReasons(scope, trade).filter((r) => r !== 'not reviewed') : [];
  const stamp = () => ({ reviewed_at: new Date().toISOString(), reviewed_by: user?.name || null });
  const general = generalQuestions(scope);
  // The drawings can be moved only on the English sheet of an open scope;
  // everywhere else the sheet itself shows them, at its end.
  const drawingsToEdit = trade && editable && lang === 'en' ? scope.areas.filter((a) => (trade.area_ids || []).includes(a.id)) : [];

  const body = (
    <div className="grid lg:grid-cols-[17rem,minmax(0,1fr)] gap-4 items-start">
      <Nav scope={scope} active={trade ? `t:${trade.id}` : ''} onGo={go} langs={langs} onLang={pickLang} busyLang={!!progress} />
      <div ref={pageRef} className="min-w-0 space-y-4 scroll-mt-3">
        {trade && (
          <>
            <div className="bg-white rounded-2xl border border-gray-200 p-4 flex flex-wrap items-center gap-3 print:hidden">
              {tradeReviewReasons(scope, trade).length ? <NeedsYou /> : <AllGood />}
              <h3 className="text-lg font-black text-omega-charcoal">{tradeIdx + 1}. {trade.name}</h3>
              {reasons.map((r) => <span key={r} className="text-xs font-bold text-red-700 bg-red-50 border border-red-200 rounded-full px-2.5 py-1">{r}</span>)}
              <span className="flex-1" />
              {editable && (
                <select value={trade.sub_id || ''} onChange={(e) => {
                  const s = subs.find((x) => String(x.id) === e.target.value);
                  setTrade({ ...trade, sub_id: s?.id || null, sub_name: s ? (s.contact_name ? `${s.contact_name} (${s.name})` : s.name) : null });
                }} className="h-11 rounded-lg border border-gray-300 px-2 text-base bg-white max-w-[16rem]">
                  <option value="">Sub not chosen yet</option>
                  {subs.map((s) => <option key={s.id} value={s.id}>{s.contact_name ? `${s.contact_name} · ${s.name}` : s.name}</option>)}
                </select>
              )}
              <button type="button" onClick={() => print([trade.id])} className="h-11 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal inline-flex items-center gap-1.5"><Printer className="w-4 h-4" />Print / PDF</button>
            </div>

            {editable && lang !== 'en' && (
              <p className="text-sm font-semibold text-omega-info bg-sky-50 border border-sky-200 rounded-xl p-3">You are reading the {LANGS.find((l) => l.id === lang).name} sheet. Switch to EN to edit; the translation is redone when you come back.</p>
            )}

            {/* Review order: this sub's open questions, the sheet (it starts with
                the warnings), and the drawings at the end. */}
            <QuestionsCard scope={scope} title={`Questions about ${trade.name}`} questions={tradeQuestions(scope, trade)} editable={editable} onApply={answer} />

            <div className="bg-white rounded-2xl border border-gray-200 p-4 sm:p-7">
              <Sheet scope={scope} trade={trade} index={tradeIdx} lang={lang} editable={editable} onChange={setTrade} row={row}
                showDrawings={!drawingsToEdit.length}
                onRemovePhoto={(url) => setTrade({ ...trade, photos: trade.photos.filter((u) => u !== url) })}
                onAddPhotos={() => setPhotoPick(trade.id)} />
            </div>

            {drawingsToEdit.length > 0 && (
              <>
                <h4 className="px-1 pt-2 text-xs font-bold uppercase tracking-wide text-omega-stone print:hidden">Drawings on this sheet · check each one</h4>
                {drawingsToEdit.map((a) => <AreaCard key={a.id} area={a} editable onChange={setArea} onRedraw={redraw} user={user} />)}
              </>
            )}

            {editable && (
              <div className="bg-white rounded-2xl border border-gray-200 p-4 flex flex-wrap items-center gap-3 print:hidden">
                {trade.reviewed_at ? (
                  <>
                    <span className="text-sm font-semibold text-emerald-700 inline-flex items-center gap-1.5"><Check className="w-4 h-4" />Reviewed by {trade.reviewed_by} · {fmtWhen(trade.reviewed_at)}</span>
                    <button type="button" onClick={() => setTrade({ ...trade, reviewed_at: null, reviewed_by: null })} className="text-sm font-semibold text-omega-stone underline">Undo</button>
                  </>
                ) : (
                  <>
                    <button type="button" disabled={reasons.length > 0} onClick={() => {
                      const next = { ...scope, trades: scope.trades.map((x) => (x.id === trade.id ? { ...trade, ...stamp() } : x)) };
                      save(next).then((ok) => {
                        if (!ok) return;
                        const nxt = next.trades[tradeIdx + 1];
                        if (nxt) go(`t:${nxt.id}`);
                        else if (!approvalBlockers(next).length) setNotice('Every sub was reviewed. This scope is ready to approve.');
                        else setShowPending(true);
                      });
                    }} className="h-12 px-5 rounded-xl bg-emerald-600 text-white font-bold inline-flex items-center gap-2 disabled:opacity-40">
                      <Check className="w-5 h-5" />{trade.name} is right{scope.trades[tradeIdx + 1] ? ' · next sub' : ''}
                    </button>
                    {reasons.length > 0 && <span className="text-sm font-semibold text-red-700">First: {reasons.join(', ')}.</span>}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className={`space-y-4 ${dirty ? 'pb-24' : ''}`}>
      {overlays}

      <div className="bg-white rounded-2xl border border-gray-200 p-4 flex flex-wrap items-center gap-x-3 gap-y-2 print:hidden">
        <span className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-sm font-bold ${approved ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>
          {approved ? <BadgeCheck className="w-4 h-4" /> : null}{approved ? 'Approved' : 'Draft'} · version {row.version}
        </span>
        <span className="text-sm text-omega-slate">
          {approved ? `Approved by ${row.approved_by} · ${fmtWhen(row.approved_at)}` : `Last change by ${row.updated_by || '—'} · ${fmtWhen(row.updated_at)}`}
        </span>
        <span className="flex-1" />
        <button type="button" onClick={openHistory} className="h-10 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal inline-flex items-center gap-1.5"><History className="w-4 h-4" />History</button>
        <button type="button" onClick={() => print(scope.trades.map((t) => t.id))} className="h-10 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal inline-flex items-center gap-1.5"><Printer className="w-4 h-4" />Print all</button>
        {canEdit && approved && <button type="button" onClick={() => setPin('reopen')} className="h-10 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal inline-flex items-center gap-1.5"><Unlock className="w-4 h-4" />Change it</button>}
        {editable && (
          // While something is still open the button stays clickable and says what is missing.
          <button type="button" disabled={locked} onClick={() => (pending.length ? setShowPending(true) : setPin('approve'))}
            className={`h-10 px-4 rounded-lg bg-emerald-600 text-white text-sm font-bold inline-flex items-center gap-1.5 disabled:opacity-40 ${pending.length ? 'opacity-50' : ''}`}><BadgeCheck className="w-4 h-4" />Approve</button>
        )}
      </div>

      {editable && !locked && showPending && pending.length > 0 && (
        <PendingList scope={scope} onGo={(id) => { setShowPending(false); go(id); }} onClose={() => setShowPending(false)} />
      )}

      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-3.5 flex items-start gap-3 print:hidden">
          <p className="flex-1 text-sm text-emerald-900 whitespace-pre-wrap">{notice}</p>
          <button type="button" onClick={() => setNotice('')} className="text-sm font-bold text-emerald-800">OK</button>
        </div>
      )}
      {!canEdit && !approved && <p className="text-sm text-omega-slate bg-omega-cloud border border-gray-200 rounded-2xl p-3.5">This scope is still a draft. Attila or Inácio review and approve it; you can read and print it.</p>}

      {editable && !locked && <CorrectionsBox onApply={correct} last={(scope.corrections || []).slice(-1)[0]} />}
      {!locked && <QuestionsCard scope={scope} title="Questions about the whole job" questions={general} editable={editable} onApply={answer} />}

      {locked ? (
        <div className="relative">
          <div className="pointer-events-none select-none opacity-35 blur-[1.5px] max-h-[70vh] overflow-hidden" aria-hidden="true" inert="">{body}</div>
          <div className="absolute inset-0 flex items-start justify-center pt-4 sm:pt-8 px-2">
            <div className="w-full max-w-2xl bg-white rounded-2xl border-2 border-red-300 shadow-2xl p-4 sm:p-6 max-h-[78vh] overflow-y-auto">
              <div className="flex items-start gap-3">
                <span className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center shrink-0"><Lock className="w-5 h-5 text-red-600" /></span>
                <div>
                  <h3 className="text-lg font-black text-omega-charcoal">{blockers.length} thing{blockers.length > 1 ? 's' : ''} to settle before this scope can be trusted</h3>
                  <p className="text-sm text-omega-slate mt-0.5">Something is missing or does not match between the estimate, the notes and the photos. Answer each one; the scope fixes itself with your answers and then opens.</p>
                </div>
              </div>
              <div className="mt-4"><Questions scope={scope} questions={blockers} onApply={answer} applyLabel="Apply and open the scope" requireAll /></div>
            </div>
          </div>
        </div>
      ) : body}

      {!locked && <JobNotes scope={scope} />}

      {editable && dirty && !locked && (
        <div className="sticky bottom-3 z-30 print:hidden">
          <div className="mx-auto max-w-xl bg-omega-charcoal text-white rounded-2xl shadow-2xl px-4 py-3 flex items-center gap-3">
            <span className="flex-1 text-sm font-semibold">You have changes that are not saved.</span>
            <button type="button" onClick={() => setDraft(row.data)} className="h-10 px-3 rounded-lg border border-white/30 text-sm font-semibold inline-flex items-center gap-1.5"><Undo2 className="w-4 h-4" />Discard</button>
            <button type="button" onClick={() => save()} className="h-10 px-4 rounded-lg bg-omega-orange text-sm font-bold inline-flex items-center gap-1.5"><Save className="w-4 h-4" />Save</button>
          </div>
        </div>
      )}

      {pin === 'approve' && (
        <PinDialog user={user} skipCheck={skipPin} title={`Approve version ${row.version}`} confirmLabel="Approve"
          text={`Your name and the time go on every sheet and in the history. After this the scope is locked; changing it opens a new version.`}
          onClose={() => setPin(null)} onConfirm={() => { setPin(null); approve(); }} />
      )}
      {pin === 'reopen' && (
        <PinDialog user={user} skipCheck={skipPin} title="Change an approved scope" confirmLabel={`Open version ${row.version + 1}`}
          text={`Version ${row.version} was approved by ${row.approved_by}. Reopening is recorded under your name and the scope has to be approved again.`}
          onClose={() => setPin(null)} onConfirm={() => { setPin(null); reopen(); }} />
      )}
      {history && <HistoryDialog {...history} onClose={() => setHistory(null)} />}
      {photoPick && (
        <PhotoPicker jobId={job.id} taken={scope.trades.find((t) => t.id === photoPick)?.photos || []} onClose={() => setPhotoPick(null)}
          onAdd={(urls) => { const t = scope.trades.find((x) => x.id === photoPick); setTrade({ ...t, photos: [...(t.photos || []), ...urls].slice(0, 12) }); setPhotoPick(null); }} />
      )}
      {printing && <PrintSheets key={printing.n} scope={scope} row={row} tradeIds={printing.ids} langs={langs} onDone={() => setPrinting(null)} />}
    </div>
  );
}
