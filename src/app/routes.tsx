import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';

import {
    getReadySearch,
    getReadyViewer,
    loadAccountPage,
    loadAssignmentsPage,
    loadDemoPage,
    loadLandingPage,
    loadLoginPage,
    loadNotFoundPage,
    loadPricingPage,
    loadRosterPage,
    loadSearchPage,
    loadShareLinkPage,
    loadStudentDetailPage,
    loadViewerPage,
} from '@/app/routePreload';
import { RequireGuest } from '@/features/auth/AuthGates';
import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';
import { LibraryPage } from '@/features/library/LibraryPage';
import { LibraryShell } from '@/features/library/LibraryShell';
import { useRecordPointerKinds } from '@/features/viewer/useRecordPointerKinds';
import { clearViewerHandoffsExcept } from '@/features/viewer/viewerHandoff';
import { features } from '@/lib/features';
import { trackPointerKinds } from '@/state/store';
import { BrandLoading } from '@/ui/BrandShell';
import { LoadingText } from '@/ui/Loading';

// Lazy: keeps pdf.js (large, browser-only) out of the app-shell bundle.
const LazyViewer = lazy(() => loadViewerPage().then((m) => ({ default: m.ViewerPage })));
// Even an already-downloaded import() suspends on first render. Pick once
// per mount so a later preload cannot remount an open score.
const ViewerPage = () => {
    const [Viewer] = useState(() => getReadyViewer() ?? LazyViewer);
    return <Viewer />;
};

// Lazy: a signed-in teacher lands on /library and never sees the storefront
// or the sign-in forms again — the hero demo and product showcase alone are
// a good slice of the shell bundle that every session used to download.
const LandingPage = lazy(() => loadLandingPage().then((m) => ({ default: m.LandingPage })));
const PricingPage = lazy(() => loadPricingPage().then((m) => ({ default: m.PricingPage })));
const NotFoundPage = lazy(() => loadNotFoundPage().then((m) => ({ default: m.NotFoundPage })));
const LoginPage = lazy(() => loadLoginPage().then((m) => ({ default: m.LoginPage })));
const RegisterPage = lazy(() => import('@/features/auth/RegisterPage').then((m) => ({ default: m.RegisterPage })));
const ForgotPasswordPage = lazy(() =>
    import('@/features/auth/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage })),
);
const UpdatePasswordPage = lazy(() =>
    import('@/features/auth/UpdatePasswordPage').then((m) => ({ default: m.UpdatePasswordPage })),
);
// Lazy: IMSLP search is its own surface with its own API module.
const LazySearch = lazy(() => loadSearchPage().then((m) => ({ default: m.SearchPage })));
const SearchPage = () => {
    const [Search] = useState(() => getReadySearch() ?? LazySearch);
    return <Search />;
};
// Lazy: the invite landing is reached once per share link, by a guest.
const JoinPage = lazy(() => import('@/features/share/JoinPage').then((m) => ({ default: m.JoinPage })));
const ShareLinkPage = lazy(() => loadShareLinkPage().then((m) => ({ default: m.ShareLinkPage })));
const LinkUnavailable = lazy(() => loadShareLinkPage().then((m) => ({ default: m.LinkUnavailable })));
const InvitePage = lazy(() => import('@/features/share/InvitePage').then((m) => ({ default: m.InvitePage })));
const GiftPage = lazy(() => import('@/features/billing/GiftPage').then((m) => ({ default: m.GiftPage })));

// Lazy: the /try demo is where the ads land. Its viewer (pdf.js and the ink
// stack) is a further chunk the page requests itself (features/demo/DemoPage).
const DemoPage = lazy(() => loadDemoPage().then((m) => ({ default: m.DemoPage })));

// Lazy: the account surface is rarely visited — keep Stripe copy and the
// pricing dialog out of the shell bundle that every session pays for.
const AccountPage = lazy(() => loadAccountPage().then((m) => ({ default: m.AccountPage })));

// Lazy: the student surfaces are the other half of the app — a teacher session never
// mounts them, and a student loads only these, so neither side pays for the other.
const StudentLoginPage = lazy(() =>
    import('@/features/student/StudentLoginPage').then((m) => ({ default: m.StudentLoginPage })),
);
const StudentClaimPage = lazy(() =>
    import('@/features/student/StudentClaimPage').then((m) => ({ default: m.StudentClaimPage })),
);
const StudentWelcomePage = lazy(() =>
    import('@/features/student/StudentWelcomePage').then((m) => ({ default: m.StudentWelcomePage })),
);
const AssignmentsPage = lazy(() => loadAssignmentsPage().then((m) => ({ default: m.AssignmentsPage })));

// Lazy: the legal pages are long, rarely read, and reached from links only.
const PrivacyPage = lazy(() => import('@/features/legal/LegalPage').then((m) => ({ default: m.PrivacyPage })));
const ChildrenPrivacyPage = lazy(() =>
    import('@/features/legal/LegalPage').then((m) => ({ default: m.ChildrenPrivacyPage })),
);
const TermsPage = lazy(() => import('@/features/legal/LegalPage').then((m) => ({ default: m.TermsPage })));
const CancelPage = lazy(() => import('@/features/billing/CancelPage').then((m) => ({ default: m.CancelPage })));
const RefundPolicyPage = lazy(() =>
    import('@/features/legal/LegalPage').then((m) => ({ default: m.RefundPolicyPage })),
);
const CopyrightPolicyPage = lazy(() =>
    import('@/features/legal/LegalPage').then((m) => ({ default: m.CopyrightPolicyPage })),
);
// Lazy: the content-report form is public and rarely used; the moderation
// page is for moderators only (the server enforces that, not the route).
const ReportContentPage = lazy(() =>
    import('@/features/moderation/ReportContentPage').then((m) => ({ default: m.ReportContentPage })),
);
const ModerationPage = lazy(() =>
    import('@/features/moderation/ModerationPage').then((m) => ({ default: m.ModerationPage })),
);
const AccountDeletedPage = lazy(() =>
    import('@/features/account/AccountDeletedPage').then((m) => ({ default: m.AccountDeletedPage })),
);

// Lazy: the roster is a Teacher/Academy-only surface — personal accounts never open it.
const RosterPage = lazy(() => loadRosterPage().then((m) => ({ default: m.RosterPage })));
const StudentDetailPage = lazy(() => loadStudentDetailPage().then((m) => ({ default: m.StudentDetailPage })));

/**
 * The billing surface moved to /account, but Stripe returns users to /settings:
 * the checkout and portal Edge Functions build those URLs server-side
 * (`/settings?checkout=success|cancelled`, `/settings`) and deploy on their own
 * cadence, so the old path has to keep resolving no matter what the frontend
 * does. The query string carries the checkout outcome — forward it verbatim.
 */
const SettingsRedirect = () => {
    const { search } = useLocation();
    return <Navigate to={{ pathname: '/account', search }} replace />;
};

/** Full-page loading frame for standalone routes that render outside the shell. */
const PageFallback = ({ label }: { label: string }) => (
    <main className="flex min-h-full items-center justify-center p-8">
        <LoadingText>{label}</LoadingText>
    </main>
);

const ViewerRoute = ({ label, children }: { label: string; children: ReactNode }) => {
    useRecordPointerKinds();
    return <Suspense fallback={<PageFallback label={label} />}>{children}</Suspense>;
};

export const AppRoutes = () => {
    const { pathname } = useLocation();
    useEffect(() => trackPointerKinds(document), []);
    useEffect(() => {
        const match = pathname.match(/^\/doc\/([^/]+)/);
        let activeDocId: string | null = null;
        if (match?.[1]) {
            try {
                activeDocId = decodeURIComponent(match[1]);
            } catch {
                activeDocId = match[1];
            }
        }
        clearViewerHandoffsExcept(activeDocId);
    }, [pathname]);
    return (
        <Routes>
            {/* Gate before the lazy chunk: a registered knownSession redirects
                on the first paint instead of a blank frame. BrandLoading
                matches RequireGuest's own cold-start, so the fallback is not
                a second caption in front of the storefront. */}
            <Route
                path="/"
                element={
                    <RequireGuest>
                        <Suspense fallback={<BrandLoading />}>
                            <LandingPage />
                        </Suspense>
                    </RequireGuest>
                }
            />
            <Route
                path="/pricing"
                element={
                    <Suspense fallback={<PageFallback label="Loading plans…" />}>
                        <PricingPage />
                    </Suspense>
                }
            />
            <Route
                path="/login"
                element={
                    <Suspense fallback={<PageFallback label="Loading sign-in…" />}>
                        <LoginPage />
                    </Suspense>
                }
            />
            <Route
                path="/register"
                element={
                    <Suspense fallback={<PageFallback label="Loading sign-up…" />}>
                        <RegisterPage />
                    </Suspense>
                }
            />
            <Route
                path="/forgot-password"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <ForgotPasswordPage />
                    </Suspense>
                }
            />
            <Route
                path="/update-password"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <UpdatePasswordPage />
                    </Suspense>
                }
            />
            {/* Public: a student arrives with a username or email and no session yet. */}
            <Route
                path="/student"
                element={
                    <Suspense fallback={<PageFallback label="Loading sign-in…" />}>
                        <StudentLoginPage />
                    </Suspense>
                }
            />
            {/* Public: the printed setup code is spent here, before any session exists. */}
            <Route
                path="/student/claim"
                element={
                    <Suspense fallback={<PageFallback label="Loading setup…" />}>
                        <StudentClaimPage />
                    </Suspense>
                }
            />
            {/* Public by necessity: the invite link's session is hydrated out of the
                URL fragment on this page, so no gate can run ahead of it. */}
            <Route
                path="/student/welcome"
                element={
                    <Suspense fallback={<PageFallback label="Loading setup…" />}>
                        <StudentWelcomePage />
                    </Suspense>
                }
            />
            {/* Bare like LibraryShell: the page mounts its own RequireStudent gate. */}
            <Route
                path="/assignments"
                element={
                    <Suspense fallback={<PageFallback label="Loading assignments…" />}>
                        <AssignmentsPage />
                    </Suspense>
                }
            />
            <Route element={<LibraryShell />}>
                <Route path="/library" element={<LibraryPage />} />
                <Route
                    path="/search"
                    element={
                        <Suspense fallback={<LoadingText className="mt-10">Loading search…</LoadingText>}>
                            <SearchPage />
                        </Suspense>
                    }
                />
                {/* Inside the shell group: inherits its RequireRegistered gate and chrome. */}
                <Route
                    path="/students"
                    element={
                        <Suspense fallback={<LoadingText className="mt-10">Loading roster…</LoadingText>}>
                            <RosterPage />
                        </Suspense>
                    }
                />
                <Route
                    path="/students/:studentId"
                    element={
                        <Suspense fallback={<LoadingText className="mt-10">Loading student…</LoadingText>}>
                            <StudentDetailPage />
                        </Suspense>
                    }
                />
                <Route
                    path="/account"
                    element={
                        <Suspense fallback={<LoadingText className="mt-10">Loading account…</LoadingText>}>
                            <AccountPage />
                        </Suspense>
                    }
                />
                {/* Inside the shell group: a moderator is a registered account. */}
                <Route
                    path="/admin/reports"
                    element={
                        <Suspense fallback={<LoadingText className="mt-10">Loading reports…</LoadingText>}>
                            <ModerationPage />
                        </Suspense>
                    }
                />
                {/* Inside the shell group so the redirect still sits behind RequireRegistered. */}
                <Route path="/settings" element={<SettingsRedirect />} />
            </Route>
            <Route
                path="/doc/:documentId"
                element={
                    <ViewerRoute label="Loading viewer…">
                        <ViewerPage />
                    </ViewerRoute>
                }
            />
            {/* Public and not behind RequireGuest: a signed-in teacher who taps
                an ad link still gets the demo. Nothing in it touches the server
                but a first-party demo_visit count (lib/webEvents). */}
            <Route
                path="/try"
                element={
                    <ViewerRoute label="Loading demo…">
                        <DemoPage />
                    </ViewerRoute>
                }
            />
            <Route
                path="/join/:token"
                element={
                    <Suspense fallback={<PageFallback label="Opening invite…" />}>
                        {features.shareV2 ? <ShareLinkPage /> : <JoinPage />}
                    </Suspense>
                }
            />
            {/* Share v2: the token rides in the fragment (D14), which never reaches a server. */}
            <Route
                path="/s"
                element={
                    <Suspense fallback={<PageFallback label="Opening the score…" />}>
                        {features.shareV2 ? <ShareLinkPage /> : <LinkUnavailable />}
                    </Suspense>
                }
            />
            <Route
                path="/invite"
                element={
                    <Suspense fallback={<PageFallback label="Opening invite…" />}>
                        {features.shareV2 ? <InvitePage /> : <LinkUnavailable />}
                    </Suspense>
                }
            />
            <Route
                path="/gift"
                element={
                    <Suspense fallback={<PageFallback label="Opening your invite…" />}>
                        <GiftPage />
                    </Suspense>
                }
            />
            <Route path="/auth/callback" element={<AuthCallbackPage />} />
            {/* Public and ungated: linked from the sign-up form, the pricing
                dialog and the app's menus, so they render with or without a session. */}
            <Route
                path="/privacy"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <PrivacyPage />
                    </Suspense>
                }
            />
            <Route
                path="/children-privacy"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <ChildrenPrivacyPage />
                    </Suspense>
                }
            />
            <Route
                path="/terms"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <TermsPage />
                    </Suspense>
                }
            />
            {/* Public on purpose: cancelling must not need a working sign-in
                (CA BPC §17602(d)). The emailed one-time link is the credential. */}
            <Route
                path="/cancel"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <CancelPage />
                    </Suspense>
                }
            />
            <Route
                path="/refunds"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <RefundPolicyPage />
                    </Suspense>
                }
            />
            <Route
                path="/copyright"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <CopyrightPolicyPage />
                    </Suspense>
                }
            />
            {/* Public: a rights holder or anyone else may report a score without an account. */}
            <Route
                path="/report"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <ReportContentPage />
                    </Suspense>
                }
            />
            {/* Public: the session it would gate on was just deleted. */}
            <Route
                path="/account-deleted"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <AccountDeletedPage />
                    </Suspense>
                }
            />
            <Route
                path="*"
                element={
                    <Suspense fallback={<PageFallback label="Loading…" />}>
                        <NotFoundPage />
                    </Suspense>
                }
            />
        </Routes>
    );
};
