import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { enableMapSet } from 'immer';
import { App } from './App';
import { initRemoteRelay } from './agent/topology/relay-config';
import { stripRouterHydrationData } from './lib/router-hydration-guard';
import { recoverFromStaleChunk } from './lib/dynamic-import';
import { installErrorLogging } from './lib/error-log';
import { browserContextArchiveStore, setContextArchiveStore } from './context/archive';
import './globals.css';

// Context compaction archives raw history in IndexedDB, never in memory only.
setContextArchiveStore(browserContextArchiveStore);

// Capture uncaught errors and unhandled rejections before the first render, so
// a failure during boot is recorded instead of vanishing into the console.
installErrorLogging();

// Initialize global constants early to prevent ReferenceError
if (typeof window !== 'undefined') {
  (window as unknown as { MODE_BASE_HEIGHT: number }).MODE_BASE_HEIGHT = 28;
  (globalThis as unknown as { MODE_BASE_HEIGHT: number }).MODE_BASE_HEIGHT = 28;
}

// SPA-only: remove the SSR hydration global before any router reads it.
stripRouterHydrationData();

// A tab open across a redeploy holds chunk URLs from the old build. Reloading
// once picks up the current HTML and its chunk graph; without this every lazy
// import (including the search client) fails for the rest of the session.
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    // Only swallow the error while reloading; otherwise Vite resolves import() to undefined.
    if (recoverFromStaleChunk('preload')) {
      event.preventDefault();
    }
  });
}

// Enable Immer MapSet plugin before any store initialization
enableMapSet();

// Register the Tier 1 relay (if configured) before a run can need it.
initRemoteRelay();


// Restore glassmorphism, density, and motion speed preferences before first paint.
try {
  const glass = localStorage.getItem('byok-glassmorphism');
  const level = glass || 'standard';
  if (level === 'off') {
    document.documentElement.removeAttribute('data-glass');
  } else {
    document.documentElement.setAttribute('data-glass', level);
  }

  const density = localStorage.getItem('byok-density');
  const resolvedDensity =
    density === 'compact' || density === 'comfortable' || density === 'spacious'
      ? density
      : 'comfortable';
  document.documentElement.setAttribute('data-density', resolvedDensity);

  const animSpeed = localStorage.getItem('byok-anim-speed');
  const resolvedAnimSpeed =
    animSpeed === 'instant' || animSpeed === 'fast' || animSpeed === 'normal' || animSpeed === 'relaxed'
      ? animSpeed
      : 'normal';
  document.documentElement.setAttribute('data-anim-speed', resolvedAnimSpeed);
} catch { /* noop */ }

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
