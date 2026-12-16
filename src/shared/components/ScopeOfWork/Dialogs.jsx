import { useEffect, useState } from 'react';
import { AlertTriangle, Check, HelpCircle, Loader2, Lock, X } from 'lucide-react';
import { validateUserPinDetailed } from '../../lib/userPin';
import { trailLine, sumUsage } from '../../lib/sow/model';

// The red "?" that marks anything a person still has to look at.
export function NeedsYou({ title = 'Needs review', className = '' }) {
  return (
    <span title={title} aria-label={title}
      className={`inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-600 text-white text-[13px] font-black leading-none shrink-0 ${className}`}>?</span>
  );
}
export function AllGood({ className = '' }) {
  return <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-600 text-white shrink-0 ${className}`}><Check className="w-3.5 h-3.5" strokeWidth={3} /></span>;
}

function Shell({ children, z = 'z-[80]' }) {
  return (
    <div className={`fixed inset-0 ${z} bg-black/55 flex items-center justify-center p-4`} role="dialog" aria-modal="true">
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-2xl max-h-[92vh] overflow-y-auto">{children}</div>
    </div>
  );
}

// Blocks the whole screen while something runs. There is no close button on
// purpose: nothing else may be touched until it finishes or fails.
//   steps = [{ id, label, status: 'todo'|'run'|'done', done?, total?, note? }]
export function ProgressDialog({ title, steps, startedAt, hint }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = Math.max(0, Math.round((now - startedAt) / 1000));
  const part = (s) => (s.status === 'done' ? 1 : s.status === 'run' ? (s.total ? Math.min(0.95, (s.done || 0) / s.total) : 0.35) : 0);
  const pct = steps.length ? Math.round((steps.reduce((n, s) => n + part(s), 0) / steps.length) * 100) : 0;
  return (
    <Shell z="z-[90]">
      <div className="p-6">
        <div className="flex items-center gap-3">
          <Loader2 className="w-6 h-6 text-omega-orange animate-spin shrink-0" />
          <h3 className="text-lg font-bold text-omega-charcoal">{title}</h3>
        </div>
        <div className="mt-4 h-3 rounded-full bg-gray-100 overflow-hidden">
          <div className="h-full bg-omega-orange transition-all duration-700" style={{ width: `${Math.max(4, pct)}%` }} />
        </div>
        <div className="mt-1.5 flex justify-between text-xs font-semibold text-omega-stone">
          <span>{pct}%</span>
          <span>{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}</span>
        </div>
        <ul className="mt-4 space-y-2.5">
          {steps.map((s) => (
            <li key={s.id} className="flex items-start gap-2.5 text-sm">
              <span className="mt-0.5 shrink-0">
                {s.status === 'done' ? <AllGood /> : s.status === 'run' ? <Loader2 className="w-5 h-5 text-omega-orange animate-spin" /> : <span className="block w-5 h-5 rounded-full border-2 border-gray-200" />}
              </span>
              <span className="min-w-0">
                <span className={s.status === 'todo' ? 'text-omega-stone' : 'text-omega-charcoal font-semibold'}>
                  {s.label}{s.total ? ` (${s.done || 0} of ${s.total})` : ''}
                </span>
                {s.note && s.status === 'run' && <span className="block text-xs text-omega-warning mt-0.5">{s.note}</span>}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-5 text-xs text-omega-stone bg-omega-cloud rounded-lg p-3">
          {hint || 'Keep this tab open. The screen is locked until this finishes.'}
        </p>
      </div>
    </Shell>
  );
}

// Every failure lands here, saying which step failed and the actual reason.
export function ErrorDialog({ title = 'Something went wrong', step, message, onRetry, retryLabel = 'Try again', onClose }) {
  return (
    <Shell z="z-[95]">
      <div className="p-6">
        <div className="flex items-start gap-3">
          <span className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center shrink-0"><AlertTriangle className="w-5 h-5 text-red-600" /></span>
          <div className="min-w-0">
            <h3 className="text-lg font-bold text-omega-charcoal">{title}</h3>
            {step && <p className="text-sm text-omega-stone mt-0.5">While: {step}</p>}
          </div>
        </div>
        <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3">
          <div className="text-[11px] font-bold uppercase tracking-wide text-red-700">What happened</div>
          <p className="mt-1 text-sm text-red-900 whitespace-pre-wrap break-words">{message}</p>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-11 px-4 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal">Close</button>
          {onRetry && <button type="button" onClick={onRetry} className="h-11 px-4 rounded-lg bg-omega-orange text-white text-sm font-bold">{retryLabel}</button>}
        </div>
      </div>
    </Shell>
  );
}

const PIN_ERRORS = {
  empty_pin: 'Enter your PIN.', wrong_pin: 'Wrong PIN. Try again.', role_mismatch: 'That PIN belongs to a different role.',
  name_mismatch: 'That PIN belongs to another user.', no_session: 'Your session expired. Log in again.', query_failed: 'Could not check the PIN (connection problem). Try again.',
};

// The person's own PIN, so the history can say for sure who approved or reopened.
export function PinDialog({ title, text, confirmLabel = 'Confirm', user, onConfirm, onClose, skipCheck = false }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e?.preventDefault();
    setBusy(true); setError('');
    try {
      const result = skipCheck ? { ok: !!pin.trim(), reason: 'empty_pin' } : await validateUserPinDetailed({ name: user?.name, role: user?.role }, pin);
      if (!result.ok) { setError(PIN_ERRORS[result.reason] || 'Invalid PIN.'); return; }
      onConfirm();
    } finally { setBusy(false); }
  };
  return (
    <Shell>
      <form onSubmit={submit} className="p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="w-10 h-10 rounded-full bg-omega-pale flex items-center justify-center shrink-0"><Lock className="w-5 h-5 text-omega-orange" /></span>
            <div>
              <h3 className="text-lg font-bold text-omega-charcoal">{title}</h3>
              {text && <p className="text-sm text-omega-stone mt-1 whitespace-pre-wrap">{text}</p>}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 text-omega-stone"><X className="w-5 h-5" /></button>
        </div>
        <input type="password" inputMode="numeric" autoComplete="off" autoFocus value={pin} onChange={(e) => { setPin(e.target.value); setError(''); }}
          placeholder={`${user?.name || 'Your'} PIN`} className="mt-4 w-full h-12 rounded-lg border border-gray-300 px-3 text-base tracking-widest" />
        {error && <p className="mt-2 text-sm font-semibold text-red-600">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-11 px-4 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal">Cancel</button>
          <button type="submit" disabled={busy} className="h-11 px-4 rounded-lg bg-omega-orange text-white text-sm font-bold disabled:opacity-60">{busy ? 'Checking…' : confirmLabel}</button>
        </div>
      </form>
    </Shell>
  );
}

export function HistoryDialog({ entries, loading, error, onClose }) {
  return (
    <Shell>
      <div className="p-6">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold text-omega-charcoal">History</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 text-omega-stone"><X className="w-5 h-5" /></button>
        </div>
        <p className="text-sm text-omega-stone mt-1">Who changed or approved this scope, newest first.</p>
        {loading && <div className="py-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-omega-stone" /></div>}
        {error && <p className="mt-4 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">{error}</p>}
        <ul className="mt-4 space-y-2">
          {(entries || []).map((e) => {
            const cost = e.usage?.calls?.length ? sumUsage(e.usage.calls) : null;
            return (
              <li key={e.id} className={`rounded-xl border p-3 ${e.action === 'approved' ? 'border-emerald-200 bg-emerald-50' : 'border-gray-200'}`}>
                <div className="text-sm font-semibold text-omega-charcoal">{trailLine(e)}</div>
                {e.summary && <div className="text-sm text-omega-slate mt-1 whitespace-pre-wrap">{e.summary}</div>}
                {cost && <div className="text-xs text-omega-stone mt-1">AI cost of this action: ${cost.usd.toFixed(2)} ({cost.calls} request{cost.calls > 1 ? 's' : ''})</div>}
              </li>
            );
          })}
          {!loading && !error && !entries?.length && <li className="text-sm text-omega-stone">Nothing recorded yet.</li>}
        </ul>
      </div>
    </Shell>
  );
}

// One open question: quick options, a free answer, or "don't know yet".
export function QuestionCard({ q, value, onChange, tradeNames, areaNames }) {
  const v = value || {};
  return (
    <div className={`rounded-xl border p-3 ${q.blocker ? 'border-red-200 bg-red-50/50' : 'border-gray-200 bg-white'}`}>
      <div className="flex items-start gap-2">
        <NeedsYou className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-omega-charcoal">{q.text}</p>
          {q.why && <p className="text-xs text-omega-slate mt-0.5">{q.why}</p>}
          {(tradeNames?.length > 0 || areaNames?.length > 0) && (
            <p className="text-[11px] text-omega-stone mt-1">Affects: {[...(areaNames || []), ...(tradeNames || [])].join(' · ')}</p>
          )}
          {q.options?.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {q.options.map((o) => (
                <button key={o} type="button" onClick={() => onChange({ answer: o, skipped: false })}
                  className={`min-h-[40px] px-3 py-1.5 rounded-lg border text-sm text-left ${v.answer === o && !v.skipped ? 'border-omega-orange bg-omega-pale font-semibold text-omega-charcoal' : 'border-gray-300 bg-white text-omega-slate'}`}>{o}</button>
              ))}
            </div>
          )}
          <textarea rows={1} value={v.skipped ? '' : (v.answer || '')} onChange={(e) => onChange({ answer: e.target.value, skipped: false })}
            placeholder="Type the answer (any language)" className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-base bg-white" />
          <label className="mt-1.5 inline-flex items-center gap-2 text-sm text-omega-slate">
            <input type="checkbox" checked={!!v.skipped} onChange={(e) => onChange({ answer: '', skipped: e.target.checked })} className="w-4 h-4" />
            Don't know yet. Leave it on the sheet as something the sub must ask Omega.
          </label>
        </div>
      </div>
    </div>
  );
}

export function HelpHint({ children }) {
  return <p className="flex items-start gap-1.5 text-xs text-omega-stone"><HelpCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /><span>{children}</span></p>;
}
