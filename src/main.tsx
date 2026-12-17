import '@/lib/polyfills';
import { scoreTrial } from '@/lib/scoreTrial';

import React from 'react';
import ReactDOM from 'react-dom/client';

import { App } from '@/app/App';
import { preloadRouteChunk } from '@/app/routePreload';
import { captureAuthUrlError } from '@/features/auth/authUrlError';
import { isLinkSessionPath } from '@/features/share/linkPaths';
import { captureAttribution } from '@/lib/attribution';
import { monitoringEnabled, monitoringUserIdOf, setMonitoringUser, startMonitoring } from '@/lib/monitoring';
import { registerServiceWorker } from '@/lib/serviceWorker';
import { installStaleChunkRecovery } from '@/lib/staleChunk';
import { getSupabase, isSupabaseConfigured } from '@/lib/supabase';
import { installWebEvents } from '@/lib/webEvents';
import { installPrimitivesPrefetch } from '@/ui/lazyPrimitives';

import './index.css';

// A lazy chunk from the build this tab was loaded with can be gone after a
// deploy: reload once for the current build rather than go blank.
installStaleChunkRecovery();

// Start fetching the active lazy route chunk in parallel with auth hydration.
preloadRouteChunk(window.location.pathname);
if (scoreTrial === 'library' && window.location.pathname === '/library') {
    // Overlap opening IndexedDB with the route. No account data is read here.
    void import('@/sync/db').then(({ getDb }) => getDb().open()).catch(() => undefined);
}

// Before the Supabase client reads the URL and before any gate can redirect
// away from it: an expired email link's reason travels in the URL only.
captureAuthUrlError();

// The same, for the campaign tags of the link this visit arrived by: kept
// first-touch for 30 days and sent with a sign-up (lib/attribution). Never on a
// share link: a signed-out viewer there leaves nothing behind.
const linkSession = isLinkSessionPath(window.location.pathname);
if (!linkSession) {
    captureAttribution();
}

// First-party page views and funnel events, to our own database only. Never
// for a roster student or a guest (lib/webEvents, and the server again).
installWebEvents();

// Before the first render, so a crash in it is still reported. Without a
// VITE_SENTRY_DSN at build time this is a no-op and the SDK is not in the bundle.
startMonitoring();
if (monitoringEnabled() && isSupabaseConfigured()) {
    // Reports carry the account's opaque id and nothing else about who it is —
    // and for a roster student, not even that.
    getSupabase().auth.onAuthStateChange((_event, session) => setMonitoringUser(monitoringUserIdOf(session)));
}

// Offline support. Not at load on a first visit: see registerServiceWorker.
// Not on a share link, whose viewer must leave no caches behind.
if (!linkSession) {
    registerServiceWorker();
}

// The dialog and menu chunks, warmed on idle or on the first hover or focus of a button.
installPrimitivesPrefetch();

const rootElement = document.getElementById('root');
if (!rootElement) {
    throw new Error('Root element #root not found');
}

ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
        <App />
    </React.StrictMode>,
);
