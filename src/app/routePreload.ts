import type { SearchPage } from '@/features/library/SearchPage';
import type { ViewerPage } from '@/features/viewer/ViewerPage';
import { features } from '@/lib/features';

/**
 * Route chunk loaders shared by React.lazy in routes.tsx and cold-boot
 * preloadRouteChunk in main.tsx so the active lazy route downloads in parallel
 * with auth/session hydration instead of waiting for gates to settle.
 */
let readyViewer: typeof ViewerPage | undefined;

export const getReadyViewer = () => readyViewer;
export const loadViewerPage = async () => {
    const module = await import('@/features/viewer/ViewerPage');
    readyViewer = module.ViewerPage;
    return module;
};
export const loadLandingPage = () => import('@/features/marketing/LandingPage');
export const loadPricingPage = () => import('@/features/marketing/PricingPage');
export const loadNotFoundPage = () => import('@/features/marketing/NotFoundPage');
export const loadLoginPage = () => import('@/features/auth/LoginPage');
let readySearch: typeof SearchPage | undefined;
export const getReadySearch = () => readySearch;
export const loadSearchPage = async () => {
    const module = await import('@/features/library/SearchPage');
    readySearch = module.SearchPage;
    return module;
};
export const loadJoinPage = () => import('@/features/share/JoinPage');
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
    } else if (pathname === '/s') {
        // With Share v2 off, /s shows LinkUnavailable, which lives in the same chunk.
        start(loadShareLinkPage);
    } else if (pathname.startsWith('/join/')) {
        start(features.shareV2 ? loadShareLinkPage : loadJoinPage);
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
