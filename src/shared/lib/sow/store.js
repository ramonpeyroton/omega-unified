// Scope of Work — reads and writes (migration 095).
//   scopes_of_work           one row per job (the current scope)
//   scope_of_work_history    one row per change: who, when, what, the copy
//                            of the scope at that moment and the AI cost
import { supabase } from '../supabase';
import { logAudit } from '../audit';

const missingTable = (error) => /scopes_of_work|scope_of_work_history|schema cache|does not exist/i.test(error?.message || '');

function explain(error, doing) {
  if (missingTable(error)) {
    return new Error(`${doing}: the Scope of Work tables are not in the database yet (migration 095 has not been applied).`);
  }
  return new Error(`${doing}: ${error?.message || 'unknown database error'}`);
}

export async function loadScope(jobId) {
  const { data, error } = await supabase.from('scopes_of_work').select('*').eq('job_id', jobId).maybeSingle();
  if (error) throw explain(error, 'Could not load the scope of work');
  return data || null;
}

export async function loadHistory(scopeId) {
  const { data, error } = await supabase
    .from('scope_of_work_history')
    .select('id, version, action, summary, user_name, user_role, usage, created_at')
    .eq('scope_id', scopeId)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw explain(error, 'Could not load the history');
  return data || [];
}

async function addHistory(row, user, { action, summary, usage, snapshot }) {
  const { error } = await supabase.from('scope_of_work_history').insert([{
    scope_id: row.id, job_id: row.job_id, version: row.version, action,
    summary: summary || null, user_name: user?.name || 'unknown', user_role: user?.role || 'unknown',
    usage: usage || null, snapshot: snapshot ?? row.data,
  }]);
  if (error) throw explain(error, 'The change was saved, but its history entry was not');
  logAudit({ user, action: `scope_of_work.${action}`, entityType: 'job', entityId: row.job_id, details: { version: row.version, summary: summary || null } });
}

export async function createScope(jobId, data, user, { usage, summary } = {}) {
  const now = new Date().toISOString();
  const { data: row, error } = await supabase.from('scopes_of_work').insert([{
    job_id: jobId, status: 'draft', version: 1, data,
    created_by: user?.name || null, updated_by: user?.name || null, created_at: now, updated_at: now,
  }]).select('*').single();
  if (error) throw explain(error, 'Could not save the new scope of work');
  await addHistory(row, user, { action: 'generated', summary, usage });
  return row;
}

// Saves on top of the row the screen loaded. If somebody else saved in the
// meantime, nothing is written and the error says who.
//   change = { action, summary, usage?, status?, version? }
export async function saveScope(row, data, user, change) {
  const now = new Date().toISOString();
  const patch = { data, updated_by: user?.name || null, updated_at: now };
  if (change.status) patch.status = change.status;
  if (change.version) patch.version = change.version;
  if (change.status === 'approved') { patch.approved_by = user?.name || null; patch.approved_at = now; }
  if (change.status === 'draft') { patch.approved_by = null; patch.approved_at = null; }

  const { data: saved, error } = await supabase.from('scopes_of_work')
    .update(patch).eq('id', row.id).eq('updated_at', row.updated_at).select('*');
  if (error) throw explain(error, 'Could not save the scope of work');
  if (!saved?.length) {
    const { data: cur } = await supabase.from('scopes_of_work').select('updated_by, updated_at').eq('id', row.id).maybeSingle();
    const who = cur?.updated_by ? ` by ${cur.updated_by}` : '';
    throw new Error(`Not saved: this scope was changed${who} while you had it open. Reload the tab to see that version, then redo your change.`);
  }
  await addHistory(saved[0], user, change);
  return saved[0];
}

export async function loadSubs() {
  const { data, error } = await supabase.from('subcontractors').select('*').order('name');
  if (error) return [];
  return data || [];
}
