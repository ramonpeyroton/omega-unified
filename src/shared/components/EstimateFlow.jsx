import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Check, Send, FileText, Lock, Info, MessageSquare, X, Clock, CheckCircle2, AlertTriangle, RotateCw, PartyPopper, Plus, Pencil } from 'lucide-react';
import { validateUserPinDetailed } from '../lib/userPin';
import { supabase } from '../lib/supabase';
import { createEnvelope, getEnvelopeStatus, downloadSignedDocument, voidEnvelope } from '../lib/docusign';
import LoadingSpinner from './LoadingSpinner';
import Toast from './Toast';
import StatusBadge from './StatusBadge';
import ContractTemplate, { buildContractDocFromDom } from './Contract/ContractTemplate';
import InvoiceTemplate from './Contract/InvoiceTemplate';
import { ensureMilestonesForContract, ensureMilestonesForEstimate, ensureMilestonesForChangeOrder, markMilestoneReceived, effectiveStatus, sendPaymentReceipt, localDayISO, billEstimateDirect } from '../lib/finance';
import { priceMode, sectionMode, sectionPrice, estimateDiscount } from '../lib/estimatePricing';
import { logAudit } from '../lib/audit';
import { apiFetch } from '../lib/apiFetch.js';
import { notify } from '../lib/notifications';
import { clientEmailsText } from '../lib/clientEmails';
import { coItems, coPriceMode, coNumberLabel, coKind } from '../lib/changeOrders';

// Build-time flag toggling the DocuSign send button. We deliberately
// use VITE_DOCUSIGN_ENABLED (string '1') so Ramon can flip it on a
// single Vercel env var the day DocuSign is contracted, without us
// shipping a code change. The button stays visible-but-disabled in
// the meantime so Brenda can see what the future flow will look like.
const DOCUSIGN_CLIENT_ENABLED = import.meta.env?.VITE_DOCUSIGN_ENABLED === '1';

// Parse a free-text payment schedule out of estimate.customer_message.
// Attila/Brenda typically write blocks like:
//   "Payment Schedule:
//    Deposit - 50%
//    Upon Completion 50%"
// We split on newlines and commas, then for each chunk look for an
// "<optional label> <N>%" pattern. Returns an array shaped like the
// rest of the payment_plan UI expects:
//   [{ label, percent, amount, due_date }]
// Returns [] when the message doesn't look like a schedule so the
// caller can fall back to the default starter plan.
export function parsePlanFromMessage(message) {
  if (!message || typeof message !== 'string') return [];
  // Strip a leading "Payment Schedule:" header if present so it doesn't
  // get parsed as a row on its own.
  const cleaned = message.replace(/payment\s*schedule\s*:?/i, '');
  const chunks = cleaned
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const pct = /([\d]+(?:\.\d+)?)\s*%/;
  const out = [];
  for (const chunk of chunks) {
    const m = chunk.match(pct);
    if (!m) continue;
    const percent = Number(m[1]);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) continue;
    // Label = everything except the matched percent, minus connectors
    // like dashes/colons. Falls back to "Installment N" if empty.
    const label = chunk
      .replace(pct, '')
      .replace(/^\s*[-–:•]+\s*/, '')
      .replace(/\s*[-–:•]+\s*$/, '')
      .trim() || `Installment ${out.length + 1}`;
    out.push({ label, percent, amount: 0, due_date: '' });
  }
  // Sanity check — if the parsed plan doesn't add up close to 100%
  // (within 5 points either way), bail. Probably noise, not a plan.
  const total = out.reduce((s, r) => s + r.percent, 0);
  if (out.length === 0) return [];
  if (Math.abs(total - 100) > 5) return [];
  return out;
}

// Returns a stable string fingerprint of a payment plan so we can
// detect "do these plans differ?" with a simple === comparison.
// Compares the percent breakdown, not the dollar amounts (because
// amounts scale with the estimate total — only the percent split
// matters when deciding "is this plan structurally the same?").
function planFingerprint(plan) {
  if (!Array.isArray(plan) || plan.length === 0) return '__empty__';
  return plan.map((p) => `${Math.round((Number(p?.percent) || 0) * 100) / 100}`).join('/');
}

// Take a "source" payment plan (a list of { label, percent }) and
// re-derive its amounts against the given total. Used when Attila
// selects multiple estimates and we have to scale a single chosen
// plan to the combined total.
function scalePlanToTotal(plan, total) {
  if (!Array.isArray(plan) || plan.length === 0) return [];
  const t = Number(total) || 0;
  return plan.map((p) => {
    const pct = Number(p?.percent) || 0;
    return {
      label: p?.label || '',
      percent: pct,
      amount: Math.round((pct / 100) * t * 100) / 100,
      due_date: p?.due_date || '',
    };
  });
}

// Build a single virtual estimate from the rows the user picked,
// including the merged Schedule A sections, total, and a single
// payment plan scaled to the merged total. Returns an object shaped
// like a row from `estimates` so the rest of the flow can keep using
// `estimate.*` without caring whether one or many estimates feed it.
//
//   estimates:    all approved estimate rows for the job
//   pickedIds:    array of estimate.id the user has checked
//   planSourceId: id of the estimate whose payment_plan to scale.
//                 When omitted we use the LATEST picked estimate.
//
// The function is pure — no side effects, no state.
function buildPickedEstimate({ estimates, pickedIds, planSourceId }) {
  const list = (estimates || []).filter((e) => pickedIds?.includes?.(e.id));
  if (list.length === 0) {
    return { estimate: null, mergedTotal: 0, scaledPlan: [], plansDiffer: false, planFingerprints: [] };
  }

  const mergedSections = [];
  let mergedTotal = 0;
  list.forEach((e, idx) => {
    const numberTag = e.estimate_number ? `#${e.estimate_number}` : `Estimate ${idx + 1}`;
    const labelTag = e.option_label || e.bundle_label || numberTag;
    const total = Number(e.total_amount) || 0;
    mergedTotal += total;
    // Each merged section keeps its source estimate's price format so the
    // contract / invoice show prices exactly the way that estimate did,
    // even when estimates with different formats feed one contract.
    const mode = priceMode(e.display_mode);
    let pushed = false;
    if (Array.isArray(e.sections) && e.sections.length) {
      e.sections.forEach((s) => {
        mergedSections.push({
          title: list.length > 1 ? `[${labelTag}] ${s.title || ''}`.trim() : (s.title || ''),
          items: Array.isArray(s.items) ? s.items : [],
          price: sectionPrice(s, mode),
          price_mode: mode,
        });
        pushed = true;
      });
    }
    if (!pushed && Array.isArray(e.line_items) && e.line_items.length) {
      mergedSections.push({
        title: list.length > 1 ? `[${labelTag}] Description of Work` : 'Description of Work',
        items: e.line_items.map((li) => ({
          description: li.description || li.item || '',
          scope: li.scope || '',
          price: Number(li.price ?? li.total ?? li.unit_price ?? 0),
        })),
        price_mode: 'breakdown',
      });
      pushed = true;
    }
    if (!pushed) {
      mergedSections.push({
        title: list.length > 1 ? `[${labelTag}] Combined work` : 'Combined work',
        items: [{
          description: e.estimate_number ? `Estimate #${e.estimate_number}` : `Estimate ${idx + 1}`,
          scope: e.header_description || e.customer_message || '',
          price: total,
        }],
        price: total,
        price_mode: mode === 'single' ? 'single' : 'breakdown',
      });
    }
  });

  // Detect "different payment plans" so the parent can pop a modal.
  // Empty / missing plans count as their own bucket — when one estimate
  // has a plan and the other doesn't, that's still "differs".
  const planFingerprints = list.map((e) => planFingerprint(e.payment_plan));
  const plansDiffer = list.length > 1 && new Set(planFingerprints).size > 1;

  // Pick the source plan. Priority:
  //   1. The estimate explicitly chosen via planSourceId (from the modal).
  //   2. The most-recent picked estimate's plan.
  //   3. Default 30/30/30/10.
  const sourceEst = list.find((e) => e.id === planSourceId) || list[list.length - 1];
  const sourcePlan = Array.isArray(sourceEst?.payment_plan) && sourceEst.payment_plan.length > 0
    ? sourceEst.payment_plan
    : DEFAULT_PAYMENT_PLAN_TEMPLATE;
  const scaledPlan = scalePlanToTotal(sourcePlan, mergedTotal);

  // Use the latest picked estimate as the "carrier" — the id/number we
  // keep so DB writes (mark approved, etc.) still target a real row.
  const carrier = list[list.length - 1];
  // Each picked estimate's discount (migration 090) becomes a line above
  // the contract total. total_amount is already after them.
  const discounts = list.map((e, idx) => {
    const d = estimateDiscount(e);
    if (!d) return null;
    const tag = e.option_label || e.bundle_label || (e.estimate_number ? `#${e.estimate_number}` : `Estimate ${idx + 1}`);
    return { label: list.length > 1 ? `${d.label} — ${tag}` : d.label, amount: d.amount };
  }).filter(Boolean);
  const estimate = {
    ...carrier,
    // The merged sections have no single discount — the lines are in `discounts`.
    discount_type: null,
    discount_value: null,
    discount_label: null,
    discounts,
    sections: mergedSections,
    total_amount: mergedTotal,
    payment_plan: scaledPlan,
    picked_estimate_ids: list.map((e) => e.id),
    picked_count: list.length,
  };

  return { estimate, mergedTotal, scaledPlan, plansDiffer, planFingerprints };
}

// Stable default for new payment plans — moved to module scope so
// buildPickedEstimate can reach it without depending on component state.
const DEFAULT_PAYMENT_PLAN_TEMPLATE = [
  { label: 'Deposit',         percent: 30 },
  { label: 'Upon start',      percent: 30 },
  { label: 'After painting',  percent: 30 },
  { label: 'Upon completion', percent: 10 },
];

const STEPS = [
  { id: 1, label: 'Review Estimate' },
  { id: 2, label: 'Select Estimates' },
  { id: 3, label: 'Generate Contract' },
  { id: 4, label: 'Awaiting Signature' },
  { id: 5, label: 'Invoice & Deposit' },
];

// Permissions matrix
function permsFor(role) {
  switch (role) {
    case 'sales':
    case 'salesperson': // legacy alias
      return {
        canEditEstimate: true,
        canEditPaymentPlan: true,
        canSendContract: true,     // full sales-cycle access
        canSendInvoice: true,
      };
    case 'operations':
      return {
        canEditEstimate: true,
        canEditPaymentPlan: true,
        canSendContract: true,
        canSendInvoice: true,
      };
    case 'owner':
      return {
        canEditEstimate: true,
        canEditPaymentPlan: true,
        canSendContract: true,
        canSendInvoice: true,
      };
    default:
      return { canEditEstimate: false, canEditPaymentPlan: false, canSendContract: false, canSendInvoice: false };
  }
}

// skipContract: Step 5 of a job billed without a contract in the app — the
// contract steps (3–4) show as skipped, not done.
function Stepper({ current, skipContract = false }) {
  const skipped = (id) => skipContract && (id === 3 || id === 4);
  return (
    <>
      {/* Mobile stepper — compact progress bar */}
      <div className="sm:hidden bg-white rounded-xl border border-gray-200 px-4 py-3">
        <div className="flex items-center gap-3 mb-2.5">
          <div className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold bg-omega-orange text-white border-2 border-omega-orange flex-shrink-0">
            {current}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-[10px] text-omega-stone uppercase tracking-wider">Step {current} of {STEPS.length}</p>
            <p className="text-sm font-bold text-omega-charcoal leading-tight">{STEPS[current - 1]?.label}</p>
          </div>
          {current < STEPS.length && (
            <p className="text-[10px] text-omega-stone text-right flex-shrink-0">
              Next:<br /><span className="font-semibold text-omega-charcoal">{STEPS[current]?.label}</span>
            </p>
          )}
        </div>
        <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
          <div
            className="h-full bg-omega-orange rounded-full transition-all duration-300"
            style={{ width: `${((current - 1) / (STEPS.length - 1)) * 100}%` }}
          />
        </div>
      </div>

      {/* Desktop stepper — full horizontal */}
      <div className="hidden sm:flex items-center justify-between gap-2 p-4 bg-white rounded-xl border border-gray-200">
        {STEPS.map((s, i) => (
          <div key={s.id} className="flex-1 flex items-center gap-2">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold border-2 ${
              skipped(s.id) ? 'bg-gray-100 text-omega-stone border-gray-300' :
              current > s.id ? 'bg-omega-success text-white border-omega-success' :
              current === s.id ? 'bg-omega-orange text-white border-omega-orange' :
              'bg-white text-omega-stone border-gray-300'
            }`}>
              {skipped(s.id) ? '—' : current > s.id ? <Check className="w-4 h-4" /> : s.id}
            </div>
            <p className={`text-xs font-semibold whitespace-nowrap ${current === s.id ? 'text-omega-charcoal' : 'text-omega-stone'} ${skipped(s.id) ? 'line-through' : ''}`}
              title={skipped(s.id) ? 'Skipped — no contract in the app' : undefined}>{s.label}</p>
            {i < STEPS.length - 1 && <div className={`flex-1 h-0.5 ${current > s.id ? 'bg-omega-success' : 'bg-gray-200'}`} />}
          </div>
        ))}
      </div>
    </>
  );
}

export default function EstimateFlow({ job, user, onBack }) {
  const navigate = useNavigate();
  const perms = permsFor(user?.role);
  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  // "Check Signature Status" travado enquanto consulta o DocuSign. O ref
  // segura cliques no mesmo instante, antes de a tela re-renderizar.
  const [checkingStatus, setCheckingStatus] = useState(false);
  const checkingStatusRef = useRef(false);
  const [toast, setToast] = useState(null);

  const [estimate, setEstimate] = useState(null);
  const [contract, setContract] = useState(null);
  const [paymentPlan, setPaymentPlan] = useState([]);
  const [showChangeModal, setShowChangeModal] = useState(false);
  const [changeText, setChangeText] = useState('');
  const [showManualAdvanceModal, setShowManualAdvanceModal] = useState(false);

  // Step 2 (Estimate Picker) — replaces the old Payment Plan editor.
  // Attila selects WHICH approved/signed estimates feed the contract;
  // the math is derived from those rows. Picker is always shown so we
  // get an explicit confirmation, even when there's only one estimate.
  const [approvedEstimates, setApprovedEstimates] = useState([]); // list of estimate rows shown in the picker
  // Approved estimates billed without a contract (estimates.bill_direct,
  // migration 089) — collected in Finance, never offered for a contract.
  const [directEstimates, setDirectEstimates] = useState([]);
  const [pickedEstimateIds, setPickedEstimateIds] = useState([]); // currently checked
  const [planSourceEstimateId, setPlanSourceEstimateId] = useState(null); // when plans differ, which plan to use
  const [showPlanChooserModal, setShowPlanChooserModal] = useState(false);
  const [showPickerConfirm, setShowPickerConfirm] = useState(false);

  // Step 5 — per-milestone invoicing.
  const [milestones, setMilestones] = useState([]);
  // Step 5 also bills the approved estimates sold WITHOUT a contract
  // (bill_direct): one block per estimate, [{ estimate, milestones }].
  const [directBlocks, setDirectBlocks] = useState([]);
  // Approved estimates that are in no contract and not billed yet — Step 5
  // offers to bill them here (e.g. a second estimate signed after the
  // contract, like Brissat's OM-2127).
  const [unbilledEstimates, setUnbilledEstimates] = useState([]);
  // Signed change orders / Survey & Plans agreements of the job — their
  // installments are invoiced in Step 5 too: [{ co, milestones }].
  const [signedCos, setSignedCos] = useState([]);
  const [coBlocks, setCoBlocks] = useState([]);
  const [loadingMilestones, setLoadingMilestones] = useState(false);
  const [sendingMilestoneId, setSendingMilestoneId] = useState(null);
  const [confirmResendId, setConfirmResendId] = useState(null);
  // "Mark received" confirmation: { milestone, amount } or null.
  const [markReceivedFor, setMarkReceivedFor] = useState(null);
  const [emailReceipt, setEmailReceipt] = useState(true);
  const [markingReceived, setMarkingReceived] = useState(false);
  const [companySettings, setCompanySettings] = useState(null);
  // Off-screen InvoiceTemplate rendered into this ref while we run html2pdf.
  const invoiceRef = useRef(null);
  const [pendingInvoiceMilestone, setPendingInvoiceMilestone] = useState(null);

  useEffect(() => { loadData(); /* eslint-disable-next-line */ }, [job?.id]);

  async function loadData() {
    setLoading(true);
    try {
      // ─── 1. Pull all non-rejected estimates for the job ─────────
      // We pull EVERY non-rejected estimate (draft/sent/approved/signed/
      // changes_requested). The picker UI later filters to show only
      // the ones that have been approved/signed by the customer — the
      // others stay loaded so Step 1 can still surface the latest one.
      const { data: allEstimates } = await supabase
        .from('estimates')
        .select('*')
        .eq('job_id', job.id)
        .neq('status', 'rejected')
        .order('created_at', { ascending: true });
      const list = allEstimates || [];
      // Picker source — only show estimates the client has approved
      // or signed. These are the candidates Attila can include in a
      // contract. Drafts and sent-but-not-yet-approved stay off the
      // picker so they don't pollute the math.
      const isApproved = (e) => e.status === 'approved' || e.status === 'signed' || e.signed_at;
      const approved = list.filter((e) => isApproved(e) && !e.bill_direct);
      const directList = list.filter((e) => isApproved(e) && e.bill_direct);
      setApprovedEstimates(approved);
      setDirectEstimates(directList);
      const { data: coRows } = await supabase
        .from('change_orders').select('*').eq('job_id', job.id).eq('status', 'signed')
        .order('created_at', { ascending: true });
      const cos = coRows || [];
      setSignedCos(cos);

      // ─── 2. Load the existing contract (if any) ─────────────────
      const { data: rawCtr } = await supabase
        .from('contracts').select('*').eq('job_id', job.id)
        // A deactivated contract (status 'void' — e.g. the deal was closed
        // verbally and billed directly) no longer drives the flow.
        .or('status.is.null,status.neq.void')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      let ctr = rawCtr;
      setContract(ctr || null);

      // ─── 3. Decide which estimates are PICKED ────────────────────
      // Priority:
      //   a) Contract has `estimate_ids` (new column from migration 060)
      //   b) Contract has legacy `estimate_id` (single) — wrap as [id]
      //   c) The most recent approved estimate (sensible default)
      // The picker UI lets Attila change this selection at Step 2.
      let pickedIds = [];
      if (Array.isArray(ctr?.estimate_ids) && ctr.estimate_ids.length > 0) {
        pickedIds = ctr.estimate_ids.filter((id) => approved.some((e) => e.id === id));
      } else if (ctr?.estimate_id) {
        pickedIds = approved.some((e) => e.id === ctr.estimate_id) ? [ctr.estimate_id] : [];
      }
      if (pickedIds.length === 0 && approved.length > 0) {
        pickedIds = [approved[approved.length - 1].id];
      }

      // ─── 3a. Legacy multi-merge auto-expand ─────────────────────
      // When the contract row has a stored total that doesn't match the
      // sum of currently picked estimates (typical for legacy contracts
      // created BEFORE migration 060), try to find a subset of approved
      // estimates whose totals sum to the contract total. We prefer the
      // simplest answer first: ALL approved estimates. If that matches,
      // use it. This rescues Yulia's case (contract $37,400 with
      // legacy estimate_id pointing to a single $18,200 row, while two
      // approved estimates sum to $37,400).
      if (ctr && ctr.total_amount && approved.length > 1) {
        const target = Number(ctr.total_amount) || 0;
        const currentSum = approved
          .filter((e) => pickedIds.includes(e.id))
          .reduce((s, e) => s + (Number(e.total_amount) || 0), 0);
        if (Math.abs(currentSum - target) > 1) {
          const allSum = approved.reduce((s, e) => s + (Number(e.total_amount) || 0), 0);
          if (Math.abs(allSum - target) <= 1) {
            pickedIds = approved.map((e) => e.id);
          }
          // If "all" still doesn't match, we leave pickedIds as-is and let
          // the math chip flag it red so Attila knows something's off.
        }
      }
      setPickedEstimateIds(pickedIds);

      // Choose default plan source — the most recent of the picked
      // estimates. The plan-chooser modal in the picker UI lets Attila
      // override this when the picked estimates have different plans.
      const defaultPlanSource = pickedIds.length > 0 ? pickedIds[pickedIds.length - 1] : null;
      setPlanSourceEstimateId(defaultPlanSource);

      // ─── 4. Build the merged virtual estimate ────────────────────
      const { estimate: pickedEstimate, scaledPlan } = buildPickedEstimate({
        estimates: approved,
        pickedIds,
        planSourceId: defaultPlanSource,
      });

      // If the picker produced nothing (no approved estimates yet),
      // fall back to the most recent estimate of any status so Step 1
      // still has something to render.
      const est = pickedEstimate || (list.length ? list[list.length - 1] : null);
      setEstimate(est);

      // ─── 5. Payment plan in state ────────────────────────────────
      // Priority: scaled plan from picker → estimate.payment_plan →
      // contract.payment_plan → parse customer_message → empty.
      if (Array.isArray(scaledPlan) && scaledPlan.length > 0) {
        setPaymentPlan(scaledPlan);
      } else if (Array.isArray(est?.payment_plan) && est.payment_plan.length > 0) {
        setPaymentPlan(est.payment_plan);
      } else if (Array.isArray(ctr?.payment_plan) && ctr.payment_plan.length > 0) {
        setPaymentPlan(ctr.payment_plan);
      } else {
        const parsed = parsePlanFromMessage(est?.customer_message);
        if (parsed.length > 0) setPaymentPlan(parsed);
      }

      // ─── 6. Step routing ─────────────────────────────────────────
      // signed contract  → step 5 (Invoice & Deposit)
      // sent  contract   → step 4 (Awaiting Signature)
      // draft contract   → step 3 (Generate Contract)
      // approved estimate → step 2 (Select Estimates) — skips Step 1
      // anything else    → step 1 (Review Estimate)
      // No contract in the app, nothing left to put in one, but estimates
      // billed without a contract (contract closed outside the app, e.g.
      // Jim Parisi) → straight to step 5 with only their installments.
      // Nothing is created or sent here: the contract steps are skipped.
      const noContractBilling = !ctr && approved.length === 0 && (directList.length > 0 || cos.length > 0);
      if (ctr?.signed_at) setStep(5);
      else if (ctr?.status === 'sent' || ctr?.docusign_envelope_id) setStep(4);
      else if (ctr) setStep(3);
      else if (noContractBilling) setStep(5);
      else if (est?.approved_at || est?.signed_at || est?.status === 'approved' || est?.status === 'signed') setStep(2);
      else setStep(1);

      // Step 5 prep — milestones + company info, only if signed. Plus the
      // estimates billed without a contract, the signed change orders, and
      // the approved estimates that ended up in no contract at all
      // (offered for billing here).
      if (noContractBilling) {
        setMilestones([]);
        await loadInvoiceBlocks(directList, cos);
        setUnbilledEstimates([]);
      } else if (ctr?.signed_at) {
        await loadMilestonesAndCompany(ctr);
        await loadInvoiceBlocks(directList, cos);
        const { data: allCtrs } = await supabase
          .from('contracts').select('estimate_id, estimate_ids').eq('job_id', job.id)
          .or('status.is.null,status.neq.void');
        const inContract = new Set(pickedIds);
        (allCtrs || []).forEach((c) => {
          (Array.isArray(c.estimate_ids) ? c.estimate_ids : []).forEach((id) => inContract.add(id));
          if (c.estimate_id) inContract.add(c.estimate_id);
        });
        setUnbilledEstimates(approved.filter((e) => !inContract.has(e.id)));
      } else {
        setDirectBlocks([]);
        setCoBlocks([]);
        setUnbilledEstimates([]);
      }

      // Pipeline promotion when the user first opens an existing estimate.
      if (est && (!job.pipeline_status || job.pipeline_status === 'new_lead')) {
        await setJobPipeline('estimate_draft');
      }

      // Informational toast when the contract is rendering off a
      // multi-estimate selection — keeps the seller aware of the merge.
      if (pickedIds.length > 1) {
        setToast({
          type: 'info',
          message: `${pickedIds.length} estimates feed this contract — total $${(pickedEstimate?.total_amount || 0).toLocaleString()}.`,
        });
      }
    } catch (err) {
      setToast({ type: 'error', message: 'Failed to load estimate data' });
    } finally {
      setLoading(false);
    }
  }

  // Re-derive merged estimate + plan whenever the user changes the
  // picker selection. Pure UI state — no DB writes; the contract gets
  // updated on the explicit "Continue to Contract" click in Step 2.
  function rebuildFromPicked(nextPickedIds, nextPlanSourceId) {
    const sourceId = nextPlanSourceId !== undefined ? nextPlanSourceId : planSourceEstimateId;
    const { estimate: pickedEstimate, scaledPlan } = buildPickedEstimate({
      estimates: approvedEstimates,
      pickedIds: nextPickedIds,
      planSourceId: sourceId,
    });
    setEstimate(pickedEstimate);
    setPaymentPlan(scaledPlan || []);
  }

  // ─── Step 5 helpers ──────────────────────────────────────────────
  // Materializes payment_milestones from contract.payment_plan if they
  // don't exist yet (idempotent) and reloads the rows + the company
  // info used by the InvoiceTemplate.
  async function loadMilestonesAndCompany(ctr) {
    if (!ctr?.id) return;
    setLoadingMilestones(true);
    try {
      try { await ensureMilestonesForContract(ctr); } catch { /* non-fatal */ }
      const [{ data: ms }, { data: comp }] = await Promise.all([
        supabase.from('payment_milestones').select('*').eq('contract_id', ctr.id).order('order_idx', { ascending: true }),
        supabase.from('company_settings').select('*').order('updated_at', { ascending: false }).limit(1).maybeSingle(),
      ]);
      setMilestones(ms || []);
      setCompanySettings(comp || null);
    } finally {
      setLoadingMilestones(false);
    }
  }

  // Installments of the estimates billed without a contract, one block per
  // estimate. Materializes missing rows first (idempotent).
  async function loadDirectBlocks(directList) {
    const ests = directList || [];
    if (!ests.length) { setDirectBlocks([]); return []; }
    await Promise.all(ests.map((e) => ensureMilestonesForEstimate(e).catch(() => null)));
    const { data } = await supabase
      .from('payment_milestones').select('*')
      .in('estimate_id', ests.map((e) => e.id))
      .order('order_idx', { ascending: true });
    const blocks = ests.map((e) => ({ estimate: e, milestones: (data || []).filter((m) => m.estimate_id === e.id) }));
    setDirectBlocks(blocks);
    return blocks;
  }

  // Installments of the signed change orders / Survey & Plans agreements,
  // one block each. Same idempotent materialization as Finance.
  async function loadCoBlocks(coList) {
    const list = coList || [];
    if (!list.length) { setCoBlocks([]); return []; }
    await Promise.all(list.map((c) => ensureMilestonesForChangeOrder(c).catch(() => null)));
    const { data } = await supabase
      .from('payment_milestones').select('*')
      .in('change_order_id', list.map((c) => c.id))
      .order('order_idx', { ascending: true });
    const blocks = list.map((c) => ({ co: c, milestones: (data || []).filter((m) => m.change_order_id === c.id) }));
    setCoBlocks(blocks);
    return blocks;
  }

  // Everything Step 5 invoices besides the contract (+ the company info the
  // invoice PDF needs, also when there is no contract). Read-only on the
  // client side: loading never sends anything.
  async function loadInvoiceBlocks(directList, coList) {
    const [{ data: comp }] = await Promise.all([
      supabase.from('company_settings').select('*').order('updated_at', { ascending: false }).limit(1).maybeSingle(),
      loadDirectBlocks(directList),
      loadCoBlocks(coList),
    ]);
    setCompanySettings(comp || null);
  }

  // Step 2 → Step 5 for the estimates billed without a contract (the
  // picker still has estimates waiting for a contract).
  async function openDirectInvoices() {
    setStep(5);
    setLoadingMilestones(true);
    try { await loadInvoiceBlocks(directEstimates, signedCos); } finally { setLoadingMilestones(false); }
  }

  async function refreshMilestones() {
    let contractRows = [];
    if (contract?.id) {
      const { data } = await supabase
        .from('payment_milestones')
        .select('*')
        .eq('contract_id', contract.id)
        .order('order_idx', { ascending: true });
      contractRows = data || [];
      setMilestones(contractRows);
    }
    const blocks = await loadDirectBlocks(directBlocks.map((b) => b.estimate));
    const cos = await loadCoBlocks(coBlocks.map((b) => b.co));
    const next = [...contractRows, ...blocks.flatMap((b) => b.milestones), ...cos.flatMap((b) => b.milestones)];
    // If everything has been received (contract + estimates billed without
    // a contract + change orders) → flag the job as completed and notify
    // the team (internal only). Idempotent on `pipeline_status` so a
    // Brenda mistake-then-undo doesn't spam.
    const allPaid = next.length > 0 && next.every((m) => m.status === 'paid');
    if (allPaid && job.pipeline_status !== 'completed') {
      try {
        await supabase.from('jobs').update({ pipeline_status: 'completed' }).eq('id', job.id);
        logAudit({ user, action: 'pipeline.complete', entityType: 'job', entityId: job.id, details: { reason: 'all_milestones_paid' } });
        notify({ recipientRole: 'owner',      title: 'Job completed', message: `${job.client_name || 'Client'} — all installments received.`, type: 'finance', jobId: job.id });
        notify({ recipientRole: 'operations', title: 'Job completed', message: `${job.client_name || 'Client'} — final installment received.`, type: 'finance', jobId: job.id });
        notify({ recipientRole: 'sales',      title: 'Job completed', message: `${job.client_name || 'Your client'} — project closed and fully paid. 🎉`, type: 'finance', jobId: job.id });
      } catch { /* non-fatal */ }
    }
  }

  async function updateMilestoneDueDate(milestoneId, due_date) {
    try {
      const { error } = await supabase
        .from('payment_milestones')
        .update({ due_date: due_date || null, updated_at: new Date().toISOString() })
        .eq('id', milestoneId);
      if (error) throw error;
      const patch = (m) => (m.id === milestoneId ? { ...m, due_date: due_date || null } : m);
      setMilestones((prev) => prev.map(patch));
      setDirectBlocks((prev) => prev.map((b) => ({ ...b, milestones: b.milestones.map(patch) })));
      setCoBlocks((prev) => prev.map((b) => ({ ...b, milestones: b.milestones.map(patch) })));
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not save due date' });
    }
  }

  // Lazy-load html2pdf from CDN — same approach as ContractTemplate.
  async function loadHtml2Pdf() {
    if (window.html2pdf) return window.html2pdf;
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
      s.onload = () => resolve(window.html2pdf);
      s.onerror = () => reject(new Error('Could not load html2pdf.js from CDN'));
      document.head.appendChild(s);
    });
  }

  async function generateInvoicePdfBlob(milestone) {
    setPendingInvoiceMilestone(milestone);
    // Two animation frames + a small grace period so React commits the
    // hidden render and the browser settles layout before html2pdf
    // measures it. Same pattern as resendTestEnvelope.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 80));

    const node = invoiceRef.current;
    if (!node) {
      setPendingInvoiceMilestone(null);
      throw new Error('Invoice template did not mount — try again in a second.');
    }
    const html2pdf = await loadHtml2Pdf();
    const blob = await html2pdf()
      .set({
        // Horizontal margin is 0: the InvoiceTemplate is full letter width
        // and provides its own side padding, so the right edge never clips.
        margin: [0.5, 0, 0.6, 0],
        image: { type: 'jpeg', quality: 0.95 },
        html2canvas: { scale: 2, useCORS: true, letterRendering: true, backgroundColor: '#ffffff' },
        jsPDF: { unit: 'in', format: 'letter', orientation: 'portrait' },
      })
      .from(node)
      .outputPdf('blob');

    setPendingInvoiceMilestone(null);
    return blob;
  }

  async function handleSendMilestoneInvoice(milestone, isResend = false) {
    if (!perms.canSendInvoice) {
      setToast({ type: 'warning', message: 'Only Operations or Owner can send invoices' });
      return;
    }
    if (!job.client_email) {
      setToast({ type: 'error', message: 'Client has no email on file — add one in the job card.' });
      return;
    }
    if (!milestone.due_date && !isResend) {
      setToast({ type: 'warning', message: 'Set a due date for this installment first.' });
      return;
    }
    setSendingMilestoneId(milestone.id);
    try {
      const blob = await generateInvoicePdfBlob(milestone);
      const safeClient = (job.client_name || 'client').replace(/[^a-zA-Z0-9-]/g, '_').slice(0, 40);
      const safeLabel  = (milestone.label || `installment-${milestone.order_idx + 1}`).replace(/[^a-zA-Z0-9-]/g, '_').slice(0, 30);
      const filename   = `invoice-${safeClient}-${safeLabel}-${Date.now()}.pdf`;
      const path       = `${job.id}/invoices/${filename}`;

      const { error: upErr } = await supabase.storage
        .from('job-documents')
        .upload(path, blob, { upsert: true, contentType: 'application/pdf' });
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from('job-documents').getPublicUrl(path);
      const pdfUrl = pub?.publicUrl;
      if (!pdfUrl) throw new Error('Could not get public URL for the uploaded invoice.');

      // job_documents row only on first send so we don't pile up
      // duplicates on every resend.
      let docId = milestone.invoice_doc_id || null;
      if (!docId) {
        const { data: doc, error: docErr } = await supabase
          .from('job_documents')
          .insert([{
            job_id: job.id,
            folder: 'invoices',
            title: `Invoice — ${milestone.label || `Installment ${milestone.order_idx + 1}`}`,
            photo_url: pdfUrl,
            uploaded_by: user?.name || null,
          }])
          .select().single();
        if (docErr) throw docErr;
        docId = doc.id;
      }

      const r = await apiFetch('/api/send-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Omega-Role': user?.role || '',
          'X-Omega-User': user?.name || '',
        },
        body: JSON.stringify({ milestoneId: milestone.id, pdfUrl, docId, isResend }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data?.ok) throw new Error(data?.error || `Send failed (HTTP ${r.status})`);

      logAudit({
        user,
        action: isResend ? 'invoice.resent' : 'invoice.sent',
        entityType: 'payment_milestone',
        entityId: milestone.id,
        details: { jobId: job.id, milestoneLabel: milestone.label, amount: milestone.due_amount, docId },
      });
      setToast({ type: 'success', message: isResend ? 'Invoice re-sent to client' : 'Invoice sent to client' });
      await refreshMilestones();
      setConfirmResendId(null);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to send invoice' });
    } finally {
      setSendingMilestoneId(null);
    }
  }

  // "Mark received" asks first (it used to be a single click), with the
  // "Email receipt to client" box ticked by default.
  function handleMarkMilestoneReceived(milestone) {
    if (!perms.canSendInvoice) {
      setToast({ type: 'warning', message: 'Only Operations or Owner can mark received' });
      return;
    }
    const remaining = Number(milestone.due_amount || 0) - Number(milestone.received_amount || 0);
    if (remaining <= 0) return;
    setEmailReceipt(!!job.client_email);
    setMarkReceivedFor({ milestone, amount: remaining });
  }

  async function confirmMarkReceived() {
    if (!markReceivedFor || markingReceived) return;
    const { milestone, amount } = markReceivedFor;
    setMarkingReceived(true);
    try {
      await markMilestoneReceived(milestone.id, {
        amount,
        date: new Date().toISOString(),
        user,
      });
      let message = 'Marked as received';
      let type = 'success';
      if (emailReceipt && job.client_email) {
        // The payment is saved either way — a failed email only warns.
        try {
          await sendPaymentReceipt({ milestoneId: milestone.id, amount, receivedOn: localDayISO(), user });
          message = `Marked as received · receipt emailed to ${clientEmailsText(job)}`;
        } catch (mailErr) {
          type = 'warning';
          message = `Marked as received, but the receipt email failed: ${mailErr.message || mailErr}`;
        }
      }
      setToast({ type, message });
      setMarkReceivedFor(null);
      await refreshMilestones();
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not mark as received' });
    } finally {
      setMarkingReceived(false);
    }
  }

  // "Bill without a contract" — from the Step 2 picker, or from Step 5 for
  // an approved estimate that ended up in no contract. The estimate's own
  // payment plan becomes its installments (Step 5 + Finance → Clients).
  async function handleBillDirect(e) {
    const tag = e.estimate_number ? `OM-${e.estimate_number}` : 'this estimate';
    if (!confirm(`Bill ${tag} ($${Number(e.total_amount || 0).toLocaleString()}) without a contract?\n\nIts payment plan becomes installments you can invoice here (also in Finance → Clients), and it won't be offered for a contract.`)) return;
    setSaving(true);
    try {
      await billEstimateDirect(e, user);
      setToast({ type: 'success', message: `${tag} is billed without a contract — its installments are ready to invoice.` });
      await loadData();
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not bill it without a contract' });
    } finally {
      setSaving(false);
    }
  }

  // Single helper for pipeline_status writes. Keeps the state machine
  // transitions in one place and audits each promotion.
  async function setJobPipeline(next) {
    try {
      await supabase.from('jobs').update({ pipeline_status: next }).eq('id', job.id);
      logAudit({ user, action: 'pipeline.transition', entityType: 'job', entityId: job.id, details: { to: next } });
    } catch { /* non-fatal */ }
  }

  // Same email the builder's "Save & Send" uses (api/send-estimate) —
  // the client gets the link to the estimate again.
  async function sendEstimateToClient() {
    if (!perms.canEditEstimate) { setToast({ type: 'warning', message: 'Only Operations or Owner can send the estimate' }); return; }
    if (!estimate) { setToast({ type: 'error', message: 'No estimate to send' }); return; }
    if (!job.client_email) { setToast({ type: 'error', message: 'Client has no email on file. Add it under Details first.' }); return; }
    const again = estimate.status === 'sent' || !!estimate.sent_at;
    if (!confirm(`${again ? 'Resend' : 'Send'} the estimate to ${clientEmailsText(job)}?`)) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/send-estimate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-omega-role': user?.role || '',
          'x-omega-user': user?.name || '',
        },
        body: JSON.stringify({ estimateId: estimate.id }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      const { data } = await supabase.from('estimates').select('*').eq('id', estimate.id).maybeSingle();
      if (data) setEstimate(data);
      await setJobPipeline('estimate_sent');
      logAudit({ user, action: again ? 'estimate.resend' : 'estimate.send', entityType: 'estimate', entityId: estimate.id, details: { to: clientEmailsText(job), from: 'estimate_flow' } });
      setToast({ type: 'success', message: `Estimate ${again ? 're' : ''}sent to ${clientEmailsText(job)}` });
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to send estimate' });
    } finally {
      setSaving(false);
    }
  }

  async function approveEstimate() {
    if (!perms.canEditEstimate) return;
    if (!estimate) { setToast({ type: 'error', message: 'No estimate to approve' }); return; }
    if (!confirm('Mark this estimate as approved by the client? It becomes view-only.')) return;
    setSaving(true);
    const { data, error } = await supabase
      .from('estimates')
      .update({ status: 'approved', approved_at: new Date().toISOString(), approved_by: user?.name || null })
      .eq('id', estimate.id)
      .select().single();
    setSaving(false);
    if (error) { setToast({ type: 'error', message: error.message }); return; }
    setEstimate(data);
    // Client accepted the estimate → promote job to estimate_approved.
    await setJobPipeline('estimate_approved');
    logAudit({ user, action: 'estimate.approve', entityType: 'estimate', entityId: data.id, details: { job_id: job.id, total: data.total_amount } });
    notify({ recipientRole: 'operations', title: 'Estimate approved', message: `${job.client_name || 'A client'} approved the estimate for ${job.service || 'their project'}.`, type: 'estimate', jobId: job.id });
    notify({ recipientRole: 'owner', title: 'Estimate approved', message: `${job.client_name || 'Client'}: $${Number(data.total_amount || 0).toLocaleString()}`, type: 'estimate', jobId: job.id });
    notify({ recipientRole: 'sales', title: 'Estimate approved', message: `${job.client_name || 'Your client'} approved the estimate — $${Number(data.total_amount || 0).toLocaleString()}. Operations will follow up with the contract.`, type: 'estimate', jobId: job.id });
    setToast({ type: 'success', message: 'Estimate approved' });
    setStep(2);
  }

  async function requestChanges() {
    if (!perms.canEditEstimate) return;
    if (!estimate) return;
    if (!confirm('Mark this estimate as rejected by the client? The job moves to Estimate Rejected.')) return;
    setSaving(true);
    const { data, error } = await supabase.from('estimates').update({ status: 'rejected' }).eq('id', estimate.id).select().single();
    setSaving(false);
    if (error) { setToast({ type: 'error', message: error.message }); return; }
    setEstimate(data);
    // Hard rejection → promote job to estimate_rejected so the card
    // moves to the last column on the Kanban.
    await setJobPipeline('estimate_rejected');
    logAudit({ user, action: 'estimate.reject', entityType: 'estimate', entityId: data.id, details: { job_id: job.id } });
    notify({ recipientRole: 'sales', title: 'Estimate rejected', message: `${job.client_name || 'Job'} — client rejected the estimate.`, type: 'estimate', jobId: job.id });
    setToast({ type: 'info', message: 'Marked as rejected' });
  }

  async function submitChangeRequest() {
    if (!estimate) { setToast({ type: 'error', message: 'No estimate to update' }); return; }
    if (!changeText.trim()) { setToast({ type: 'warning', message: 'Describe what needs to change' }); return; }
    setSaving(true);
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from('estimates')
      .update({
        status: 'changes_requested',
        status_detail: 'Changes requested',
        change_request: changeText.trim(),
        change_requested_at: nowIso,
      })
      .eq('id', estimate.id)
      .select().single();
    if (error) { setSaving(false); setToast({ type: 'error', message: error.message }); return; }
    setEstimate(data);
    // Client wants changes → move to estimate_negotiating so the board
    // shows that a back-and-forth is happening (not approved, not dead).
    await setJobPipeline('estimate_negotiating');
    logAudit({ user, action: 'estimate.request_changes', entityType: 'estimate', entityId: data.id, details: { job_id: job.id, text: changeText.trim().slice(0, 200) } });
    notify({ recipientRole: 'sales', title: 'Changes requested', message: `${job.client_name || 'Job'}: ${changeText.trim().slice(0, 120)}`, type: 'estimate', jobId: job.id });
    // Best-effort notification to Attila (or sales team).
    try {
      await supabase.from('notifications').insert([{
        job_id: job.id,
        message: `Changes requested on estimate for ${job.client_name || job.name}: ${changeText.trim().slice(0, 120)}`,
        seen: false,
      }]);
    } catch { /* notifications table may not exist */ }
    setSaving(false);
    setShowChangeModal(false);
    setChangeText('');
    setToast({ type: 'success', message: 'Change request sent' });
  }

  // Picker-flow Continue handler. Persists the picked plan into the
  // carrier estimate's `payment_plan` column (so a reload doesn't lose
  // the scaling we just applied) and advances to Step 3. The picker
  // already showed an explicit math-check modal before getting here.
  async function confirmPickerAndContinue(editedPlan) {
    if (!estimate) {
      setToast({ type: 'error', message: 'No estimate selected.' });
      return;
    }
    // The confirm popup now lets the operator edit the payment plan
    // (labels / % / add / remove) before generating the contract. Use
    // the edited plan when one comes back; otherwise keep the current.
    const planToUse = Array.isArray(editedPlan) && editedPlan.length ? editedPlan : paymentPlan;
    setSaving(true);
    try {
      if (Array.isArray(editedPlan) && editedPlan.length) setPaymentPlan(editedPlan);
      // Best-effort persistence — failure here is non-fatal because
      // the state in memory still drives the next steps. If the user
      // refreshes before sending, loadData re-applies buildPickedEstimate.
      try {
        await supabase
          .from('estimates')
          .update({ payment_plan: planToUse })
          .eq('id', estimate.id);
      } catch { /* tolerated */ }
      setShowPickerConfirm(false);
      setStep(3);
    } finally {
      setSaving(false);
    }
  }

  async function generateAndSendContract(contractHtml, meta) {
    if (!perms.canSendContract) { setToast({ type: 'warning', message: 'You do not have permission to send contracts' }); return; }
    if (!contractHtml) { setToast({ type: 'error', message: 'Could not snapshot the contract — please reload and try again.' }); return; }
    // ─── Math-check guard — third of 3 layers ──────────────────
    // Hard-block the send if the numbers don't tie out. Computed in
    // dollars with a 1-dollar tolerance to absorb rounding noise on
    // percent → amount conversions.
    {
      const sumOfPicked = (approvedEstimates || [])
        .filter((e) => pickedEstimateIds.includes(e.id))
        .reduce((s, e) => s + (Number(e.total_amount) || 0), 0);
      const sumOfPlan = Array.isArray(paymentPlan)
        ? paymentPlan.reduce((s, p) => s + (Number(p?.amount) || 0), 0)
        : 0;
      const estTotal = Number(estimate?.total_amount) || 0;
      const refTotal = sumOfPicked > 0 ? sumOfPicked : estTotal;
      const planMismatch = refTotal > 0 && Math.abs(sumOfPlan - refTotal) > 1;
      const estMismatch  = sumOfPicked > 0 && estTotal > 0 && Math.abs(estTotal - sumOfPicked) > 1;
      if (planMismatch || estMismatch) {
        setToast({
          type: 'error',
          message: `Math check failed. Picked $${sumOfPicked.toLocaleString()} · plan $${sumOfPlan.toLocaleString()} · estimate $${estTotal.toLocaleString()}. Re-pick estimates or refresh the page before sending.`,
        });
        return;
      }
    }
    setSaving(true);
    try {
      // Snapshot which estimates Attila picked at the time of sending.
      // The migration 060 column `estimate_ids` records this on the
      // contract row so we can later re-render Schedule A from the same
      // picks even after the user edits the estimates.
      const pickedIdsForContract = pickedEstimateIds.length > 0
        ? pickedEstimateIds
        : (estimate?.id ? [estimate.id] : []);
      const contractInsertBase = {
        job_id: job.id,
        estimate_id: estimate?.id || null,
        status: 'draft',
        payment_plan: paymentPlan,
        total_amount: estimate?.total_amount || null,
        deposit_amount: paymentPlan[0] && estimate?.total_amount
          ? Math.round((Number(paymentPlan[0].percent) / 100) * Number(estimate.total_amount) * 100) / 100
          : null,
        created_by: user?.id || null,
      };
      const contractInsertWithPicks = { ...contractInsertBase, estimate_ids: pickedIdsForContract };

      // First try with the new estimate_ids column; if the migration
      // hasn't been applied yet (PGRST204 missing column), fall back
      // to the legacy shape so the send doesn't break.
      let { data: created, error: insErr } = await supabase
        .from('contracts').insert([contractInsertWithPicks]).select().single();
      if (insErr && /estimate_ids/i.test(insErr.message || '')) {
        const retry = await supabase.from('contracts').insert([contractInsertBase]).select().single();
        created = retry.data;
        insErr = retry.error;
      }
      if (insErr) throw insErr;

      const { envelopeId } = await createEnvelope({ contractId: created.id, job, estimate, paymentPlan, html: contractHtml });

      const { data: updated, error: updErr } = await supabase
        .from('contracts')
        .update({ docusign_envelope_id: envelopeId, docusign_status: 'sent', status: 'sent', sent_at: new Date().toISOString() })
        .eq('id', created.id)
        .select().single();
      if (updErr) throw updErr;

      // Also promote job to contract_sent in the pipeline
      await supabase.from('jobs').update({ pipeline_status: 'contract_sent' }).eq('id', job.id);

      setContract(updated);
      setStep(4);
      logAudit({
        user, action: 'contract.send', entityType: 'contract', entityId: updated.id,
        details: {
          job_id: job.id, envelope: envelopeId,
          // Which sections were sent with custom (per-envelope) legal text —
          // traceability for negotiated terms like mutual indemnification.
          ...(meta?.editedClauses?.length ? { edited_clauses: meta.editedClauses } : {}),
        },
      });
      notify({ recipientRole: 'sales', title: 'Contract sent', message: `Contract for ${job.client_name || 'job'} was sent via DocuSign.`, type: 'contract', jobId: job.id });
      notify({ recipientRole: 'owner', title: 'Contract sent', message: `${job.client_name || 'Client'}: $${Number(updated.total_amount || 0).toLocaleString()}`, type: 'contract', jobId: job.id });
      setToast({ type: 'success', message: 'Contract sent via DocuSign' });
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to send contract' });
    } finally {
      setSaving(false);
    }
  }

  // ─── Void & Revise ───────────────────────────────────────────────
  // Kills the pending envelope for good: voids it on DocuSign (the
  // client gets a "this envelope was voided" email and can no longer
  // sign it) and deletes the contract row, then rewinds to Step 3 so
  // a revised contract can be prepared and sent as a fresh envelope.
  // Unlike "Review & Re-send", the old envelope cannot linger in the
  // client's inbox as a signable duplicate.
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [voiding, setVoiding] = useState(false);

  async function voidAndRevise() {
    if (!perms.canSendContract || !contract) return;
    setVoiding(true);
    try {
      if (contract.docusign_envelope_id) {
        await voidEnvelope(
          contract.docusign_envelope_id,
          'This contract was revised — a new version will be sent shortly.'
        );
      }
      const { error: delErr } = await supabase.from('contracts').delete().eq('id', contract.id);
      if (delErr) throw delErr;
      logAudit({
        user, action: 'contract.void', entityType: 'contract', entityId: contract.id,
        details: { job_id: job.id, envelope: contract.docusign_envelope_id || null },
      });
      setContract(null);
      setConfirmVoid(false);
      setStep(3);
      setToast({ type: 'info', message: 'Old envelope voided. Review the contract below and send the revised version when ready.' });
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not void the envelope' });
    } finally {
      setVoiding(false);
    }
  }

  // Start a SEPARATE contract for another approved/signed estimate on the
  // same job, even when a contract was already sent (e.g. a client signed
  // two independent estimates and each needs its own contract). The DB
  // already allows multiple contract rows per job — the flow just showed
  // the latest. This drops the active contract from view and returns to
  // the estimate picker so the seller selects the OTHER estimate and
  // generates a fresh contract + DocuSign envelope. The already-sent
  // contract is untouched.
  function startNewContract() {
    if (!perms.canSendContract) { setToast({ type: 'warning', message: 'You do not have permission to send contracts' }); return; }
    setContract(null);
    setMilestones([]);
    setPickedEstimateIds([]);
    setPlanSourceEstimateId(null);
    setShowPickerConfirm(false);
    setStep(2);
    setToast({ type: 'info', message: 'Starting a separate contract — pick the estimate(s) for it, then Generate & Send.' });
  }

  // Test convenience: re-issue the envelope from the Awaiting Signature
  // step without walking the full Review→Approve→PaymentPlan wizard
  // again. Switches to step 3 so ContractTemplate mounts, waits a beat
  // for layout, then serializes the freshly-rendered DOM and creates a
  // brand-new envelope (DB row + DocuSign send) via the same code path
  // the regular Send button uses.
  async function resendTestEnvelope() {
    if (!perms.canSendContract) {
      setToast({ type: 'warning', message: 'You do not have permission to send contracts' });
      return;
    }
    // SAFETY: do NOT auto-send. The button used to snapshot the
    // contract DOM and ship the envelope immediately, which was
    // dangerous when the seller needed to verify a fresh clause was
    // present. Now we just rewind to step 3 so Attila can read the
    // template, confirm the changes are there, and hit the explicit
    // "Send via DocuSign" button when ready.
    setStep(3);
    setToast({
      type: 'info',
      message: 'Review the updated contract below. When ready, click "Send via DocuSign" to issue a new envelope.',
    });
  }

  async function refreshContractStatus() {
    if (!contract?.docusign_envelope_id) return;
    // Uma consulta por vez. Cliques repetidos enquanto o DocuSign respondia
    // rodavam o "acabou de assinar" várias vezes — Eric Goodman (10/10)
    // ganhou 4 PDFs assinados e 12 notificações.
    if (checkingStatusRef.current) return;
    checkingStatusRef.current = true;
    setCheckingStatus(true);
    try {
      const { status, completedAt } = await getEnvelopeStatus(contract.docusign_envelope_id);
      const wasSigned = contract.status === 'signed';
      let data = null;
      let justSigned = false;
      if (status === 'completed' && completedAt) {
        // Só marca como assinado se ninguém marcou ainda (outra aba, outra
        // pessoa, o webhook do DocuSign). Só quem virou o status faz o resto
        // (PDF, notificações, histórico) — assim acontece uma vez só.
        const { data: flipped } = await supabase
          .from('contracts')
          .update({ docusign_status: status, signed_at: completedAt, status: 'signed' })
          .eq('id', contract.id)
          .or('status.is.null,status.neq.signed')
          .select();
        if (flipped?.length) {
          data = flipped[0];
          justSigned = true;
        } else {
          ({ data } = await supabase.from('contracts').select('*').eq('id', contract.id).single());
        }
      } else {
        ({ data } = await supabase.from('contracts').update({ docusign_status: status }).eq('id', contract.id).select().single());
      }
      if (data) {
        setContract(data);
        if (!justSigned && !wasSigned && data.status === 'signed') {
          // Alguém já tinha marcado — só leva a tela pro passo da invoice.
          setStep(5);
          await loadMilestonesAndCompany(data);
        }
        if (justSigned) {
          setStep(5);
          // Advance the pipeline card to "Contract Signed" column
          await supabase.from('jobs').update({ pipeline_status: 'contract_signed' }).eq('id', job.id);
          await loadMilestonesAndCompany(data);
          logAudit({ user, action: 'contract.sign', entityType: 'contract', entityId: data.id, details: { job_id: job.id } });
          notify({ recipientRole: 'owner', title: 'Contract signed', message: `${job.client_name || 'Client'} signed — $${Number(data.total_amount || 0).toLocaleString()}`, type: 'contract', jobId: job.id });
          notify({ recipientRole: 'operations', title: 'Contract signed', message: `${job.client_name || 'Client'} — deposit invoice is next.`, type: 'contract', jobId: job.id });
          notify({ recipientRole: 'sales', title: 'Contract signed', message: `Your client ${job.client_name || ''} signed the contract.`, type: 'contract', jobId: job.id });
          // Save signed PDF to Documents → Contracts (fire-and-forget)
          if (contract?.docusign_envelope_id) {
            apiFetch('/api/docusign/save-signed-pdf', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contractId: contract.id, envelopeId: contract.docusign_envelope_id, jobId: job.id }),
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not refresh status' });
    } finally {
      checkingStatusRef.current = false;
      setCheckingStatus(false);
    }
  }

  async function handleDownloadSignedPdf() {
    if (!contract?.docusign_envelope_id) return;
    setDownloadingPdf(true);
    try {
      const blob = await downloadSignedDocument(contract.docusign_envelope_id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `signed-contract-${job.client_name || contract.id}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Could not download PDF' });
    } finally {
      setDownloadingPdf(false);
    }
  }

  if (loading) return <div className="flex-1 flex items-center justify-center"><LoadingSpinner size={32} /></div>;

  return (
    <div className="flex-1 overflow-auto bg-omega-cloud">
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}

      <header className="px-6 md:px-8 py-5 bg-white border-b border-gray-200 sticky top-0 z-10">
        <button onClick={onBack} className="text-sm text-omega-stone hover:text-omega-charcoal flex items-center gap-1 mb-2">
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        <h1 className="text-xl font-bold text-omega-charcoal">{job.client_name || job.name || 'Estimate Flow'}</h1>
        <p className="text-sm text-omega-stone">{job.address || job.city || ''}</p>
      </header>

      <div className="p-4 md:p-8 space-y-4 md:space-y-6">
        <Stepper current={step} skipContract={step === 5 && !contract?.signed_at} />

        {/* STEP 1 */}
        {step === 1 && (
          <section className="bg-white rounded-xl border border-gray-200 p-4 md:p-6">
            <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
              <h2 className="text-lg font-bold text-omega-charcoal">Review Estimate</h2>
              {estimate && <StatusBadge status={estimate.status} />}
            </div>

            {!estimate ? (
              <p className="text-sm text-omega-stone py-10 text-center">No estimate has been created for this job yet.</p>
            ) : (
              <>
                {/* Render mode: EstimateBuilder writes `sections` (each
                    has title + items[]); legacy estimates use a flat
                    `line_items` array. We support both so the Review
                    step works for any vintage of estimate. */}
                {Array.isArray(estimate.sections) && estimate.sections.length > 0 ? (
                  <div className="space-y-4">
                    {estimate.sections.some((sec) => sectionMode(sec, estimate.display_mode) === 'single') && (
                      <p className="text-xs text-omega-stone">
                        <span className="font-semibold text-omega-charcoal">Single Price</span> — the client only sees the total. Item prices below are internal; the contract and invoices don't show them.
                      </p>
                    )}
                    {estimate.sections.map((sec, si) => {
                      // Price by Section: the section price is what counts —
                      // item prices aren't part of that format.
                      const mode = sectionMode(sec, estimate.display_mode);
                      return (
                      <div key={si} className="rounded-xl border border-gray-200 overflow-hidden">
                        <div className="px-4 py-2 bg-omega-cloud text-xs font-bold uppercase tracking-wider text-omega-charcoal flex items-center justify-between gap-4">
                          <span>{sec.title || `Section ${si + 1}`}</span>
                          {mode === 'section' && (
                            <span className="text-sm normal-case tracking-normal tabular-nums whitespace-nowrap">
                              ${sectionPrice(sec, mode).toLocaleString()}
                            </span>
                          )}
                        </div>
                        <div className="divide-y divide-gray-100">
                          {(sec.items || []).length === 0 && (
                            <p className="px-4 py-3 text-xs text-omega-stone italic">No items in this section.</p>
                          )}
                          {(sec.items || []).map((it, ii) => (
                            <div key={ii} className="px-4 py-3 grid grid-cols-[1fr_auto] gap-4 items-start">
                              <div>
                                <p className="text-sm font-semibold text-omega-charcoal">{it.description || it.item || '—'}</p>
                                {it.scope && (
                                  <p className="text-xs text-omega-stone mt-1 whitespace-pre-line leading-snug">{it.scope}</p>
                                )}
                              </div>
                              {mode !== 'section' && (
                                <p className="text-sm font-semibold text-omega-charcoal tabular-nums whitespace-nowrap">
                                  ${Number(it.price ?? 0).toLocaleString()}
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                      );
                    })}
                    {estimate.total_amount != null && (
                      <div className="flex justify-between items-center bg-omega-charcoal text-white rounded-xl px-5 py-3 font-bold">
                        <span className="uppercase text-xs tracking-wider">Estimate Total</span>
                        <span className="text-lg tabular-nums">${Number(estimate.total_amount).toLocaleString()}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-omega-cloud text-omega-stone uppercase text-xs tracking-wider">
                        <tr>
                          <th className="px-3 py-2 text-left">Description</th>
                          <th className="px-3 py-2 text-right">Qty</th>
                          <th className="px-3 py-2 text-right">Unit</th>
                          <th className="px-3 py-2 text-right">Unit Price</th>
                          <th className="px-3 py-2 text-right">Line Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {(estimate.line_items || []).length === 0 && (
                          <tr><td colSpan={5} className="px-3 py-6 text-center text-omega-stone text-sm">No items in this estimate.</td></tr>
                        )}
                        {(estimate.line_items || []).map((li, i) => (
                          <tr key={i}>
                            <td className="px-3 py-2">{li.description || li.item || '—'}</td>
                            <td className="px-3 py-2 text-right">{li.qty ?? '—'}</td>
                            <td className="px-3 py-2 text-right">{li.unit || '—'}</td>
                            <td className="px-3 py-2 text-right">{li.unit_price != null ? `$${Number(li.unit_price).toLocaleString()}` : '—'}</td>
                            <td className="px-3 py-2 text-right font-medium">{li.total != null ? `$${Number(li.total).toLocaleString()}` : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                      {estimate.total_amount != null && (
                        <tfoot>
                          <tr className="font-bold">
                            <td colSpan={4} className="px-3 py-3 text-right">Total</td>
                            <td className="px-3 py-3 text-right">${Number(estimate.total_amount).toLocaleString()}</td>
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>
                )}

                {estimate.notes && (
                  <div className="mt-4 p-3 rounded-lg bg-omega-cloud text-sm text-omega-slate">{estimate.notes}</div>
                )}

                {/* Action row — disabled when the estimate is already
                    signed or approved by the client. The customer has
                    already committed; the only meaningful next step is
                    Continue (or Re-pick from Step 2 / 3). */}
                {(estimate.signed_at || estimate.status === 'approved' || estimate.status === 'signed') ? (
                  <div className="mt-6 flex items-center justify-between flex-wrap gap-3 px-4 py-3 rounded-xl bg-green-50 border border-green-200">
                    <div className="text-sm text-green-900">
                      <p className="font-semibold">Estimate already approved by client</p>
                      <p className="text-xs mt-0.5">
                        {estimate.signed_at && `Signed on ${new Date(estimate.signed_at).toLocaleDateString()}`}
                        {!estimate.signed_at && estimate.approved_at && `Approved on ${new Date(estimate.approved_at).toLocaleDateString()}`}
                        {estimate.signed_by && ` by ${estimate.signed_by}`}
                      </p>
                    </div>
                    <button
                      onClick={() => setStep(2)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold"
                    >
                      Continue to Select Estimates <ChevronRightIcon />
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col sm:flex-row sm:justify-end gap-2 mt-6">
                    <button onClick={approveEstimate} disabled={saving || !perms.canEditEstimate} className="order-first sm:order-last px-4 py-3 sm:py-2.5 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold disabled:opacity-60">
                      {saving ? 'Saving…' : 'Mark as Approved'}
                    </button>
                    <button onClick={sendEstimateToClient} disabled={saving || !perms.canEditEstimate} className="inline-flex items-center justify-center gap-2 px-4 py-3 sm:py-2.5 rounded-xl border-2 border-omega-orange text-omega-orange hover:bg-omega-pale text-sm font-semibold disabled:opacity-60">
                      <Send className="w-4 h-4" /> {(estimate.status === 'sent' || estimate.sent_at) ? 'Resend to Client' : 'Send to Client'}
                    </button>
                    {/* Back to the builder on this estimate (job card -> Estimate tab). */}
                    <button onClick={() => navigate(`/jobs/${job.id}?tab=estimate&edit=${estimate.id}`)} disabled={saving || !perms.canEditEstimate} className="inline-flex items-center justify-center gap-2 px-4 py-3 sm:py-2.5 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-charcoal disabled:opacity-50">
                      <Pencil className="w-4 h-4" /> Edit Estimate
                    </button>
                    <button onClick={() => setShowChangeModal(true)} disabled={saving} className="inline-flex items-center justify-center gap-2 px-4 py-3 sm:py-2.5 rounded-xl bg-omega-info hover:bg-blue-900 text-white text-sm font-semibold disabled:opacity-60">
                      <MessageSquare className="w-4 h-4" /> Request Changes
                    </button>
                    <button onClick={requestChanges} disabled={saving || !perms.canEditEstimate} className="px-4 py-3 sm:py-2.5 rounded-xl border border-gray-200 hover:border-red-300 text-sm font-semibold text-omega-charcoal disabled:opacity-50">Mark as Rejected</button>
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {/* STEP 2 — Select Estimates (replaces old Payment Plan editor) */}
        {step === 2 && (
          <EstimatePicker
            perms={perms}
            approvedEstimates={approvedEstimates}
            directEstimates={directEstimates}
            onBillDirect={handleBillDirect}
            onOpenInvoices={(directEstimates.length || signedCos.length) ? openDirectInvoices : null}
            pickedEstimateIds={pickedEstimateIds}
            planSourceEstimateId={planSourceEstimateId}
            onTogglePick={(id, checked) => {
              const next = checked
                ? Array.from(new Set([...pickedEstimateIds, id]))
                : pickedEstimateIds.filter((x) => x !== id);
              setPickedEstimateIds(next);
              // If we removed the plan-source estimate, fall back to
              // whatever's still picked (the latest of them).
              const nextPlanSource = next.includes(planSourceEstimateId)
                ? planSourceEstimateId
                : (next[next.length - 1] || null);
              if (nextPlanSource !== planSourceEstimateId) setPlanSourceEstimateId(nextPlanSource);
              rebuildFromPicked(next, nextPlanSource);
            }}
            onPickPlanSource={(id) => {
              setPlanSourceEstimateId(id);
              rebuildFromPicked(pickedEstimateIds, id);
            }}
            onContinue={() => {
              // Check 1 of 3: explicit confirmation modal with the math.
              setShowPickerConfirm(true);
            }}
            onBack={() => setStep(1)}
            saving={saving}
          />
        )}

        {/* STEP 3 */}
        {step === 3 && (
          <section className="bg-white rounded-xl border border-gray-200 p-4 md:p-6">
            <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
              <h2 className="text-lg font-bold text-omega-charcoal">Generate Contract</h2>
              {contract && <StatusBadge status={contract.docusign_status || contract.status} />}
            </div>

            {/* Math-check chip — second of 3 layers. Shows live whether
                (sum of picked estimates) === (sum of payment plan
                installments) === (estimate.total_amount). Green when
                everything ties out, red when any of them diverge. */}
            <MathCheckChip
              estimate={estimate}
              paymentPlan={paymentPlan}
              approvedEstimates={approvedEstimates}
              pickedEstimateIds={pickedEstimateIds}
            />

            {/* Re-pick estimates — only while contract isn't signed.
                Double confirmation: a small warning appears under the
                button asking the seller to confirm before navigating
                back to Step 2 (which voids any pending envelope). */}
            {!contract?.signed_at && perms.canSendContract && (
              <RePickEstimatesButton
                hasEnvelope={!!contract?.docusign_envelope_id}
                onConfirm={() => {
                  // Going back to Step 2 lets Attila change the picked
                  // estimates. The in-memory state survives the trip,
                  // and saving via the picker confirm flow re-derives
                  // everything fresh.
                  setStep(2);
                }}
              />
            )}

            {/* Sales gated message — shown above the editable contract so
                the seller knows they can review but Operations sends. */}
            {!perms.canSendContract && (
              <div className="mb-4 flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200">
                <Info className="w-4 h-4 text-blue-700 mt-0.5" />
                <p className="text-sm text-blue-900">Contract will be sent by the Operations team.</p>
              </div>
            )}
            {!DOCUSIGN_CLIENT_ENABLED && perms.canSendContract && (
              <div className="mb-4 flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200">
                <Info className="w-4 h-4 text-amber-700 mt-0.5" />
                <div className="text-sm text-amber-900">
                  <p className="font-semibold">DocuSign not configured yet</p>
                  <p className="text-xs mt-0.5">
                    Use <strong>Download PDF</strong> below for now and email it to the client manually.
                    The DocuSign button activates the moment <code>VITE_DOCUSIGN_ENABLED=1</code>
                    {' '}is set on Vercel and the server-side credentials are in place.
                  </p>
                </div>
              </div>
            )}

            <ContractTemplate
              job={job}
              estimate={estimate}
              paymentPlan={paymentPlan}
              canSendDocuSign={DOCUSIGN_CLIENT_ENABLED && perms.canSendContract && !contract?.signed_at}
              onSendDocuSign={generateAndSendContract}
              saving={saving}
            />

            {contract?.docusign_envelope_id && (
              <div className="mt-4 text-sm text-omega-stone">
                Envelope ID: <span className="font-mono text-xs">{contract.docusign_envelope_id}</span>
                <button onClick={refreshContractStatus} disabled={checkingStatus} className="ml-3 text-omega-info font-semibold text-xs disabled:opacity-50 disabled:cursor-wait">
                  {checkingStatus ? 'Checking…' : 'Refresh status'}
                </button>
              </div>
            )}

            {contract?.signed_at && (
              <div className="mt-5 flex items-center justify-between flex-wrap gap-3">
                <button
                  onClick={handleDownloadSignedPdf}
                  disabled={downloadingPdf || !contract.docusign_envelope_id}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-charcoal disabled:opacity-50"
                >
                  <FileText className="w-4 h-4" />
                  {downloadingPdf ? 'Downloading…' : 'Download Signed PDF'}
                </button>
                <button
                  onClick={() => setStep(5)}
                  className="px-4 py-2.5 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold"
                >
                  Continue to Invoice
                </button>
              </div>
            )}

          </section>
        )}

        {/* STEP 4 — Awaiting Signature */}
        {step === 4 && (
          <section className="bg-white rounded-xl border border-gray-200 p-4 md:p-6">
            <div className="flex items-center justify-between mb-6 flex-wrap gap-2">
              <h2 className="text-lg font-bold text-omega-charcoal">Awaiting Signature</h2>
              {contract && <StatusBadge status={contract.docusign_status || contract.status} />}
            </div>

            <div className="flex flex-col items-center py-10 gap-4">
              <div className="w-16 h-16 rounded-full bg-amber-50 border-2 border-amber-200 flex items-center justify-center">
                <Clock className="w-8 h-8 text-amber-500" />
              </div>
              <div className="text-center">
                <p className="text-base font-semibold text-omega-charcoal">Waiting for client's signature</p>
                <p className="text-sm text-omega-stone mt-1">
                  The contract was sent to <span className="font-medium">{job.client_name || 'the client'}</span> via DocuSign.
                  This step will advance automatically once they sign.
                </p>
              </div>

              <div className="flex items-center gap-3 mt-2 flex-wrap justify-center">
                <button
                  onClick={refreshContractStatus}
                  disabled={checkingStatus}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-charcoal transition-colors disabled:opacity-60 disabled:cursor-wait disabled:hover:border-gray-200"
                >
                  {checkingStatus
                    ? <><LoadingSpinner size={16} /> Checking…</>
                    : <><Clock className="w-4 h-4" /> Check Signature Status</>}
                </button>

                {(user?.role === 'owner' || user?.role === 'operations' || user?.role === 'sales' || user?.role === 'salesperson') && (
                  <button
                    onClick={() => setShowManualAdvanceModal(true)}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-stone hover:text-omega-charcoal transition-colors"
                  >
                    <Lock className="w-4 h-4" /> Mark as Signed Manually
                  </button>
                )}

                {perms.canSendContract && (
                  <button
                    onClick={resendTestEnvelope}
                    disabled={saving}
                    title="Go back to the contract template so you can review the latest changes BEFORE sending a fresh DocuSign envelope."
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-omega-orange/40 hover:border-omega-orange text-sm font-semibold text-omega-orange hover:bg-omega-pale transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <FileText className="w-4 h-4" /> Review &amp; Re-send
                  </button>
                )}

                {perms.canSendContract && (
                  <button
                    onClick={startNewContract}
                    disabled={saving}
                    title="Send a SEPARATE contract for another signed estimate on this job. This does NOT touch the contract already sent."
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-omega-orange hover:bg-omega-dark text-sm font-semibold text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Plus className="w-4 h-4" /> New Contract (another estimate)
                  </button>
                )}

                {perms.canSendContract && !confirmVoid && (
                  <button
                    onClick={() => setConfirmVoid(true)}
                    disabled={voiding}
                    title="Void the pending DocuSign envelope (the client can no longer sign it) and prepare a revised contract."
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-red-200 hover:border-red-400 text-sm font-semibold text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <X className="w-4 h-4" /> Void &amp; Revise
                  </button>
                )}
              </div>

              {confirmVoid && (
                <div className="mt-3 max-w-md p-4 rounded-xl bg-red-50 border border-red-200 text-left">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                    <div className="text-sm text-red-900">
                      <p className="font-semibold">Void this contract?</p>
                      <p className="text-xs mt-1 leading-relaxed">
                        The DocuSign envelope sent to {job.client_name || 'the client'} will be
                        voided (they receive an email and can no longer sign it) and this
                        contract will be removed from the app. You'll be taken back to the
                        contract template to prepare and send a revised version.
                      </p>
                      <div className="flex items-center gap-2 mt-3">
                        <button
                          onClick={voidAndRevise}
                          disabled={voiding}
                          className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold disabled:opacity-50"
                        >
                          {voiding ? 'Voiding…' : 'Yes, void & revise'}
                        </button>
                        <button
                          onClick={() => setConfirmVoid(false)}
                          disabled={voiding}
                          className="px-3 py-1.5 rounded-lg border border-red-200 text-red-700 text-xs font-semibold hover:bg-red-100 disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {contract?.docusign_envelope_id && (
                <p className="text-xs text-omega-stone mt-2">
                  Envelope: <span className="font-mono">{contract.docusign_envelope_id}</span>
                </p>
              )}
            </div>
          </section>
        )}

        {/* STEP 5 — Invoice & Deposit */}
        {step === 5 && (() => {
          const rowHandlers = {
            perms,
            sendingMilestoneId,
            confirmResendId,
            onConfirmResendChange: setConfirmResendId,
            onSend: handleSendMilestoneInvoice,
            onMarkReceived: handleMarkMilestoneReceived,
            onUpdateDueDate: updateMilestoneDueDate,
          };
          const extraOpen = [...directBlocks, ...coBlocks].some((b) => b.milestones.some((m) => m.status !== 'paid'));
          return (
          <>
            {contract?.signed_at ? (
              <Step5Invoices
                contract={contract}
                job={job}
                user={user}
                milestones={milestones}
                otherOpen={extraOpen}
                loading={loadingMilestones}
                {...rowHandlers}
              />
            ) : (
              <NoContractInvoicesHeader
                loading={loadingMilestones}
                blocks={[...directBlocks, ...coBlocks]}
                perms={perms}
                onBackToContract={approvedEstimates.length > 0 ? () => setStep(2) : null}
              />
            )}
            {directBlocks.map((b) => {
              const approvedOn = b.estimate.signed_date || b.estimate.signed_at || b.estimate.approved_at;
              return (
                <SourceInvoices
                  key={b.estimate.id}
                  tag={b.estimate.estimate_number ? `OM-${b.estimate.estimate_number}` : 'Estimate'}
                  subtitle="Approved estimate · billed without a contract"
                  totalLabel="Estimate Total"
                  total={b.estimate.total_amount}
                  dateLabel="Approved"
                  date={approvedOn}
                  milestones={b.milestones}
                  {...rowHandlers}
                />
              );
            })}
            {coBlocks.map((b) => (
              <SourceInvoices
                key={b.co.id}
                tag={coNumberLabel(b.co)}
                subtitle={`${coKind(b.co) === 'plans' ? 'Survey & Plans agreement' : 'Signed change order'}${b.co.title || b.co.description ? ` · ${b.co.title || b.co.description}` : ''}`}
                totalLabel={coKind(b.co) === 'plans' ? 'Agreement Total' : 'Change Order Total'}
                total={b.co.amount}
                dateLabel="Signed"
                date={b.co.signed_date || b.co.signed_at}
                milestones={b.milestones}
                {...rowHandlers}
              />
            ))}
            <UnbilledEstimates
              estimates={unbilledEstimates}
              perms={perms}
              saving={saving}
              onBill={handleBillDirect}
            />
            {perms.canSendContract && contract?.signed_at && (
              <div className="mt-4 flex justify-center">
                <button
                  onClick={startNewContract}
                  disabled={saving}
                  title="Send a SEPARATE contract for another signed estimate on this job."
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-omega-orange/40 hover:border-omega-orange text-sm font-semibold text-omega-orange hover:bg-omega-pale transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Plus className="w-4 h-4" /> New Contract (another estimate)
                </button>
              </div>
            )}
          </>
          );
        })()}
      </div>

      {/* Off-screen InvoiceTemplate — html2pdf renders this DOM. */}
      <div
        aria-hidden="true"
        style={{ position: 'fixed', left: -10000, top: 0, opacity: 0, pointerEvents: 'none' }}
      >
        {pendingInvoiceMilestone && (() => {
          // An installment of an estimate billed without a contract, or of
          // a change order, is invoiced against THAT document (its scope,
          // its total, its own installments) — not the contract.
          const m = pendingInvoiceMilestone;
          const dBlock = m.estimate_id ? directBlocks.find((b) => b.estimate.id === m.estimate_id) : null;
          const cBlock = m.change_order_id ? coBlocks.find((b) => b.co.id === m.change_order_id) : null;
          const rows = dBlock ? dBlock.milestones : cBlock ? cBlock.milestones : milestones;
          const docEstimate = dBlock ? dBlock.estimate : cBlock ? coAsEstimate(cBlock.co) : estimate;
          const totalLabel = dBlock ? 'Estimate total'
            : cBlock ? (coKind(cBlock.co) === 'plans' ? 'Agreement total' : 'Change order total')
            : 'Contract total';
          return (
            <InvoiceTemplate
              ref={invoiceRef}
              job={job}
              estimate={docEstimate}
              contract={dBlock || cBlock ? null : contract}
              totalLabel={totalLabel}
              company={companySettings}
              milestone={pendingInvoiceMilestone}
              installmentNumber={(rows.findIndex((r) => r.id === m.id) + 1) || 1}
              milestones={rows}
              totalInstallments={rows.length || 1}
            />
          );
        })()}
      </div>

      {markReceivedFor && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => !markingReceived && setMarkReceivedFor(null)}>
          <div className="bg-white rounded-2xl max-w-sm w-full" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 border-b border-gray-100">
              <p className="font-bold text-omega-charcoal">Mark as received?</p>
              <button onClick={() => setMarkReceivedFor(null)} disabled={markingReceived}><X className="w-5 h-5 text-omega-stone" /></button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-sm text-omega-slate">
                <span className="font-bold text-omega-charcoal">${Number(markReceivedFor.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                {' '}for <span className="font-semibold">{markReceivedFor.milestone.label || 'this installment'}</span>, received today.
              </p>
              {job.client_email ? (
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={emailReceipt}
                    onChange={(e) => setEmailReceipt(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-omega-orange cursor-pointer flex-shrink-0"
                  />
                  <span className="text-xs text-omega-charcoal">
                    <span className="font-semibold">Email receipt to client</span>
                    <span className="block text-[11px] text-omega-stone">{clientEmailsText(job)} · office gets a copy</span>
                  </span>
                </label>
              ) : (
                <p className="text-[11px] text-omega-stone">No client email on file — no receipt will be sent.</p>
              )}
            </div>
            <div className="flex justify-end gap-2 p-4 border-t border-gray-100">
              <button onClick={() => setMarkReceivedFor(null)} disabled={markingReceived} className="px-4 py-2 rounded-xl border border-gray-200 text-sm font-semibold disabled:opacity-60">Cancel</button>
              <button
                onClick={confirmMarkReceived}
                disabled={markingReceived}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-omega-success hover:bg-green-700 text-white text-sm font-semibold disabled:opacity-60"
              >
                {markingReceived ? <RotateCw className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} Mark received
              </button>
            </div>
          </div>
        </div>
      )}

      {showPickerConfirm && (
        <PickerConfirmModal
          approvedEstimates={approvedEstimates}
          pickedEstimateIds={pickedEstimateIds}
          total={(approvedEstimates || []).filter((e) => pickedEstimateIds.includes(e.id))
            .reduce((s, e) => s + (Number(e.total_amount) || 0), 0)}
          paymentPlan={paymentPlan}
          saving={saving}
          onClose={() => setShowPickerConfirm(false)}
          onConfirm={confirmPickerAndContinue}
        />
      )}

      {showManualAdvanceModal && (
        <ManualAdvancePinModal
          user={user}
          onClose={() => setShowManualAdvanceModal(false)}
          onConfirm={async () => {
            try {
              const now = new Date().toISOString();
              const patch = { status: 'signed', signed_at: now, docusign_status: 'manually_confirmed' };
              const { data, error } = await supabase.from('contracts').update(patch).eq('id', contract.id).select().single();
              if (error) throw error;
              setContract(data);
              await supabase.from('jobs').update({ pipeline_status: 'contract_signed' }).eq('id', job.id);
              logAudit({ user, action: 'contract.manual_sign', entityType: 'contract', entityId: contract.id, details: { job_id: job.id } });
              setShowManualAdvanceModal(false);
              setStep(5);
              await loadMilestonesAndCompany(data);
              setToast({ type: 'success', message: 'Contract marked as signed — advancing to Invoice.' });
            } catch (err) {
              setToast({ type: 'error', message: err.message || 'Failed to advance' });
            }
          }}
        />
      )}

      {showChangeModal && (
        <div className="fixed inset-0 z-40 bg-black/50 flex items-center justify-center p-4" onClick={() => setShowChangeModal(false)}>
          <div className="bg-white rounded-2xl max-w-md w-full" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-5 border-b border-gray-200">
              <p className="font-bold text-omega-charcoal">Request Changes</p>
              <button onClick={() => setShowChangeModal(false)}><X className="w-5 h-5 text-omega-stone" /></button>
            </div>
            <div className="p-5">
              <label className="text-xs font-semibold text-omega-stone uppercase">Describe what needs to be changed…</label>
              <textarea
                autoFocus
                value={changeText}
                onChange={(e) => setChangeText(e.target.value)}
                rows={5}
                className="mt-2 w-full px-3 py-2 rounded-lg border border-gray-200 text-sm"
                placeholder="e.g. Adjust quantity of deck boards, reduce the hardware line by $200, etc."
              />
            </div>
            <div className="p-5 border-t border-gray-200 flex justify-end gap-2">
              <button onClick={() => setShowChangeModal(false)} className="px-4 py-2 rounded-xl border border-gray-200 text-sm font-semibold">Cancel</button>
              <button onClick={submitChangeRequest} disabled={saving || !changeText.trim()} className="px-4 py-2 rounded-xl bg-omega-info hover:bg-blue-900 text-white text-sm font-semibold disabled:opacity-60 inline-flex items-center gap-2">
                <Send className="w-4 h-4" /> {saving ? 'Sending…' : 'Send Request'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Step 2 — Estimate Picker ──────────────────────────────────
// Replaces the old Payment Plan editor. Lists every approved/signed
// estimate for the job as a row of checkboxes. The total at the
// bottom updates live as boxes are toggled. When the picked set has
// MULTIPLE estimates with DIFFERENT payment-plan structures, a
// secondary "Plan source" radio appears so Attila tells the system
// which plan should drive the contract installments.
//
// Math check is enforced in 3 places — this picker shows the running
// total + a green/red consistency badge, an explicit confirmation
// modal pops on Continue, and Step 3 has a chip that re-validates.
function EstimatePicker({
  perms,
  approvedEstimates,
  directEstimates = [],
  onBillDirect,
  onOpenInvoices = null,
  pickedEstimateIds,
  planSourceEstimateId,
  onTogglePick,
  onPickPlanSource,
  onContinue,
  onBack,
  saving,
}) {
  const readOnly = !perms?.canSendContract;
  const picked = (approvedEstimates || []).filter((e) => pickedEstimateIds.includes(e.id));
  const total  = picked.reduce((s, e) => s + (Number(e.total_amount) || 0), 0);

  // Distinct plan fingerprints among the picked rows — when there's
  // more than one distinct shape we have to ask the user which to use.
  const planSet = new Set(picked.map((e) => planFingerprint(e.payment_plan)));
  const plansDiffer = picked.length > 1 && planSet.size > 1;

  if (!approvedEstimates || approvedEstimates.length === 0) {
    return (
      <section className="bg-white rounded-xl border border-gray-200 p-6 text-center">
        <h2 className="text-lg font-bold text-omega-charcoal">Select Estimates</h2>
        <p className="text-sm text-omega-stone mt-3">
          {directEstimates.length
            ? 'No estimates left for a contract — the approved ones below are billed without a contract.'
            : 'No approved estimates yet for this job. Once the customer signs an estimate the contract flow will pick up automatically here.'}
        </p>
        <DirectEstimatesList estimates={directEstimates} onOpenInvoices={onOpenInvoices} />
        <button
          onClick={onBack}
          className="mt-5 inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-charcoal"
        >
          <ArrowLeft className="w-4 h-4" /> Back to Review
        </button>
      </section>
    );
  }

  return (
    <section className="bg-white rounded-xl border border-gray-200 p-6">
      <h2 className="text-lg font-bold text-omega-charcoal mb-1">Select Estimates</h2>
      <p className="text-sm text-omega-stone mb-3">
        Pick which approved estimate(s) feed this contract. The Schedule A
        and total are derived from your selection.
      </p>

      {readOnly && (
        <div className="mb-4 flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200">
          <Info className="w-4 h-4 text-blue-700 mt-0.5" />
          <p className="text-sm text-blue-900">Read-only — only Sales / Operations / Owner can change the selection and send contracts.</p>
        </div>
      )}

      <ul className="space-y-2">
        {approvedEstimates.map((e) => {
          const checked = pickedEstimateIds.includes(e.id);
          const tag = e.estimate_number ? `OM-${e.estimate_number}` : 'Estimate';
          const amount = Number(e.total_amount) || 0;
          return (
            <li key={e.id}>
              <label
                className={`flex items-center gap-3 p-4 rounded-xl border cursor-pointer transition-colors ${
                  checked
                    ? 'border-omega-orange bg-omega-pale/40'
                    : 'border-gray-200 hover:border-gray-300'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={readOnly}
                  onChange={(ev) => !readOnly && onTogglePick(e.id, ev.target.checked)}
                  className="w-5 h-5 accent-omega-orange flex-shrink-0 disabled:opacity-50"
                />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-omega-charcoal">
                    {tag}
                    {e.option_label && <span className="ml-2 text-xs text-omega-stone font-normal">({e.option_label})</span>}
                  </p>
                  <p className="text-xs text-omega-stone mt-0.5">
                    {e.status?.toUpperCase() || 'APPROVED'}
                    {e.signed_at && ` · signed ${new Date(e.signed_at).toLocaleDateString()}`}
                    {!e.signed_at && e.approved_at && ` · approved ${new Date(e.approved_at).toLocaleDateString()}`}
                  </p>
                </div>
                <span className="text-lg font-bold text-omega-charcoal tabular-nums whitespace-nowrap">
                  ${amount.toLocaleString()}
                </span>
              </label>
              {/* Small service / upgrade sold without a contract: its own
                  installments in Finance instead of a contract. */}
              {!readOnly && onBillDirect && (
                <button
                  type="button"
                  onClick={() => onBillDirect(e)}
                  disabled={saving}
                  className="mt-1 ml-12 text-[11px] font-semibold text-omega-stone hover:text-omega-orange disabled:opacity-50"
                >
                  No contract for this one? Bill it directly →
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <DirectEstimatesList estimates={directEstimates} onOpenInvoices={onOpenInvoices} />

      {/* Plan-source picker — only shown when picked plans diverge */}
      {plansDiffer && (
        <div className="mt-5 rounded-xl border border-amber-300 bg-amber-50 p-4">
          <p className="text-sm font-bold text-amber-900 flex items-center gap-2">
            <Info className="w-4 h-4" /> These estimates use different payment plans
          </p>
          <p className="text-xs text-amber-900/80 mt-1 mb-3">
            Pick which plan structure to scale up to the combined total. Percents
            from the chosen plan are reapplied; the amounts get recomputed.
          </p>
          <div className="space-y-1.5">
            {picked.map((e) => {
              const tag = e.estimate_number ? `OM-${e.estimate_number}` : 'Estimate';
              const plan = Array.isArray(e.payment_plan) ? e.payment_plan : [];
              const summary = plan.length
                ? plan.map((p) => `${p.percent || 0}%`).join(' / ')
                : '(no plan)';
              return (
                <label key={e.id} className="flex items-center gap-2 cursor-pointer text-sm">
                  <input
                    type="radio"
                    name="plan-source"
                    checked={planSourceEstimateId === e.id}
                    disabled={readOnly}
                    onChange={() => !readOnly && onPickPlanSource(e.id)}
                    className="accent-omega-orange disabled:opacity-50"
                  />
                  <span className="font-semibold text-omega-charcoal">{tag}</span>
                  <span className="text-omega-stone text-xs">— {summary}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* Live total + math-check badge */}
      <div className="mt-6 border-t border-gray-200 pt-4 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <p className="text-[11px] uppercase font-semibold text-omega-stone tracking-wider">Selected total</p>
          <p className="text-2xl font-bold text-omega-charcoal mt-0.5 tabular-nums">
            ${total.toLocaleString()}
            <span className="text-sm font-normal text-omega-stone ml-2">
              ({picked.length} of {approvedEstimates.length} estimate{approvedEstimates.length === 1 ? '' : 's'})
            </span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={onBack} className="px-4 py-2.5 rounded-xl border border-gray-200 hover:border-omega-orange text-sm font-semibold text-omega-charcoal">
            Back
          </button>
          <button
            onClick={onContinue}
            disabled={saving || picked.length === 0 || readOnly}
            title={readOnly ? 'Only Sales / Operations / Owner can advance the contract flow.' : ''}
            className="px-4 py-2.5 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-2"
          >
            Continue to Contract <ChevronRightIcon />
          </button>
        </div>
      </div>
    </section>
  );
}

// Approved estimates billed without a contract (bill_direct) — shown so the
// seller knows where they went; they're collected in Finance → Clients.
function DirectEstimatesList({ estimates, onOpenInvoices = null }) {
  if (!estimates?.length) return null;
  return (
    <div className="mt-5 text-left rounded-xl border border-amber-200 bg-amber-50/60 p-4">
      <p className="text-xs font-bold uppercase tracking-wider text-amber-900">Billed without a contract</p>
      <ul className="mt-2 space-y-1.5">
        {estimates.map((e) => (
          <li key={e.id} className="flex items-center justify-between gap-3 text-sm">
            <span className="font-semibold text-omega-charcoal">{e.estimate_number ? `OM-${e.estimate_number}` : 'Estimate'}</span>
            <span className="text-xs text-amber-900/80 flex-1">collect in Finance → Clients</span>
            <span className="font-bold tabular-nums">${(Number(e.total_amount) || 0).toLocaleString()}</span>
          </li>
        ))}
      </ul>
      {onOpenInvoices && (
        <button
          type="button"
          onClick={onOpenInvoices}
          className="mt-3 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-omega-orange hover:bg-omega-dark text-white text-xs font-semibold"
        >
          <Send className="w-3.5 h-3.5" /> Open invoices for these
        </button>
      )}
    </div>
  );
}

// Tiny inline arrow — Lucide ChevronRight collides with existing import
// scopes elsewhere; defining a local SVG keeps the picker self-contained.
function ChevronRightIcon() {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="m8 5 5 5-5 5" />
    </svg>
  );
}

// ─── Math-check confirmation modal ─────────────────────────────
// Shown when the user clicks "Continue" in Step 2. Echoes the
// selected estimates back with their individual totals and the
// final sum, so Attila has to confirm the math BEFORE moving on.
// One of three math-check layers (modal + chip + send guard).
// Shown right before the contract is generated (Step 2 → Step 3). Beyond
// confirming the total, it lets the operator review AND edit the payment
// plan — installment labels, percentages, add/remove — with a hard
// "must total 100%" guard. Amounts are derived live from % × total, so
// the contract's math-check always ties out. The edited plan is handed
// back via onConfirm(plan).
function PickerConfirmModal({ approvedEstimates, pickedEstimateIds, total, paymentPlan, saving, onConfirm, onClose }) {
  const picked = (approvedEstimates || []).filter((e) => pickedEstimateIds.includes(e.id));

  const DEFAULT_ROWS = [
    { label: 'Deposit', percent: 30 },
    { label: 'Upon start', percent: 30 },
    { label: 'After painting', percent: 30 },
    { label: 'Upon completion', percent: 10 },
  ];
  const seed = (Array.isArray(paymentPlan) && paymentPlan.length ? paymentPlan : DEFAULT_ROWS)
    .map((p) => ({ label: p.label || '', percent: String(p.percent ?? '') }));
  const [rows, setRows] = useState(seed);

  if (!picked.length) return null;

  const money = (n) => `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const sumPct = rows.reduce((s, r) => s + (Number(r.percent) || 0), 0);
  const sumShown = Math.round(sumPct * 100) / 100;
  const pctOk = Math.abs(sumPct - 100) < 0.5;
  const labelsOk = rows.every((r) => r.label.trim());
  const valid = rows.length > 0 && pctOk && labelsOk;

  const setRow = (i, key, val) => setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, [key]: val } : r)));
  const addRow = () => setRows((prev) => [...prev, { label: '', percent: '' }]);
  const removeRow = (i) => setRows((prev) => prev.filter((_, idx) => idx !== i));

  function confirm() {
    const plan = rows.map((r) => {
      const pct = Number(r.percent) || 0;
      return { label: r.label.trim(), percent: pct, amount: Math.round((pct / 100) * total * 100) / 100, due_date: '' };
    });
    onConfirm(plan);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[92vh] overflow-y-auto" onClick={(ev) => ev.stopPropagation()}>
        <div className="px-6 py-4 border-b border-gray-200 sticky top-0 bg-white">
          <h3 className="text-base font-bold text-omega-charcoal flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-omega-success" /> Confirm payment plan
          </h3>
        </div>
        <div className="px-6 py-5">
          <p className="text-sm text-omega-stone mb-2">Estimates feeding this contract:</p>
          <ul className="space-y-1 mb-3">
            {picked.map((e) => {
              const tag = e.estimate_number ? `OM-${e.estimate_number}` : 'Estimate';
              return (
                <li key={e.id} className="flex justify-between text-sm">
                  <span className="text-omega-charcoal font-medium">{tag}</span>
                  <span className="text-omega-charcoal tabular-nums">${Number(e.total_amount || 0).toLocaleString()}</span>
                </li>
              );
            })}
          </ul>
          <div className="border-t border-gray-200 pt-3 flex justify-between items-baseline mb-5">
            <span className="text-xs uppercase tracking-wider font-bold text-omega-stone">Total</span>
            <span className="text-2xl font-bold text-omega-charcoal tabular-nums">${total.toLocaleString()}</span>
          </div>

          <div className="flex items-center justify-between mb-2">
            <span className="text-xs uppercase tracking-wider font-bold text-omega-stone">Payment plan</span>
            <button onClick={addRow} className="inline-flex items-center gap-1 text-xs font-semibold text-omega-orange hover:text-omega-dark">
              <Plus className="w-3.5 h-3.5" /> Add installment
            </button>
          </div>
          <div className="space-y-2">
            {rows.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  value={r.label}
                  onChange={(e) => setRow(i, 'label', e.target.value)}
                  placeholder={`Installment ${i + 1}`}
                  className="flex-1 min-w-0 px-2.5 py-2 rounded-lg border border-gray-200 focus:border-omega-orange outline-none text-sm"
                />
                <div className="relative w-16 flex-shrink-0">
                  <input
                    type="number" inputMode="decimal" min="0" max="100"
                    value={r.percent}
                    onChange={(e) => setRow(i, 'percent', e.target.value)}
                    placeholder="0"
                    className="w-full pr-5 pl-2 py-2 rounded-lg border border-gray-200 focus:border-omega-orange outline-none text-sm text-right tabular-nums"
                  />
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 text-omega-stone text-xs">%</span>
                </div>
                <span className="w-24 flex-shrink-0 text-right text-sm tabular-nums text-omega-stone">
                  {money(((Number(r.percent) || 0) / 100) * total)}
                </span>
                <button onClick={() => removeRow(i)} className="p-1 text-omega-stone hover:text-red-600 flex-shrink-0" title="Remove installment">
                  <X className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
          <div className={`mt-3 flex justify-between text-xs font-bold ${pctOk ? 'text-omega-success' : 'text-red-600'}`}>
            <span>Sum of percentages</span>
            <span className="tabular-nums">{sumShown}% {pctOk ? '✓' : '— must equal 100%'}</span>
          </div>
          {!labelsOk && <p className="text-[11px] text-red-600 mt-1">Every installment needs a label.</p>}
        </div>
        <div className="px-6 py-4 border-t border-gray-200 flex justify-end gap-2 sticky bottom-0 bg-white">
          <button onClick={onClose} className="px-4 py-2 rounded-xl border border-gray-200 text-sm font-semibold text-omega-charcoal hover:bg-gray-50">
            Cancel
          </button>
          <button
            onClick={confirm}
            disabled={saving || !valid}
            className="px-4 py-2 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Confirm & Continue'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Math-check chip (Step 3 header) ───────────────────────────
// Second of 3 math-check layers. Shows a green badge when the
// numbers all tie out, red when any source diverges. Compares:
//   * Sum of picked estimates' total_amount
//   * Sum of paymentPlan installment amounts
//   * estimate.total_amount (the merged value EstimateFlow passes
//     into ContractTemplate)
// Tolerance: $1, to absorb rounding noise on percent → amount.
function MathCheckChip({ estimate, paymentPlan, approvedEstimates, pickedEstimateIds }) {
  const sumOfPicked = (approvedEstimates || [])
    .filter((e) => (pickedEstimateIds || []).includes(e.id))
    .reduce((s, e) => s + (Number(e.total_amount) || 0), 0);
  const sumOfPlan = Array.isArray(paymentPlan)
    ? paymentPlan.reduce((s, p) => s + (Number(p?.amount) || 0), 0)
    : 0;
  const estTotal = Number(estimate?.total_amount) || 0;

  // When the user is on a legacy contract with no picked ids, fall
  // back to comparing just plan vs estimate.
  const refTotal = sumOfPicked > 0 ? sumOfPicked : estTotal;
  if (refTotal === 0) {
    // Neutral / "nothing to check" state — show explicit info so the
    // user doesn't wonder why no chip rendered.
    return (
      <div className="mb-4 px-4 py-3 rounded-xl border border-gray-200 bg-gray-50 flex items-start gap-3 text-omega-stone">
        <Info className="w-5 h-5 flex-shrink-0 mt-0.5" />
        <div className="text-sm">
          <p className="font-semibold leading-snug">Nothing to math-check yet</p>
          <p className="text-xs mt-1">
            Go back to <strong>Select Estimates</strong> and pick at least one approved estimate before sending.
          </p>
        </div>
      </div>
    );
  }

  const planOk = Math.abs(sumOfPlan - refTotal) <= 1;
  const estOk  = sumOfPicked === 0 || Math.abs(estTotal - sumOfPicked) <= 1;
  const allOk  = planOk && estOk;

  return (
    <div
      className={`mb-4 px-4 py-3 rounded-xl border flex items-start gap-3 ${
        allOk
          ? 'bg-green-50 border-green-300 text-green-900'
          : 'bg-red-50 border-red-300 text-red-900'
      }`}
      role="status"
    >
      {allOk ? (
        <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
      ) : (
        <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
      )}
      <div className="text-sm flex-1">
        <p className="font-semibold leading-snug">
          {allOk ? 'Math check passed' : 'Math check FAILED'}
        </p>
        <p className="text-xs mt-1 leading-relaxed">
          {pickedEstimateIds?.length > 0 && (
            <>{pickedEstimateIds.length} estimate{pickedEstimateIds.length === 1 ? '' : 's'} = <strong>${sumOfPicked.toLocaleString()}</strong>{' · '}</>
          )}
          {paymentPlan?.length > 0 && (
            <>{paymentPlan.length} installment{paymentPlan.length === 1 ? '' : 's'} = <strong>${sumOfPlan.toLocaleString()}</strong>{' · '}</>
          )}
          estimate total = <strong>${estTotal.toLocaleString()}</strong>
        </p>
        {!allOk && (
          <p className="text-xs mt-1 font-medium">
            Re-pick estimates or refresh the page to recompute before sending.
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Re-pick Estimates button (Step 3) ─────────────────────────
// Lets Attila go back to Step 2 to change the selection. Two-click
// confirmation when an envelope is already pending — that envelope
// must be voided manually in DocuSign after the re-pick. We never
// auto-void here because that's a destructive action that should
// happen explicitly in DocuSign's UI with a reason attached.
function RePickEstimatesButton({ hasEnvelope, onConfirm }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <div className="mb-4 flex items-center gap-2 flex-wrap">
        <button
          onClick={() => setConfirming(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-omega-orange/40 hover:border-omega-orange text-omega-orange hover:bg-omega-pale text-xs font-semibold"
          title="Go back to Step 2 and change which estimates feed this contract"
        >
          <RotateCw className="w-3.5 h-3.5" /> Re-pick estimates
        </button>
      </div>
    );
  }
  return (
    <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-3 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 text-amber-700 flex-shrink-0 mt-0.5" />
      <div className="flex-1 text-sm text-amber-900">
        <p className="font-semibold">Are you sure?</p>
        <p className="text-xs mt-0.5">
          Going back to Select Estimates means you'll need to send a new envelope.
          {hasEnvelope && ' The current envelope must be voided in DocuSign first — we do not void it for you.'}
        </p>
      </div>
      <div className="flex gap-1.5 flex-shrink-0">
        <button
          onClick={() => setConfirming(false)}
          className="px-3 py-1.5 rounded-lg text-omega-stone hover:bg-amber-100 text-xs font-semibold"
        >
          Cancel
        </button>
        <button
          onClick={() => { setConfirming(false); onConfirm(); }}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold"
        >
          <RotateCw className="w-3.5 h-3.5" /> Yes, re-pick
        </button>
      </div>
    </div>
  );
}

function ManualAdvancePinModal({ user, onClose, onConfirm }) {
  const [pin, setPin] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');

  async function handleConfirm() {
    if (!pin.trim()) { setError('Enter your PIN'); return; }
    setVerifying(true);
    setError('');
    try {
      const result = await validateUserPinDetailed({ name: user?.name, role: user?.role }, pin);
      if (result.ok) {
        await onConfirm();
      } else {
        setError(PIN_ERRORS[result.reason] || 'Invalid PIN');
      }
    } catch {
      setError('Verification failed — try again');
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm mx-4 p-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="flex-shrink-0 w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center">
            <CheckCircle2 className="w-5 h-5 text-amber-600" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-omega-charcoal">Mark as Signed Manually</h3>
            <p className="text-xs text-omega-stone mt-0.5">Enter your PIN to confirm.</p>
          </div>
        </div>
        <p className="text-xs text-omega-stone mb-4">
          Use this only if the client signed outside of DocuSign (e.g. printed and mailed). This will advance the flow to Invoice & Deposit.
        </p>
        <input
          type="password"
          inputMode="numeric"
          maxLength={6}
          autoFocus
          value={pin}
          onChange={(e) => { setPin(e.target.value); setError(''); }}
          onKeyDown={(e) => e.key === 'Enter' && handleConfirm()}
          placeholder="Your PIN"
          className="w-full px-3 py-2.5 rounded-lg border border-gray-200 text-sm mb-2 focus:outline-none focus:border-omega-orange text-center tracking-widest"
        />
        {error && <p className="text-xs text-red-500 mb-2 text-center">{error}</p>}
        <div className="flex gap-3 justify-end mt-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-semibold text-omega-slate hover:bg-gray-100 transition-colors">
            Cancel
          </button>
          <button
            onClick={handleConfirm}
            disabled={verifying}
            className="px-4 py-2 rounded-lg text-sm font-semibold bg-omega-orange text-white hover:bg-omega-dark transition-colors disabled:opacity-60"
          >
            {verifying ? 'Verifying…' : 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}

const PIN_ERRORS = {
  wrong_pin:     'Wrong PIN — try again.',
  role_mismatch: 'PIN matches a different role.',
  name_mismatch: 'PIN belongs to another user.',
  query_failed:  'Network error — try again.',
};

// ─── Step 5: Per-installment invoicing ───────────────────────────
// One row per `payment_milestones` entry. Each row gets:
//   * Editable due_date (Brenda must set this before sending).
//   * Send button — generates PDF (html2pdf), uploads, emails. Locks
//     to `Sent {date}` after the first click; a separate Resend
//     button (with double-click confirmation) sits next to it.
//   * Mark Received — full-amount mark for the common case; partial /
//     account selection still happens in the Finance area.
// When every row is `paid`, the parent flips pipeline_status to
// 'completed' and we show the celebration block instead of the list.
function Step5Invoices({
  contract, job, perms, milestones, loading, otherOpen = false,
  sendingMilestoneId, confirmResendId, onConfirmResendChange,
  onSend, onMarkReceived, onUpdateDueDate,
}) {
  // The "Job Completed" block only when nothing is open anywhere — an
  // estimate billed without a contract may still have installments due.
  const allPaid = milestones.length > 0 && milestones.every((m) => m.status === 'paid') && !otherOpen;
  const sentCount = milestones.filter((m) => !!m.invoice_sent_at).length;
  const paidCount = milestones.filter((m) => m.status === 'paid').length;

  if (!contract?.signed_at) {
    return (
      <section className="bg-white rounded-xl border border-gray-200 p-6">
        <h2 className="text-lg font-bold text-omega-charcoal mb-4">Invoice & Deposit</h2>
        <p className="text-sm text-omega-warning">Contract must be signed before sending invoices.</p>
      </section>
    );
  }

  return (
    <section className="bg-white rounded-xl border border-gray-200 p-4 md:p-6">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
        <h2 className="text-lg font-bold text-omega-charcoal">Invoice &amp; Deposit</h2>
        {milestones.length > 0 && (
          <p className="text-xs text-omega-stone">
            {sentCount} of {milestones.length} sent · {paidCount} of {milestones.length} received
          </p>
        )}
      </div>

      {/* Summary */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">Contract Total</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">${Number(contract.total_amount || 0).toLocaleString()}</p>
        </div>
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">Signed</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">{new Date(contract.signed_at).toLocaleDateString()}</p>
        </div>
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">Installments</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">{milestones.length || '—'}</p>
        </div>
      </div>

      {!perms.canSendInvoice && (
        <div className="mb-4 flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200">
          <Info className="w-4 h-4 text-blue-700 mt-0.5" />
          <p className="text-sm text-blue-900">Invoices are sent by the Operations team.</p>
        </div>
      )}

      {allPaid ? (
        <div className="rounded-2xl border-2 border-omega-success bg-green-50 p-8 flex flex-col items-center text-center gap-3">
          <PartyPopper className="w-12 h-12 text-omega-success" />
          <p className="text-xl font-bold text-omega-success">Job Completed</p>
          <p className="text-sm text-omega-slate max-w-md">
            All installments have been received. The job has been moved to <strong>Completed</strong> on the pipeline.
          </p>
        </div>
      ) : loading ? (
        <p className="text-sm text-omega-stone py-8 text-center">Loading installments…</p>
      ) : milestones.length === 0 ? (
        <p className="text-sm text-omega-warning py-8 text-center">
          No installments found yet. The DocuSign webhook materializes them on signing — try refreshing in a few seconds.
        </p>
      ) : (
        <MilestoneList
          milestones={milestones}
          perms={perms}
          sendingMilestoneId={sendingMilestoneId}
          confirmResendId={confirmResendId}
          onConfirmResendChange={onConfirmResendChange}
          onSend={onSend}
          onMarkReceived={onMarkReceived}
          onUpdateDueDate={onUpdateDueDate}
        />
      )}
    </section>
  );
}

// The installments table (desktop) / cards (mobile) — shared by the
// contract block and the "billed without a contract" estimate blocks.
function MilestoneList({
  milestones, perms, sendingMilestoneId, confirmResendId,
  onConfirmResendChange, onSend, onMarkReceived, onUpdateDueDate,
}) {
  const rowProps = (m, idx) => ({
    key: m.id,
    index: idx + 1,
    // "Deposit" tag only when there is a plan — a single installment (a
    // change order due on signing) is not a deposit.
    isDeposit: milestones.length > 1 && idx === 0,
    milestone: m,
    perms,
    isSending: sendingMilestoneId === m.id,
    isConfirmingResend: confirmResendId === m.id,
    onConfirmResendChange,
    onSend,
    onMarkReceived,
    onUpdateDueDate,
  });
  return (
    <>
      {/* Desktop table */}
      <div className="hidden sm:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-omega-stone uppercase text-xs tracking-wider border-b border-gray-200">
            <tr>
              <th className="px-3 py-2 text-left w-10">#</th>
              <th className="px-3 py-2 text-left">Installment</th>
              <th className="px-3 py-2 text-right">Amount</th>
              <th className="px-3 py-2 text-left">Due Date</th>
              <th className="px-3 py-2 text-center">Status</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {milestones.map((m, idx) => { const { key, ...p } = rowProps(m, idx); return <MilestoneRow key={key} {...p} />; })}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <div className="sm:hidden space-y-3">
        {milestones.map((m, idx) => { const { key, ...p } = rowProps(m, idx); return <MilestoneCard key={key} {...p} />; })}
      </div>
    </>
  );
}

// A signed change order / Survey & Plans agreement read as an estimate, so
// the invoice PDF lists its items like any scope of work.
function coAsEstimate(co) {
  const items = coItems(co).map((it, idx) => ({
    id: `${co.id}-${idx}`,
    description: it.title || '',
    scope: it.details || '',
    price: Number(it.price) || 0,
  }));
  return {
    id: co.id,
    total_amount: Number(co.amount) || 0,
    display_mode: coPriceMode(co) === 'single' ? 'single' : 'breakdown',
    sections: [{ id: co.id, title: coNumberLabel(co), items }],
  };
}

// Step 5 header when the job has no contract in the app (contract closed
// outside it): the contract steps are skipped and only the installments
// below are invoiced — nothing goes to the client until Send is clicked.
function NoContractInvoicesHeader({ loading, blocks, perms, onBackToContract }) {
  const rows = blocks.flatMap((b) => b.milestones);
  const sentCount = rows.filter((m) => !!m.invoice_sent_at).length;
  const paidCount = rows.filter((m) => m.status === 'paid').length;
  return (
    <section className="bg-white rounded-xl border border-gray-200 p-4 md:p-6">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-lg font-bold text-omega-charcoal">Invoice &amp; Deposit</h2>
        {rows.length > 0 && (
          <p className="text-xs text-omega-stone">
            {sentCount} of {rows.length} sent · {paidCount} of {rows.length} received
          </p>
        )}
      </div>
      <div className="mt-3 flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200">
        <Info className="w-4 h-4 text-blue-700 mt-0.5 flex-shrink-0" />
        <p className="text-sm text-blue-900">
          No contract in the app — this job is billed directly. The contract steps are skipped and
          <strong> nothing is sent to the client</strong> unless you click <strong>Send</strong> on an installment.
        </p>
      </div>
      {!perms.canSendInvoice && (
        <div className="mt-3 flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200">
          <Info className="w-4 h-4 text-blue-700 mt-0.5" />
          <p className="text-sm text-blue-900">Invoices are sent by the Operations team.</p>
        </div>
      )}
      {loading && !rows.length && <p className="text-sm text-omega-stone pt-6 text-center">Loading installments…</p>}
      {!loading && !blocks.length && (
        <p className="text-sm text-omega-warning pt-6 text-center">No installments to invoice yet.</p>
      )}
      {onBackToContract && (
        <button
          onClick={onBackToContract}
          className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-omega-stone hover:text-omega-orange"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Select Estimates
        </button>
      )}
    </section>
  );
}

// One billable document besides the contract — an approved estimate billed
// WITHOUT a contract (estimates.bill_direct) or a signed change order /
// Survey & Plans agreement: its own installments, invoiced and marked
// received like the contract's.
function SourceInvoices({
  tag, subtitle, totalLabel, total, dateLabel, date, milestones, perms,
  sendingMilestoneId, confirmResendId, onConfirmResendChange,
  onSend, onMarkReceived, onUpdateDueDate,
}) {
  const sentCount = milestones.filter((m) => !!m.invoice_sent_at).length;
  const paidCount = milestones.filter((m) => m.status === 'paid').length;
  const approvedOn = date;
  return (
    <section className="mt-4 bg-white rounded-xl border border-gray-200 p-4 md:p-6">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
        <div className="min-w-0">
          <h2 className="text-lg font-bold text-omega-charcoal">{tag}</h2>
          <p className="text-xs text-omega-stone">{subtitle}</p>
        </div>
        {milestones.length > 0 && (
          <p className="text-xs text-omega-stone">
            {sentCount} of {milestones.length} sent · {paidCount} of {milestones.length} received
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">{totalLabel}</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">${Number(total || 0).toLocaleString()}</p>
        </div>
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">{dateLabel}</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">
            {approvedOn ? new Date(String(approvedOn).length === 10 ? `${approvedOn}T12:00:00` : approvedOn).toLocaleDateString() : '—'}
          </p>
        </div>
        <div className="p-4 rounded-lg bg-omega-cloud">
          <p className="text-xs text-omega-stone uppercase font-semibold">Installments</p>
          <p className="text-lg font-bold text-omega-charcoal mt-1">{milestones.length || '—'}</p>
        </div>
      </div>

      {milestones.length === 0 ? (
        <p className="text-sm text-omega-warning py-6 text-center">No installments yet — refresh in a few seconds.</p>
      ) : (
        <MilestoneList
          milestones={milestones}
          perms={perms}
          sendingMilestoneId={sendingMilestoneId}
          confirmResendId={confirmResendId}
          onConfirmResendChange={onConfirmResendChange}
          onSend={onSend}
          onMarkReceived={onMarkReceived}
          onUpdateDueDate={onUpdateDueDate}
        />
      )}
    </section>
  );
}

// Approved estimates that are in no contract and have no installments —
// e.g. a second estimate signed after the contract. One click bills it
// here (no new contract); its payment plan becomes the installments.
function UnbilledEstimates({ estimates, perms, saving, onBill }) {
  if (!estimates?.length) return null;
  return (
    <section className="mt-4 rounded-xl border border-amber-200 bg-amber-50/60 p-4 md:p-5">
      <p className="text-sm font-bold text-amber-900 flex items-center gap-2">
        <Info className="w-4 h-4" /> Approved {estimates.length === 1 ? 'estimate' : 'estimates'} with no installments yet
      </p>
      <p className="text-xs text-amber-900/80 mt-1">
        Not in any contract, so nothing can be invoiced for {estimates.length === 1 ? 'it' : 'them'}. Bill {estimates.length === 1 ? 'it' : 'them'} here without a new contract — the estimate&apos;s payment plan becomes the installments.
      </p>
      <ul className="mt-3 space-y-2">
        {estimates.map((e) => {
          const tag = e.estimate_number ? `OM-${e.estimate_number}` : 'Estimate';
          const plan = (Array.isArray(e.payment_plan) ? e.payment_plan : []).filter((p) => Number(p?.percent) > 0 || Number(p?.amount) > 0);
          return (
            <li key={e.id} className="flex items-center justify-between gap-3 flex-wrap rounded-lg bg-white border border-amber-200 px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-bold text-omega-charcoal">
                  {tag} <span className="font-semibold tabular-nums">· ${Number(e.total_amount || 0).toLocaleString()}</span>
                </p>
                <p className="text-xs text-omega-stone mt-0.5">
                  {e.signed_at ? `Signed ${new Date(e.signed_at).toLocaleDateString()}` : e.approved_at ? `Approved ${new Date(e.approved_at).toLocaleDateString()}` : 'Approved'}
                  {plan.length > 0 && ` · ${plan.length} installment${plan.length === 1 ? '' : 's'}: ${plan.map((p) => p.label).filter(Boolean).join(' / ')}`}
                </p>
              </div>
              {perms.canSendInvoice && (
                <button
                  onClick={() => onBill(e)}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-omega-orange hover:bg-omega-dark text-white text-xs font-semibold disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" /> Bill installments here
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function MilestoneRow({
  index, milestone, perms, isSending, isConfirmingResend, isDeposit,
  onConfirmResendChange, onSend, onMarkReceived, onUpdateDueDate,
}) {
  const status = effectiveStatus(milestone);
  const isFirst = isDeposit ?? index === 1;
  const sentAt = milestone.invoice_sent_at ? new Date(milestone.invoice_sent_at) : null;
  const remaining = Number(milestone.due_amount || 0) - Number(milestone.received_amount || 0);
  const isPaid = milestone.status === 'paid';
  const canSend = perms.canSendInvoice && !!milestone.due_date && !isSending && !isPaid;

  const statusPill = isPaid ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-green-100 text-green-800 text-xs font-semibold">
      <CheckCircle2 className="w-3 h-3" /> Received
    </span>
  ) : milestone.status === 'partial' ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-amber-100 text-amber-800 text-xs font-semibold">
      Partial
    </span>
  ) : status === 'overdue' ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-red-100 text-red-800 text-xs font-semibold">
      <AlertTriangle className="w-3 h-3" /> Overdue
    </span>
  ) : sentAt ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-blue-100 text-blue-800 text-xs font-semibold">
      Sent
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-gray-100 text-gray-700 text-xs font-semibold">
      Pending
    </span>
  );

  return (
    <tr className="align-middle">
      <td className="px-3 py-3 text-omega-stone text-xs font-mono">{index}</td>
      <td className="px-3 py-3">
        <div className="font-semibold text-omega-charcoal">
          {milestone.label || `Installment ${index}`}
          {isFirst && <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-omega-orange/10 text-omega-orange tracking-wider">Deposit</span>}
        </div>
        {sentAt && (
          <div className="text-xs text-omega-stone mt-0.5">
            Sent {sentAt.toLocaleDateString()}
          </div>
        )}
      </td>
      <td className="px-3 py-3 text-right font-semibold text-omega-charcoal tabular-nums whitespace-nowrap">
        ${Number(milestone.due_amount || 0).toLocaleString()}
      </td>
      <td className="px-3 py-3">
        <input
          type="date"
          value={milestone.due_date || ''}
          onChange={(e) => onUpdateDueDate(milestone.id, e.target.value)}
          disabled={!perms.canSendInvoice || isPaid}
          className="px-2 py-1.5 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-omega-orange disabled:bg-gray-50 disabled:text-omega-stone"
        />
      </td>
      <td className="px-3 py-3 text-center">{statusPill}</td>
      <td className="px-3 py-3">
        <div className="flex items-center justify-end gap-2 flex-wrap">
          {/* Send / Sent display */}
          {sentAt ? (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-omega-success">
              <Check className="w-3.5 h-3.5" /> Sent
            </span>
          ) : (
            <button
              onClick={() => onSend(milestone, false)}
              disabled={!canSend}
              title={!milestone.due_date ? 'Set a due date first' : ''}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-omega-orange hover:bg-omega-dark text-white text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Send className="w-3.5 h-3.5" /> {isSending ? 'Sending…' : 'Send'}
            </button>
          )}

          {/* Resend (only after a first send, with double-click confirm) */}
          {sentAt && perms.canSendInvoice && !isPaid && (
            isConfirmingResend ? (
              <span className="inline-flex items-center gap-1">
                <button
                  onClick={() => onSend(milestone, true)}
                  disabled={isSending}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold disabled:opacity-60"
                >
                  <RotateCw className="w-3.5 h-3.5" /> {isSending ? 'Resending…' : 'Confirm resend'}
                </button>
                <button
                  onClick={() => onConfirmResendChange(null)}
                  className="px-2 py-1.5 rounded-lg text-omega-stone hover:bg-gray-100 text-xs font-semibold"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                onClick={() => onConfirmResendChange(milestone.id)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-amber-300 text-amber-700 hover:bg-amber-50 text-xs font-semibold"
                title="Re-send the invoice email to the client"
              >
                <RotateCw className="w-3.5 h-3.5" /> Resend
              </button>
            )
          )}

          {/* Received */}
          {isPaid ? (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-omega-success">
              <Check className="w-3.5 h-3.5" /> Received
            </span>
          ) : (
            <button
              onClick={() => onMarkReceived(milestone)}
              disabled={!perms.canSendInvoice || remaining <= 0}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-omega-success hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Received
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

// Mobile card view for a single milestone (used in Step 5 on small screens).
function MilestoneCard({
  index, milestone, perms, isSending, isConfirmingResend, isDeposit,
  onConfirmResendChange, onSend, onMarkReceived, onUpdateDueDate,
}) {
  const status = effectiveStatus(milestone);
  const isFirst = isDeposit ?? index === 1;
  const sentAt = milestone.invoice_sent_at ? new Date(milestone.invoice_sent_at) : null;
  const remaining = Number(milestone.due_amount || 0) - Number(milestone.received_amount || 0);
  const isPaid = milestone.status === 'paid';
  const canSend = perms.canSendInvoice && !!milestone.due_date && !isSending && !isPaid;

  const statusPill = isPaid ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-green-100 text-green-800 text-xs font-semibold"><CheckCircle2 className="w-3 h-3" /> Received</span>
  ) : milestone.status === 'partial' ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-amber-100 text-amber-800 text-xs font-semibold">Partial</span>
  ) : status === 'overdue' ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-red-100 text-red-800 text-xs font-semibold"><AlertTriangle className="w-3 h-3" /> Overdue</span>
  ) : sentAt ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-blue-100 text-blue-800 text-xs font-semibold">Sent</span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-gray-100 text-gray-700 text-xs font-semibold">Pending</span>
  );

  return (
    <div className={`rounded-xl border p-4 ${isPaid ? 'border-green-200 bg-green-50' : status === 'overdue' ? 'border-red-200 bg-red-50' : 'border-gray-200 bg-white'}`}>
      {/* Top row: label + amount */}
      <div className="flex items-start justify-between gap-2 mb-3">
        <div>
          <p className="text-sm font-bold text-omega-charcoal">
            #{index} · {milestone.label || `Installment ${index}`}
            {isFirst && <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-omega-orange/10 text-omega-orange tracking-wider">Deposit</span>}
          </p>
          {sentAt && <p className="text-xs text-omega-stone mt-0.5">Sent {sentAt.toLocaleDateString()}</p>}
        </div>
        <div className="text-right flex-shrink-0">
          <p className="text-base font-black text-omega-charcoal tabular-nums">${Number(milestone.due_amount || 0).toLocaleString()}</p>
          {statusPill}
        </div>
      </div>

      {/* Due date */}
      <div className="mb-3">
        <label className="text-[10px] uppercase tracking-wider text-omega-stone font-semibold block mb-1">Due Date</label>
        <input
          type="date"
          value={milestone.due_date || ''}
          onChange={(e) => onUpdateDueDate(milestone.id, e.target.value)}
          disabled={!perms.canSendInvoice || isPaid}
          className="w-full px-3 py-2 rounded-lg border border-gray-200 text-sm focus:outline-none focus:border-omega-orange disabled:bg-gray-50 disabled:text-omega-stone"
        />
      </div>

      {/* Action buttons */}
      <div className="flex flex-col gap-2">
        {!isPaid && (
          <>
            {sentAt ? (
              isConfirmingResend ? (
                <div className="flex gap-2">
                  <button onClick={() => onSend(milestone, true)} disabled={isSending}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-amber-500 text-white text-sm font-semibold disabled:opacity-60">
                    <RotateCw className="w-4 h-4" /> {isSending ? 'Resending…' : 'Confirm Resend'}
                  </button>
                  <button onClick={() => onConfirmResendChange(null)}
                    className="px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-omega-stone">Cancel</button>
                </div>
              ) : (
                <button onClick={() => onConfirmResendChange(milestone.id)}
                  className="inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl border border-amber-300 text-amber-700 text-sm font-semibold">
                  <RotateCw className="w-4 h-4" /> Resend Invoice
                </button>
              )
            ) : (
              <button onClick={() => onSend(milestone, false)} disabled={!canSend}
                title={!milestone.due_date ? 'Set a due date first' : ''}
                className="inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed">
                <Send className="w-4 h-4" /> {isSending ? 'Sending…' : 'Send Invoice'}
              </button>
            )}
            <button onClick={() => onMarkReceived(milestone)} disabled={!perms.canSendInvoice || remaining <= 0}
              className="inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-omega-success hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed">
              <CheckCircle2 className="w-4 h-4" /> Mark as Received
            </button>
          </>
        )}
        {isPaid && (
          <div className="flex items-center justify-center gap-1.5 py-2.5 text-sm font-semibold text-omega-success">
            <CheckCircle2 className="w-4 h-4" /> Payment Received
          </div>
        )}
      </div>
    </div>
  );
}
