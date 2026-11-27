import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import ErrorBoundary from './components/ErrorBoundary';
import { installGlobalErrorHandlers } from './shared/lib/errorReporter';

// Log uncaught errors (client_errors) so bugs people hit stop disappearing.
installGlobalErrorHandlers();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

// Register the service worker (Web Push). Only in browsers that support it;
// the SW itself does no offline caching, just push delivery + clicks.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('[sw] registration failed:', err?.message);
    });
  });
}
