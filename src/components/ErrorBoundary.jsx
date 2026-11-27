import { Component } from 'react';
import { reportError, isStaleBundleError } from '../shared/lib/errorReporter';

const RELOAD_FLAG = 'omega_reloaded_after_error';

// Catches render errors anywhere below it. Instead of a blank white page the
// person sees a short message with a way out, and the error is logged
// (client_errors) so it can be fixed.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // A new version went live while this tab was open → reload once, quietly.
    if (isStaleBundleError(error)) {
      try {
        if (!sessionStorage.getItem(RELOAD_FLAG)) {
          sessionStorage.setItem(RELOAD_FLAG, '1');
          window.location.reload();
          return;
        }
      } catch { /* fall through to the message */ }
    }
    reportError(error, { source: 'react', componentStack: info?.componentStack });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="min-h-screen bg-omega-cloud flex items-center justify-center p-6">
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 max-w-md w-full p-8 text-center">
          <p className="text-4xl" aria-hidden="true">🛠️</p>
          <h1 className="mt-3 text-lg font-bold text-omega-charcoal">Something went wrong on this screen</h1>
          <p className="mt-2 text-sm text-omega-stone">
            Your data is safe. The problem was reported automatically — try again, and if it keeps happening let Ramon know.
          </p>
          <div className="mt-6 flex flex-col sm:flex-row gap-2 justify-center">
            <button
              onClick={() => window.location.reload()}
              className="px-5 min-h-[44px] rounded-xl bg-omega-orange hover:bg-omega-dark text-white text-sm font-bold"
            >
              Reload this page
            </button>
            <button
              onClick={() => { window.location.href = '/'; }}
              className="px-5 min-h-[44px] rounded-xl border border-gray-200 text-sm font-semibold text-omega-charcoal hover:border-omega-orange"
            >
              Go to home
            </button>
          </div>
        </div>
      </div>
    );
  }
}
