// "Office device" mark — keeps the office's own visits out of the
// "client opened the estimate / change order" alerts.
//
// Every browser where someone logs into the app gets a permanent mark in
// localStorage (set again on every app load while logged in, so nobody
// ever has to configure or redo anything). The public estimate / change
// order pages skip the open beacon when the mark is there, or when the
// link carries ?office=1 (links inside the office's own alert emails —
// opening one also marks that browser, e.g. a phone that never logged in).
//
// Limit: a client opening their estimate on a browser someone from the
// office has logged into won't be counted. Rare in practice.

const KEY = 'omega_office_device';

export function markOfficeDevice() {
  try { localStorage.setItem(KEY, '1'); } catch { /* private mode etc. */ }
}

export function isOfficeVisit() {
  let office = false;
  try { office = new URLSearchParams(window.location.search).get('office') === '1'; } catch { /* ignore */ }
  if (office) { markOfficeDevice(); return true; }
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}
