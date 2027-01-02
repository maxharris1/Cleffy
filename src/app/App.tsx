import { Analytics } from '@vercel/analytics/react';
import { BrowserRouter } from 'react-router';

import { BackgroundSync } from '@/app/BackgroundSync';
import { ErrorBoundary } from '@/app/ErrorBoundary';
import { AppRoutes } from '@/app/routes';
import { SignedOutInkGate } from '@/app/SignedOutInkGate';
import { AuthLinkErrorNotice } from '@/features/auth/AuthLinkErrorNotice';
import { LessonCallProvider } from '@/features/call/LessonCallProvider';
import { redactPageView } from '@/lib/vercelAnalytics';
import { useTrackPageViews } from '@/lib/webEvents';
import { ToastHost } from '@/ui/ToastHost';

/** First-party page views (lib/webEvents); inert unless main.tsx installed them. */
const PageViews = () => {
    useTrackPageViews();
    return null;
};

export const App = () => {
    return (
        // Outermost, so it also catches the router and BackgroundSync; its
        // fallback therefore uses no router (see ErrorBoundary).
        <ErrorBoundary>
            <BackgroundSync />
            <BrowserRouter>
                <PageViews />
                <Analytics beforeSend={redactPageView} />
                <LessonCallProvider>
                    <AppRoutes />
                </LessonCallProvider>
                <AuthLinkErrorNotice />
                <SignedOutInkGate />
                {/* The one toast stack, portalled to <body> outside any dialog. */}
                <ToastHost />
            </BrowserRouter>
        </ErrorBoundary>
    );
};
