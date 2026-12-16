import { useEffect, useRef } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import logo from '../../../assets/logo.png';
import Drawing from './Drawing';
import { sheetWord } from '../../lib/sow/i18n';
import { tradeInLang, areaInLang, fmtWhen } from '../../lib/sow/model';

// The sheet one subcontractor gets. Same component on screen, in review
// (editable, English only) and on paper.

function AutoText({ value, onChange, className = '', placeholder }) {
  const ref = useRef(null);
  useEffect(() => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; } }, [value]);
  return (
    <textarea ref={ref} rows={1} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)}
      className={`w-full resize-none overflow-hidden bg-transparent rounded-md px-1.5 py-1 -my-1 border border-transparent hover:border-gray-300 focus:border-omega-orange focus:bg-white focus:outline-none text-base sm:text-[15px] leading-snug ${className}`} />
  );
}

function RowTools({ i, n, onMove, onRemove }) {
  const b = 'w-8 h-8 inline-flex items-center justify-center rounded-md text-omega-stone hover:bg-black/5 disabled:opacity-25';
  return (
    <span className="flex shrink-0 print:hidden">
      <button type="button" className={b} disabled={i === 0} onClick={() => onMove(i, i - 1)} aria-label="Move up"><ArrowUp className="w-4 h-4" /></button>
      <button type="button" className={b} disabled={i === n - 1} onClick={() => onMove(i, i + 1)} aria-label="Move down"><ArrowDown className="w-4 h-4" /></button>
      <button type="button" className={`${b} hover:text-red-600`} onClick={() => onRemove(i)} aria-label="Remove"><X className="w-4 h-4" /></button>
    </span>
  );
}

const moved = (list, from, to) => { const next = [...list]; const [it] = next.splice(from, 1); next.splice(to, 0, it); return next; };

function Lines({ items, edit, onChange, marker, addLabel = 'Add line' }) {
  if (!edit) return <ul className="space-y-1.5">{items.map((t, i) => <li key={i} className="flex gap-2"><span className="shrink-0 font-bold">{marker}</span><span>{t}</span></li>)}</ul>;
  return (
    <div>
      <ul className="space-y-1">
        {items.map((t, i) => (
          <li key={i} className="flex items-start gap-1">
            <span className="shrink-0 font-bold mt-1">{marker}</span>
            <AutoText value={t} onChange={(v) => onChange(items.map((x, j) => (j === i ? v : x)))} />
            <RowTools i={i} n={items.length} onMove={(a, b) => onChange(moved(items, a, b))} onRemove={(a) => onChange(items.filter((_, j) => j !== a))} />
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => onChange([...items, ''])} className="mt-1.5 inline-flex items-center gap-1 text-sm font-semibold text-omega-orange"><Plus className="w-4 h-4" />{addLabel}</button>
    </div>
  );
}

const BOX = {
  stop:    'border-red-300 bg-red-50 text-red-950',
  forget:  'border-amber-300 bg-amber-50 text-amber-950',
  confirm: 'border-sky-300 bg-sky-50 text-sky-950',
  not:     'border-gray-300 bg-gray-50 text-omega-charcoal',
  done:    'border-emerald-300 bg-emerald-50 text-emerald-950',
};
const MARK = { stop: '!', forget: '•', confirm: '?', not: '×', done: '✓' };

function Box({ kind, lang, items, edit, onChange }) {
  if (!edit && !items.length) return null;
  return (
    <section className={`rounded-xl border-2 p-3.5 sow-avoid-break ${BOX[kind]}`}>
      <h3 className="text-[13px] font-black uppercase tracking-wide mb-2">{sheetWord(kind, lang)}</h3>
      <Lines items={items} edit={edit} onChange={onChange} marker={MARK[kind]} />
    </section>
  );
}

export default function Sheet({ scope, trade, index, lang = 'en', editable = false, onChange, row, showDrawings = true, onRemovePhoto, onAddPhotos }) {
  const view = tradeInLang(trade, lang);
  const L = view.lang;
  const edit = editable && lang === 'en';
  const text = view.text;
  const set = (fields) => onChange?.({ ...trade, ...fields });
  const total = scope.trades.length;
  const areas = scope.areas.filter((a) => (trade.area_ids || []).includes(a.id));
  const approved = row?.status === 'approved';
  let num = 0;

  const setSection = (i, fields) => set({ sections: trade.sections.map((s, j) => (j === i ? { ...s, ...fields } : s)) });

  return (
    <article className="sow-sheet bg-white text-omega-charcoal text-[15px] leading-snug" lang={L}>
      <header className="flex items-center gap-4 pb-3 border-b-4 border-omega-orange">
        <img src={logo} alt="Omega Development" className="h-12 w-auto" />
        <div className="min-w-0">
          <div className="text-[11px] font-bold tracking-widest text-omega-stone">{sheetWord('scope', L)} · {sheetWord('step', L)} {index + 1} {sheetWord('of', L)} {total}</div>
          {edit
            ? <AutoText value={trade.name} onChange={(v) => set({ name: v })} className="!text-2xl font-black" />
            : <h1 className="text-2xl font-black leading-tight">{text.name}</h1>}
          <div className="text-sm text-omega-slate">{[scope.job_label, scope.estimate_label].filter(Boolean).join(' · ')}{trade.sub_name ? ` · ${trade.sub_name}` : ''}</div>
        </div>
      </header>

      {approved
        ? <div className="mt-3 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-1.5">{sheetWord('version', L)} {row.version} · {sheetWord('approved', L)} {row.approved_by} · {fmtWhen(row.approved_at)}</div>
        : <div className="mt-3 text-xs font-black tracking-wide text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-1.5">{sheetWord('draft', L)}</div>}

      <div className="mt-3 flex gap-3 rounded-xl bg-omega-charcoal text-white px-3.5 py-2.5 sow-avoid-break">
        <b className="text-omega-orange text-[13px] tracking-wide shrink-0 mt-0.5">{sheetWord('when', L)}</b>
        {edit ? <AutoText value={trade.when} onChange={(v) => set({ when: v })} className="!text-white focus:!text-omega-charcoal" /> : <span>{text.when}</span>}
      </div>

      <div className="mt-3 space-y-3">
        <Box kind="stop" lang={L} items={text.stop} edit={edit} onChange={(v) => set({ stop: v })} />
        <Box kind="forget" lang={L} items={text.forget} edit={edit} onChange={(v) => set({ forget: v })} />
      </div>

      <h2 className="mt-5 text-lg font-black border-b border-gray-300 pb-1">{sheetWord('work', L)}</h2>
      {text.sections.map((sec, si) => (
        <section key={si} className="mt-3">
          <div className="flex items-center gap-1">
            {edit
              ? <AutoText value={sec.title} onChange={(v) => setSection(si, { title: v })} className="font-bold !text-base" placeholder="Area or visit" />
              : <h3 className="font-bold text-base sow-keep-with-next">{sec.title}</h3>}
            {edit && <RowTools i={si} n={trade.sections.length} onMove={(a, b) => set({ sections: moved(trade.sections, a, b) })} onRemove={(a) => set({ sections: trade.sections.filter((_, j) => j !== a) })} />}
          </div>
          <ol className="mt-1.5 space-y-1.5">
            {sec.tasks.map((task, ti) => {
              num += 1;
              return (
                <li key={ti} className="flex items-start gap-2 sow-avoid-break">
                  <span className="mt-0.5 w-4 h-4 rounded border-2 border-omega-slate shrink-0" />
                  <b className="w-6 shrink-0 text-omega-orange">{num}</b>
                  {edit
                    ? <><AutoText value={task} onChange={(v) => setSection(si, { tasks: sec.tasks.map((x, j) => (j === ti ? v : x)) })} />
                      <RowTools i={ti} n={sec.tasks.length} onMove={(a, b) => setSection(si, { tasks: moved(sec.tasks, a, b) })} onRemove={(a) => setSection(si, { tasks: sec.tasks.filter((_, j) => j !== a) })} /></>
                    : <span>{task}</span>}
                </li>
              );
            })}
          </ol>
          {edit && <button type="button" onClick={() => setSection(si, { tasks: [...sec.tasks, ''] })} className="mt-1.5 ml-12 inline-flex items-center gap-1 text-sm font-semibold text-omega-orange"><Plus className="w-4 h-4" />Add task</button>}
        </section>
      ))}
      {edit && <button type="button" onClick={() => set({ sections: [...trade.sections, { title: '', tasks: [''] }] })} className="mt-3 inline-flex items-center gap-1 text-sm font-semibold text-omega-orange"><Plus className="w-4 h-4" />Add section</button>}

      <div className="mt-5 space-y-3">
        <Box kind="confirm" lang={L} items={text.confirm} edit={edit} onChange={(v) => set({ confirm: v })} />
        <div className="grid sm:grid-cols-2 gap-3 sow-two">
          <Box kind="not" lang={L} items={text.not} edit={edit} onChange={(v) => set({ not: v })} />
          <Box kind="done" lang={L} items={text.done} edit={edit} onChange={(v) => set({ done: v })} />
        </div>
        <section className="rounded-xl border border-gray-300 p-3.5 sow-avoid-break">
          <h3 className="text-[13px] font-black uppercase tracking-wide mb-1">{sheetWord('mat', L)}</h3>
          <p>{sheetWord('matTxt', L)}</p>
        </section>
      </div>

      {showDrawings && areas.length > 0 && (
        <div className="mt-6 sow-page-break">
          <h2 className="text-lg font-black border-b border-gray-300 pb-1">{sheetWord('draw', L)}</h2>
          <p className="mt-1.5 text-xs text-omega-slate">{sheetWord('note', L)} {sheetWord('legend', L)}</p>
          {areas.map((a) => {
            const t = areaInLang(a, L);
            return (
              <figure key={a.id} className="mt-4 sow-avoid-break">
                <figcaption className="font-bold mb-1">{t.name}</figcaption>
                <Drawing area={a} labels={t.labels} />
              </figure>
            );
          })}
        </div>
      )}

      {(trade.photos?.length > 0 || edit) && (
        <div className="mt-6 sow-avoid-break">
          <h2 className="text-lg font-black border-b border-gray-300 pb-1">{sheetWord('photos', L)}</h2>
          <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2">
            {(trade.photos || []).map((url) => (
              <figure key={url} className="relative rounded-lg overflow-hidden border border-gray-200 bg-gray-50">
                <img src={url} alt="" className="w-full aspect-[4/3] object-cover" />
                {edit && <button type="button" onClick={() => onRemovePhoto?.(url)} aria-label="Remove photo" className="absolute top-1 right-1 w-8 h-8 rounded-full bg-black/70 text-white inline-flex items-center justify-center print:hidden"><X className="w-4 h-4" /></button>}
              </figure>
            ))}
            {edit && onAddPhotos && (
              <button type="button" onClick={onAddPhotos} className="aspect-[4/3] rounded-lg border-2 border-dashed border-gray-300 text-sm font-semibold text-omega-stone inline-flex flex-col items-center justify-center gap-1 print:hidden"><Plus className="w-5 h-5" />Add photos</button>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
