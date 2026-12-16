// Scope of Work — gathers everything the app knows about a job and turns it
// into the text the AI reads. PRICES NEVER LEAVE: estimate items keep only
// what was promised (description, scope, quantity), never money.
import imageCompression from 'browser-image-compression';
import { supabase } from '../supabase';
import { loadJobPhotos } from '../estimatePhotos';
import { serviceBadgeLabel } from '../../data/services';

const MAX_SOURCE_CHARS = 140_000;
export const MAX_PHOTOS = 60;
export const PHOTO_BATCH = 9;

const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim();
const day = (iso) => (iso ? String(iso).slice(0, 10) : '');

// Estimates worth reading, newest first, with which ones start ticked on the
// "Generate" screen: the approved / signed ones, else all that aren't old copies.
export async function loadEstimateChoices(jobId) {
  const { data, error } = await supabase.from('estimates').select('*').eq('job_id', jobId).order('created_at', { ascending: false });
  if (error) throw new Error(`Could not read the estimates: ${error.message}`);
  const rows = (data || []).filter((e) => e.status !== 'superseded' && e.status !== 'void');
  const firm = rows.filter((e) => e.status === 'approved' || e.status === 'signed' || e.signed_at);
  const preset = new Set((firm.length ? firm : rows).map((e) => e.id));
  return rows.map((e) => ({
    id: e.id, row: e, checked: preset.has(e.id),
    label: `#${e.estimate_number || '—'}${e.bundle_label ? ` · ${e.bundle_label}` : ''}`,
    status: e.status || 'draft', date: day(e.created_at),
    lines: (e.sections || []).reduce((n, s) => n + (s.items || []).length, 0),
  }));
}

function estimateText(e) {
  const out = [`### Estimate #${e.estimate_number || '?'} (${e.status || 'draft'}, ${day(e.created_at)})${e.bundle_label ? ` — ${e.bundle_label}` : ''}`];
  if (clean(e.header_description)) out.push(clean(e.header_description));
  for (const sec of e.sections || []) {
    out.push(`\n## ${clean(sec.title) || 'Section'}`);
    for (const it of sec.items || []) {
      const qty = it.qty && Number(it.qty) !== 1 ? ` (qty ${it.qty}${it.unit ? ` ${it.unit}` : ''})` : '';
      out.push(`- ${clean(it.description) || 'Item'}${qty}`);
      if (clean(it.scope)) out.push(clean(it.scope).split('\n').map((l) => `    ${l}`).join('\n'));
    }
  }
  if (clean(e.customer_message)) out.push(`\nMessage to the client:\n${clean(e.customer_message)}`);
  return out.join('\n');
}

function flatten(value, prefix, lines) {
  if (value == null || value === '') return;
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v !== 'object')) { if (value.length) lines.push(`${prefix}: ${value.join(', ')}`); return; }
    value.forEach((v, i) => flatten(v, `${prefix}[${i + 1}]`, lines));
    return;
  }
  if (typeof value === 'object') {
    if ('ft' in value || 'in' in value) { lines.push(`${prefix}: ${value.ft || 0}'${value.in || 0}"`); return; }
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, lines);
    return;
  }
  lines.push(`${prefix}: ${value}`);
}

function questionnaireText(answers) {
  const lines = [];
  for (const [k, v] of Object.entries(answers || {})) {
    if (k.startsWith('_')) continue; // internal stamps
    flatten(v, k, lines);
  }
  return lines.join('\n');
}

// Everything in writing + the list of photos. Nothing is sent anywhere here.
export async function loadSowSource(job, estimateIds) {
  const [choices, chat, events, photos, docs] = await Promise.all([
    loadEstimateChoices(job.id),
    supabase.from('chat_messages').select('author_name, author_role, body, created_at, deleted_at').eq('job_id', job.id).order('created_at').limit(400),
    supabase.from('calendar_events').select('kind, title, notes, starts_at, done_note').eq('job_id', job.id).order('starts_at').limit(60),
    loadJobPhotos(job.id),
    supabase.from('job_documents').select('title, photo_url, folder').eq('job_id', job.id).limit(400),
  ]);
  const picked = choices.filter((c) => (estimateIds ? estimateIds.includes(c.id) : c.checked));
  if (!picked.length) throw new Error('Pick at least one estimate to build the scope from.');

  const warnings = [];
  if (chat.error) warnings.push('Daily log messages could not be read: ' + chat.error.message);
  if (events.error) warnings.push('Calendar notes could not be read: ' + events.error.message);
  if (docs.error) warnings.push('The document list could not be read: ' + docs.error.message);

  const parts = [];
  parts.push(`# JOB\nClient: ${job.client_name || '—'}\nAddress: ${[job.address, job.city].filter(Boolean).join(', ') || '—'}\nServices: ${serviceBadgeLabel(job.service) || job.service || '—'}\nSalesperson: ${job.salesperson_name || '—'}`);
  parts.push(`# ESTIMATES (prices removed on purpose)\n${picked.map((c) => estimateText(c.row)).join('\n\n')}`);
  const q = questionnaireText(job.answers);
  if (q) parts.push(`# SALES QUESTIONNAIRE (filled in at the visit)\n${q}`);
  const notes = [job.notes, job.description, job.internal_notes].map(clean).filter(Boolean).join('\n');
  if (notes) parts.push(`# NOTES ON THE JOB CARD\n${notes}`);
  const msgs = (chat.data || []).filter((m) => !m.deleted_at && clean(m.body));
  if (msgs.length) parts.push(`# DAILY LOG MESSAGES\n${msgs.map((m) => `[${day(m.created_at)}] ${m.author_name || '?'}: ${clean(m.body)}`).join('\n')}`);
  const ev = (events.data || []).filter((e) => clean(e.notes) || clean(e.done_note));
  if (ev.length) parts.push(`# CALENDAR NOTES\n${ev.map((e) => `[${day(e.starts_at)}] ${e.title || e.kind}: ${[clean(e.notes), clean(e.done_note)].filter(Boolean).join(' / ')}`).join('\n')}`);

  let text = parts.join('\n\n');
  const cut = text.length > MAX_SOURCE_CHARS;
  if (cut) text = text.slice(0, MAX_SOURCE_CHARS);

  const pdfs = (docs.data || []).filter((d) => /\.pdf(\?|#|$)/i.test(d.photo_url || '')).map((d) => d.title || 'PDF');
  // Oldest first so photo numbers follow the order they were taken.
  const allPhotos = [...photos].reverse();
  if (cut) warnings.push('The written material was too long and its end was left out.');
  if (pdfs.length) warnings.push(pdfs.length + ' PDF file(s) are not read by the AI yet: ' + pdfs.slice(0, 4).join(', ') + (pdfs.length > 4 ? '…' : ''));
  return {
    text, cut, warnings,
    photos: allPhotos.slice(0, MAX_PHOTOS).map((p, i) => ({ n: i + 1, url: p.url, label: p.label || `Photo ${i + 1}` })),
    photosSkipped: Math.max(0, allPhotos.length - MAX_PHOTOS),
    pdfs,
    estimates: picked.map((c) => ({ id: c.id, label: c.label, status: c.status })),
    estimateLabel: picked.map((c) => `Estimate ${c.label.split(' · ')[0]}`).join(', '),
    jobLabel: [job.client_name, [job.city, 'CT'].filter(Boolean).join(', ') || job.address].filter(Boolean).join(' · '),
    counts: { estimates: picked.length, photos: Math.min(allPhotos.length, MAX_PHOTOS), messages: msgs.length, questionnaire: q ? q.split('\n').length : 0 },
  };
}

// Photo → small JPEG (base64) for the AI. A full-size phone photo would cost
// 4x more to read and would not fit in one request.
export async function shrinkPhoto(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`photo download failed (${res.status})`);
  const blob = await res.blob();
  const file = new File([blob], 'photo.jpg', { type: blob.type || 'image/jpeg' });
  const small = await imageCompression(file, { maxWidthOrHeight: 1100, maxSizeMB: 0.16, initialQuality: 0.72, fileType: 'image/jpeg', useWebWorker: true });
  const data = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error('photo could not be read'));
    fr.readAsDataURL(small);
  });
  if (!data) throw new Error('photo came back empty');
  return data;
}
