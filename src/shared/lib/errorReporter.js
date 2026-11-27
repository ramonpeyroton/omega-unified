// Screen-error log (migration 093, table client_errors).
//
// Every crash a person sees — a React render error (ErrorBoundary), an
// uncaught exception or an unhandled promise rejection — is written to
// client_errors with who / where / what, so bugs stop disappearing. The
// server watchdog (api/_lib/health.js) texts when a burst happens.
//
// Kept deliberately quiet: at most 5 reports per page load, the same message
// only once, and browser noise is ignored. Reporting never throws.

import { supabase } from './supabase';
import { PUBLIC_BUCKET, ADMIN_BUCKET } from './authStorage';

const MAX_PER_LOAD = 5;
const IGNORE = [
  /ResizeObserver loop/i,
  /^Script error\.?$/i,
  /Load failed|Failed to fetch|NetworkError|network connection was lost/i, // offline / flaky wifi
  /AbortError|The user aborted|The operation was aborted/i,
];
// A new version was published while the tab was open: the old chunk is gone.
const STALE_BUNDLE = /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

let sent = 0;
const seen = new Set();

function currentUser() {
  for (const store of [sessionStorage, localStorage]) {
    for (const bucket of [PUBLIC_BUCKET, ADMIN_BUCKET]) {
      try {
        const u = JSON.parse(store.getItem(bucket) || 'null')?.user;
        if (u?.name || u?.role) return u;
      } catch { /* ignore */ }
    }
  }
  return null;
}

export function isStaleBundleError(error) {
  return STALE_BUNDLE.test(String(error?.message || error || ''));
}

export function reportError(error, { source = 'window', componentStack = '' } = {}) {
  try {
    const message = String(error?.message || error || 'Unknown error').slice(0, 500);
    if (IGNORE.some((re) => re.test(message)) || isStaleBundleError(error)) return;
    if (sent >= MAX_PER_LOAD || seen.has(message)) return;
    seen.add(message);
    sent += 1;
    const user = currentUser();
    supabase.from('client_errors').insert([{
      message,
      source,
      stack: String(error?.stack || '').slice(0, 4000) || null,
      component_stack: String(componentStack || '').slice(0, 2000) || null,
      url: `${window.location.pathname}${window.location.search}`.slice(0, 500),
      user_name: user?.name || null,
      user_role: user?.role || null,
      user_agent: navigator.userAgent.slice(0, 300),
    }]).then(() => {}, () => {});
  } catch { /* never let reporting break the app */ }
}

export function installGlobalErrorHandlers() {
  window.addEventListener('error', (e) => {
    // Resource load errors (img/script 404) have no .error — skip them.
    if (e?.error) reportError(e.error, { source: 'window.onerror' });
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportError(e?.reason, { source: 'unhandledrejection' });
  });
}
