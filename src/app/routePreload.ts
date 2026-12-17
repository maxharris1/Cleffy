/**
 * Route chunk loaders shared by React.lazy in routes.tsx and cold-boot
 * preloadRouteChunk in main.tsx so the active lazy route downloads in parallel
 * with auth/session hydration instead of waiting for gates to settle.
 */
export const loadViewerPage = () => import('@/features/viewer/ViewerPage');
export const loadLandingPage = () => import('@/features/marketing/LandingPage');
export const loadPricingPage = () => import('@/features/marketing/PricingPage');
export const loadNotFoundPage = () => import('@/features/marketing/NotFoundPage');
export const loadLoginPage = () => import('@/features/auth/LoginPage');
export const loadSearchPage = () => import('@/features/library/SearchPage');
export const loadShareLinkPage = () => import('@/features/share/ShareLinkPage');
export const loadDemoPage = () => import('@/features/demo/DemoPage');
export const loadAccountPage = () => import('@/features/account/AccountPage');
export const loadAssignmentsPage = () => import('@/features/student/AssignmentsPage');
export const loadRosterPage = () => import('@/features/roster/RosterPage');
export const loadStudentDetailPage = () => import('@/features/roster/StudentDetailPage');

export const preloadRouteChunk = (pathname: string): void => {
    const start = (loader: () => Promise<unknown>) => {
        void loader().catch(() => undefined);
    };
    if (pathname.startsWith('/doc/')) {
        start(loadViewerPage);
    } else if (pathname === '/search') {
        start(loadSearchPage);
    } else if (pathname === '/students') {
        start(loadRosterPage);
    } else if (pathname.startsWith('/students/')) {
        start(loadStudentDetailPage);
    } else if (pathname === '/account' || pathname === '/settings') {
        start(loadAccountPage);
    } else if (pathname === '/assignments') {
        start(loadAssignmentsPage);
    } else if (pathname === '/s' || pathname.startsWith('/join/')) {
        start(loadShareLinkPage);
    } else if (pathname === '/try') {
        start(loadDemoPage);
    } else if (pathname === '/login') {
        start(loadLoginPage);
    } else if (pathname === '/pricing') {
        start(loadPricingPage);
    } else if (pathname === '/') {
        start(loadLandingPage);
    }
};
