import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import { pushError, describeRejection } from './errorBus.js';
import './index.css';

// The floor under every bare `await api.*`: a rejection nobody caught is a
// visible card (ErrorToasts in App), never only a DevTools line.
window.addEventListener('unhandledrejection', (ev) => {
  pushError(describeRejection(ev.reason));
});
window.addEventListener('error', (ev) => {
  // Resource-load errors carry no message and are not ours to show.
  if (!ev.message) return;
  pushError({ source: 'renderer', message: ev.message });
});

createRoot(document.getElementById('root')).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
