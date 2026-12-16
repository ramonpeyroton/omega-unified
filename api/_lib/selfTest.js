// Daily self-test — the "robot" that checks the app from the inside
// (2026-11-27). Runs once a day from the tick (first tick after 6am NY) and
// on demand with ?task=selftest. Read-only except for two scratch writes
// (one app_settings key, one file under _selftest/) that it cleans up.
//
// What it catches:
//   site      the published page and its JavaScript bundle load
//   functions every serverless function starts (a broken import = HTTP 500)
//   schema    the columns the main screens read exist — the classic
//             "migration not applied" bug
//   database  write + read back
//   files     upload + public download + delete
//
// It does NOT click through screens (no browser, no login). A failure is
// texted once a day (see runDailySelfTest) and kept in app_settings
// 'system.selftest' so it can be read later.

import { supabase } from './supabase.js';
import { sendSms } from './health.js';

const APP_URL = (process.env.PUBLIC_APP_URL || 'https://omega-unified.vercel.app').replace(/\/$/, '');
const RESULT_KEY = 'system.selftest';
const PING_KEY = 'system.selftest_ping';

// Columns each main screen depends on. Keep in sync when a screen starts
// reading a new column — a missing one here is exactly what this test is for.
const SCHEMA = {
  'jobs (pipeline, my leads, alerts)': ['jobs', 'id, client_name, client_email, client_phone, address, city, unit_number, service, additional_services, lead_source, pipeline_status, in_pipeline, lead_owner, assigned_to, salesperson_name, preferred_visit_date, lead_date, created_at, last_touch_at, last_touch_note, stage_entered_at, lost_reason, phase_data, cover_photo_url, chat_members, last_chat_message_at, external_lead_id, created_by'],
  'calendar + follow-ups': ['calendar_events', 'id, kind, title, starts_at, ends_at, all_day, job_id, notes, visit_status, done_at, done_by, done_note, assigned_to_name, assigned_to_names, location, created_by_name'],
  'estimates': ['estimates', 'id, job_id, status, sections, display_mode, total_amount, discount_type, discount_value, discount_label, photos, bill_direct, sent_at, signed_at'],
  'contracts': ['contracts', 'id, job_id, status, total_amount, signed_at, payment_plan, docusign_envelope_id'],
  'payments (finance)': ['payment_milestones', 'id, contract_id, estimate_id, change_order_id, job_id, label, due_amount, due_date, status, received_amount, received_at, invoice_sent_at, invoice_doc_id, order_idx'],
  'change orders': ['change_orders', 'id, job_id, title, items, price_mode, amount, status, description'],
  'bills': ['bills', 'id, label, amount, due_date, status, paid_at'],
  'chat (daily logs)': ['chat_messages', 'id, job_id, author_name, body, attachments, mentions, created_at'],
  'documents': ['job_documents', 'id, job_id, folder, title, photo_url, uploaded_by, created_at'],
  'notifications': ['notifications', 'id, job_id, recipient_role, type, title, message, seen'],
  'users': ['users', 'id, name, role, phone, active, username'],
  'subcontractors': ['subcontractors', 'id, name, contact_name, phone'],
  'purchase lists': ['purchase_lists', 'id, job_id, status'],
  'audit log': ['audit_log', 'id, timestamp, user_name, action, entity_type, details'],
  'scope of work': ['scopes_of_work', 'id, job_id, status, version, data, updated_by, updated_at, approved_by, approved_at'],
  'scope of work history': ['scope_of_work_history', 'id, scope_id, job_id, version, action, summary, user_name, usage, snapshot, created_at'],
  'error log': ['client_errors', 'id, created_at, message, url, user_name'],
};

const FUNCTIONS = [
  'ai-proxy', 'docusign-webhook', 'docusign/status', 'email/status', 'sales/sent-stats', 'send-estimate',
  'send-invoice', 'send-visit-notification', 'sign-estimate', 'transcribe', 'twilio-send',
];

async function step(failures, name, fn) {
  try {
    await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout (20s)')), 20_000))]);
  } catch (e) {
    failures.push({ check: name, error: String(e?.message || e).slice(0, 200) });
  }
}

export async function runSelfTest() {
  const failures = [];
  const started = Date.now();
  if (!supabase) return { ok: false, failures: [{ check: 'server', error: 'Supabase not configured' }] };

  await Promise.all([
    step(failures, 'site: page + bundle', async () => {
      const page = await fetch(`${APP_URL}/`, { cache: 'no-store' });
      if (!page.ok) throw new Error(`page HTTP ${page.status}`);
      const html = await page.text();
      const js = html.match(/\/assets\/index-[^"']+\.js/)?.[0];
      if (!js) throw new Error('no script bundle in the page');
      const bundle = await fetch(`${APP_URL}${js}`);
      const size = (await bundle.arrayBuffer()).byteLength;
      if (!bundle.ok || size < 200_000) throw new Error(`bundle HTTP ${bundle.status}, ${size} bytes`);
    }),
    ...FUNCTIONS.map((f) => step(failures, `function: ${f}`, async () => {
      // A plain GET: every function answers 4xx (wrong method / no secret)
      // when healthy; 5xx or 404 means it is broken or missing.
      const r = await fetch(`${APP_URL}/api/${f}`, { method: 'GET' });
      if (r.status >= 500 || r.status === 404) throw new Error(`HTTP ${r.status}`);
    })),
    ...Object.entries(SCHEMA).map(([name, [table, cols]]) => step(failures, `schema: ${name}`, async () => {
      const { error } = await supabase.from(table).select(cols).limit(1);
      if (error) throw new Error(error.message);
    })),
    step(failures, 'database: write + read', async () => {
      const value = `ping-${started}`;
      const up = await supabase.from('app_settings')
        .upsert({ key: PING_KEY, value, updated_at: new Date().toISOString(), updated_by: 'selftest' }, { onConflict: 'key' });
      if (up.error) throw new Error(up.error.message);
      const { data, error } = await supabase.from('app_settings').select('value').eq('key', PING_KEY).maybeSingle();
      if (error) throw new Error(error.message);
      if (data?.value !== value) throw new Error('read back a different value');
    }),
    step(failures, 'files: upload + download + delete', async () => {
      const path = `_selftest/ping-${started}.txt`;
      const body = `omega selftest ${started}`;
      const bucket = supabase.storage.from('job-documents');
      const up = await bucket.upload(path, new Blob([body], { type: 'text/plain' }), { upsert: true, contentType: 'text/plain' });
      if (up.error) throw new Error(`upload: ${up.error.message}`);
      try {
        const url = bucket.getPublicUrl(path).data?.publicUrl;
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok || (await r.text()) !== body) throw new Error(`public download HTTP ${r.status}`);
      } finally {
        await bucket.remove([path]);
      }
    }),
  ]);

  const result = { ok: failures.length === 0, failures, ms: Date.now() - started, at: new Date().toISOString() };
  try {
    await supabase.from('app_settings')
      .upsert({ key: RESULT_KEY, value: JSON.stringify(result), updated_at: result.at, updated_by: 'selftest' }, { onConflict: 'key' });
  } catch { /* the result is still returned */ }
  return result;
}

function nyNow(nowMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// Called from every tick: runs the test on the first tick after 6am NY and
// texts if it failed. Never throws.
export async function runDailySelfTest(nowMs = Date.now()) {
  try {
    const { day, hour } = nyNow(nowMs);
    if (hour < 6) return { status: 'too_early' };
    const { data } = await supabase.from('app_settings').select('value').eq('key', RESULT_KEY).maybeSingle();
    let last = {};
    try { last = JSON.parse(data?.value || '{}') || {}; } catch { last = {}; }
    if (last.at && nyNow(Date.parse(last.at)).day === day) return { status: 'done_today', ok: last.ok };
    const result = await runSelfTest();
    if (!result.ok) {
      const names = result.failures.map((f) => f.check).slice(0, 4).join('; ');
      await sendSms(`🤖 Omega app daily test: ${result.failures.length} problem${result.failures.length > 1 ? 's' : ''} — ${names}. Ask Claude "what did the daily test find?"`);
      await supabase.from('audit_log').insert([{ user_name: 'selftest', user_role: 'system', action: 'selftest.failed', entity_type: 'system', details: { failures: result.failures } }]);
    }
    return { status: 'ran', ok: result.ok, failures: result.failures.length };
  } catch (e) {
    console.error('[selftest] failed to run', e?.message || e);
    return { status: 'error', error: e?.message || 'selftest crashed' };
  }
}
