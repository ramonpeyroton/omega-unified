// Health check + watchdog (2026-11-27).
//
//   checkHealth()   → is the database / file storage / clock (and, with
//                     deep, e-mail + SMS providers) answering?
//   recordTick()    → heartbeat written by every ?task=reminders tick, so
//                     the health check can tell when the clock stopped.
//   runWatchdog()   → called from the tick: texts the owner of the app when
//                     something is failing for two ticks in a row, when it
//                     recovers, and when users hit a burst of screen errors
//                     (client_errors, migration 093).
//
// The clock is Supabase pg_cron (migration 093) calling ?task=reminders every
// 10 minutes. GitHub Actions (throttled to a few runs a day) calls
// ?task=health from OUTSIDE as the backstop: it fails — and GitHub e-mails —
// when the app, the database or the clock itself is down.
//
// State lives in app_settings (keys system.last_tick / system.health_state).
// Recipients: the active user whose name starts with "Ramon" plus the
// optional env HEALTH_ALERT_SMS_TO (comma separated) — no phone numbers in
// this public repo.

import { supabase } from './supabase.js';
import { backupConfigured, backupStatus, BACKUP_STALE_MS } from './backup.js';

const TICK_KEY = 'system.last_tick';
const STATE_KEY = 'system.health_state';
const CLOCK_STALE_MS = 45 * 60_000;
const ERROR_WINDOW_MS = 30 * 60_000;
const ERROR_BURST = 5;
const ERROR_ALERT_GAP_MS = 3 * 3_600_000;

const LABEL = {
  db: 'database', storage: 'file storage (photos/PDFs)', clock: 'automatic alerts clock',
  email: 'e-mail sending (Resend)', sms: 'SMS / WhatsApp (Twilio)',
  backup: 'off-site backup (no database copy in 2 days)',
};

async function timed(fn) {
  try {
    const ok = await Promise.race([
      fn(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
    ]);
    return ok !== false;
  } catch {
    return false;
  }
}

async function getSetting(key) {
  const { data, error } = await supabase.from('app_settings').select('value, updated_at').eq('key', key).maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}
async function setSetting(key, value) {
  const { error } = await supabase.from('app_settings')
    .upsert({ key, value, updated_at: new Date().toISOString(), updated_by: 'system' }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
}

export async function recordTick(nowMs = Date.now()) {
  if (!supabase) return;
  await setSetting(TICK_KEY, new Date(nowMs).toISOString());
}

export async function checkHealth({ deep = false, nowMs = Date.now() } = {}) {
  const checks = {};
  if (!supabase) return { ok: false, checks: { db: false } };

  let lastTick = null;
  [checks.db, checks.storage] = await Promise.all([
    timed(async () => {
      const { error } = await supabase.from('jobs').select('id').limit(1);
      if (error) throw new Error(error.message);
      lastTick = (await getSetting(TICK_KEY))?.value || null;
    }),
    timed(async () => {
      const { error } = await supabase.storage.from('job-documents').list('', { limit: 1 });
      if (error) throw new Error(error.message);
    }),
  ]);
  // No heartbeat yet (first deploy) is not a failure.
  checks.clock = !checks.db || !lastTick || nowMs - Date.parse(lastTick) < CLOCK_STALE_MS;

  if (deep) {
    const resendKey = (process.env.RESEND_API_KEY || '').trim();
    const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    [checks.email, checks.sms] = await Promise.all([
      timed(async () => {
        if (!resendKey) return false;
        const r = await fetch('https://api.resend.com/domains', { headers: { Authorization: `Bearer ${resendKey}` } });
        if (r.ok) return true;
        // A send-only key can't list domains, but the answer proves it is valid.
        const body = await r.text();
        return r.status === 401 && /restricted/i.test(body);
      }),
      timed(async () => {
        if (!sid || !token) return false;
        const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, {
          headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` },
        });
        return r.ok;
      }),
    ]);
  }
  return { ok: Object.values(checks).every(Boolean), checks, last_tick: lastTick };
}

function toE164(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

async function recipients() {
  const out = new Set();
  for (const n of (process.env.HEALTH_ALERT_SMS_TO || '').split(',')) {
    const e = toE164(n);
    if (e) out.add(e);
  }
  try {
    const { data } = await supabase.from('users').select('name, phone').eq('active', true);
    for (const u of data || []) {
      if (/^ramon\b/i.test((u.name || '').trim())) { const e = toE164(u.phone); if (e) out.add(e); }
    }
  } catch { /* env list still applies */ }
  return [...out];
}

export async function sendSms(body) {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const from = (process.env.TWILIO_PHONE_NUMBER || '').trim();
  if (!sid || !token || !from) return 0;
  let sent = 0;
  for (const to of await recipients()) {
    try {
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ From: from, To: to, Body: body }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (r.ok) sent++;
      else console.error('[health] sms failed', r.status);
    } catch (e) {
      console.error('[health] sms error', e?.message);
    }
  }
  return sent;
}

// Runs inside the tick. Never throws.
export async function runWatchdog(nowMs = Date.now()) {
  if (!supabase) return { status: 'no_supabase' };
  try {
    const health = await checkHealth({ deep: true, nowMs });
    // The tick that is running IS the clock — don't judge it here.
    const failing = Object.entries(health.checks).filter(([k, ok]) => !ok && k !== 'clock').map(([k]) => k);
    // Off-site backup went quiet (only once it has been set up and has run).
    if (backupConfigured()) {
      const b = await backupStatus();
      if (b.db_at && nowMs - Date.parse(b.db_at) > BACKUP_STALE_MS) failing.push('backup');
    }
    failing.sort();
    let state = {};
    try { state = JSON.parse((await getSetting(STATE_KEY))?.value || '{}') || {}; } catch { state = {}; }
    const sig = failing.join(',');
    const result = { status: 'ok', failing, sms: 0 };

    if (failing.length) {
      const streak = state.sig === sig ? (state.streak || 0) + 1 : 1;
      let alerted = state.sig === sig ? !!state.alerted : false;
      // Two ticks in a row (≈10 min) so a blip doesn't wake anybody up.
      if (streak >= 2 && !alerted) {
        result.sms += await sendSms(`⚠️ Omega app: problem with ${failing.map((k) => LABEL[k] || k).join(', ')}. Started around ${new Date(state.since || nowMs).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} NY.`);
        alerted = true;
        await supabase.from('audit_log').insert([{ user_name: 'watchdog', user_role: 'system', action: 'health.alert', entity_type: 'system', details: { failing } }]);
      }
      state = { ...state, sig, streak, alerted, since: state.sig === sig ? state.since : new Date(nowMs).toISOString() };
    } else {
      if (state.alerted) {
        result.sms += await sendSms('✅ Omega app: everything is back to normal.');
        await supabase.from('audit_log').insert([{ user_name: 'watchdog', user_role: 'system', action: 'health.recovered', entity_type: 'system', details: { was: state.sig } }]);
      }
      state = { ...state, sig: '', streak: 0, alerted: false, since: null };
    }

    // Burst of screen errors (client_errors, migration 093).
    const since = new Date(nowMs - ERROR_WINDOW_MS).toISOString();
    const { data: errs, error: errQ } = await supabase.from('client_errors')
      .select('message, user_name, url').gte('created_at', since).order('created_at', { ascending: false }).limit(200);
    if (!errQ && (errs || []).length >= ERROR_BURST
      && nowMs - (Date.parse(state.errors_alerted_at || '') || 0) > ERROR_ALERT_GAP_MS) {
      const people = [...new Set(errs.map((e) => e.user_name).filter(Boolean))];
      const top = String(errs[0].message || 'error').slice(0, 90);
      result.sms += await sendSms(`🐞 Omega app: ${errs.length} screen errors in the last 30 min${people.length ? ` (${people.slice(0, 3).join(', ')})` : ''}. Latest: "${top}"`);
      state.errors_alerted_at = new Date(nowMs).toISOString();
    }
    result.errors_30min = errQ ? null : (errs || []).length;

    await setSetting(STATE_KEY, JSON.stringify(state));
    return result;
  } catch (e) {
    console.error('[health] watchdog failed', e?.message || e);
    return { status: 'error', error: e?.message || 'watchdog failed' };
  }
}
