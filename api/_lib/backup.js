// Off-site backup (2026-11-27) — our own copy, outside Supabase, on top of
// the daily backup the Supabase Pro plan keeps for 7 days.
//
//   Database  once a day (first tick after 3am NY): every public table is
//             read through the API, gzipped and ENCRYPTED (AES-256-GCM, key
//             in env BACKUP_ENCRYPTION_KEY), then stored in Cloudflare R2 at
//             backups/db/<date>.json.gz.enc. The last 30 days are kept.
//             Decrypt with scripts/decrypt-backup.mjs.
//   Files     every tick copies the next batch of new storage files (photos,
//             PDFs, receipts) to R2 under backups/files/<bucket>/<path>, in
//             upload order, until it has caught up. Listing comes from the
//             backup_list_files() SQL function (migration 094).
//
// The R2 bucket is the one already used for chat videos. Files there are no
// more exposed than they already are in the public Supabase buckets; the
// database dump holds everything (clients, PINs, tokens), so it never leaves
// this function unencrypted.
//
// Does nothing until BACKUP_ENCRYPTION_KEY and the CLOUDFLARE_R2_* variables
// are set. State: app_settings 'system.backup'. Never throws.

import { createCipheriv, randomBytes, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { AwsClient } from 'aws4fetch';
import { supabase } from './supabase.js';

const STATE_KEY = 'system.backup';
const KEEP_DB_DAYS = 30;
const FILE_BATCH = 60;
const FILE_BUDGET_MS = 25_000;
const MAX_FILE_BYTES = 80 * 1024 * 1024;
export const BACKUP_STALE_MS = 50 * 3_600_000;

function env() {
  const e = {
    account: (process.env.CLOUDFLARE_R2_ACCOUNT_ID || '').trim(),
    accessKey: (process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || '').trim(),
    secretKey: (process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || '').trim(),
    bucket: (process.env.CLOUDFLARE_R2_BUCKET || '').trim(),
    key: (process.env.BACKUP_ENCRYPTION_KEY || '').trim(),
  };
  e.ready = !!(e.account && e.accessKey && e.secretKey && e.bucket && e.key);
  return e;
}

export function backupConfigured() {
  return env().ready;
}

function r2(e) {
  const aws = new AwsClient({ accessKeyId: e.accessKey, secretAccessKey: e.secretKey, service: 's3', region: 'auto' });
  const base = `https://${e.account}.r2.cloudflarestorage.com/${e.bucket}`;
  const url = (key) => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  return {
    async put(key, body, contentType) {
      const r = await aws.fetch(url(key), { method: 'PUT', body, headers: { 'Content-Type': contentType || 'application/octet-stream' } });
      if (!r.ok) throw new Error(`R2 PUT ${r.status}`);
    },
    async del(key) {
      await aws.fetch(url(key), { method: 'DELETE' });
    },
  };
}

// Any passphrase works: the AES key is its SHA-256.
function encrypt(buffer, passphrase) {
  const key = createHash('sha256').update(passphrase, 'utf8').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return Buffer.concat([Buffer.from('OMBK1'), iv, cipher.getAuthTag(), data]);
}

async function getState() {
  const { data } = await supabase.from('app_settings').select('value').eq('key', STATE_KEY).maybeSingle();
  try { return JSON.parse(data?.value || '{}') || {}; } catch { return {}; }
}
async function setState(state) {
  await supabase.from('app_settings')
    .upsert({ key: STATE_KEY, value: JSON.stringify(state), updated_at: new Date().toISOString(), updated_by: 'backup' }, { onConflict: 'key' });
}

export async function backupStatus() {
  if (!supabase) return {};
  return getState();
}

function nyNow(nowMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

async function dumpDatabase() {
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  // The API's own description lists every table (and its columns).
  const spec = await (await fetch(`${base}/rest/v1/`, { headers: { apikey: key, Authorization: `Bearer ${key}` } })).json();
  const tables = Object.keys(spec?.definitions || {}).sort();
  if (!tables.length) throw new Error('could not list tables');
  const out = { taken_at: new Date().toISOString(), schema: spec.definitions, tables: {}, errors: {} };
  let rows = 0;
  for (const t of tables) {
    const all = [];
    for (let from = 0; from < 2_000_000; from += 1000) {
      const { data, error } = await supabase.from(t).select('*').range(from, from + 999);
      if (error) { out.errors[t] = error.message; break; }
      all.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    out.tables[t] = all;
    rows += all.length;
  }
  return { json: out, tables: tables.length, rows, failed: Object.keys(out.errors) };
}

async function backupDatabase(e, store, state, nowMs) {
  const { day } = nyNow(nowMs);
  const dump = await dumpDatabase();
  const packed = encrypt(gzipSync(Buffer.from(JSON.stringify(dump.json))), e.key);
  const key = `backups/db/${day}.json.gz.enc`;
  await store.put(key, packed, 'application/octet-stream');
  const history = [...(state.db_history || []).filter((h) => h.key !== key), { key, day }];
  while (history.length > KEEP_DB_DAYS) {
    const old = history.shift();
    try { await store.del(old.key); } catch { /* try again another day */ }
  }
  return {
    ...state, db_at: new Date(nowMs).toISOString(), db_day: day, db_key: key, db_bytes: packed.length,
    db_tables: dump.tables, db_rows: dump.rows, db_failed_tables: dump.failed, db_history: history,
  };
}

async function backupFiles(store, state, nowMs) {
  const started = Date.now();
  const cursor = state.files_cursor || { created_at: '1970-01-01T00:00:00Z', id: '00000000-0000-0000-0000-000000000000' };
  const { data, error } = await supabase.rpc('backup_list_files', { after_created: cursor.created_at, after_id: cursor.id, lim: FILE_BATCH });
  if (error) return { ...state, files_error: error.message };
  let copied = 0, skipped = 0, last = cursor, outOfTime = false;
  for (const f of data || []) {
    if (Date.now() - started > FILE_BUDGET_MS) { outOfTime = true; break; }
    try {
      if (Number(f.size) > MAX_FILE_BYTES) { skipped++; } else {
        const dl = await supabase.storage.from(f.bucket_id).download(f.name);
        if (dl.error) throw new Error(dl.error.message);
        await store.put(`backups/files/${f.bucket_id}/${f.name}`, Buffer.from(await dl.data.arrayBuffer()), f.mimetype || undefined);
        copied++;
      }
      last = { created_at: f.created_at, id: f.id };
    } catch (err) {
      // Stop at the first failure so no file is skipped silently; the next
      // tick retries from the same place.
      return { ...state, files_cursor: last, files_copied: (state.files_copied || 0) + copied, files_error: `${f.name}: ${err?.message}`, files_at: new Date(nowMs).toISOString() };
    }
  }
  const caughtUp = !outOfTime && (data || []).length < FILE_BATCH;
  return {
    ...state, files_cursor: last, files_copied: (state.files_copied || 0) + copied,
    files_skipped_large: (state.files_skipped_large || 0) + skipped, files_error: null,
    files_at: new Date(nowMs).toISOString(), files_caught_up: caughtUp,
  };
}

export async function runBackup(nowMs = Date.now(), { force = false } = {}) {
  if (!supabase) return { status: 'no_supabase' };
  const e = env();
  if (!e.ready) return { status: 'not_configured' };
  try {
    const store = r2(e);
    let state = await getState();
    const { day, hour } = nyNow(nowMs);
    const result = { status: 'ok' };
    if (force || (state.db_day !== day && hour >= 3)) {
      try {
        state = await backupDatabase(e, store, state, nowMs);
        state.db_error = null;
        result.db = `${state.db_tables} tables, ${state.db_rows} rows, ${Math.round(state.db_bytes / 1024)} KB`;
      } catch (err) {
        state.db_error = String(err?.message || err).slice(0, 200);
        result.db_error = state.db_error;
      }
    }
    state = await backupFiles(store, state, nowMs);
    result.files = { copied_total: state.files_copied || 0, caught_up: !!state.files_caught_up, error: state.files_error || null };
    await setState(state);
    return result;
  } catch (err) {
    console.error('[backup] failed', err?.message || err);
    return { status: 'error', error: String(err?.message || err).slice(0, 200) };
  }
}
