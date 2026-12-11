// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes } from '@/app/routes';
import { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import {
    consumeViewerHandoff,
    resetViewerHandoff,
    stagedViewerHandoffCount,
    stageViewerHandoff,
} from '@/features/viewer/viewerHandoff';
import type { DocumentRow } from '@/types/database';

vi.mock('@/features/auth/AuthGates', () => ({
    RequireGuest: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    RequireRegistered: ({ children }: { children: (s: unknown) => React.ReactNode }) => <>{children(null)}</>,
}));
vi.mock('@/features/library/LibraryShell', () => ({ LibraryShell: () => <div>shell</div> }));
vi.mock('@/features/library/LibraryPage', () => ({ LibraryPage: () => <div>library</div> }));
vi.mock('@/features/auth/AuthCallbackPage', () => ({ AuthCallbackPage: () => <div>callback</div> }));
vi.mock('@/app/routePreload', () => ({
    loadAccountPage: () => Promise.resolve({ AccountPage: () => <div>account</div> }),
    loadAssignmentsPage: () => Promise.resolve({ AssignmentsPage: () => <div>assignments</div> }),
    loadDemoPage: () => Promise.resolve({ DemoPage: () => <div>demo</div> }),
    loadLandingPage: () => Promise.resolve({ LandingPage: () => <div>landing</div> }),
    loadLoginPage: () => Promise.resolve({ LoginPage: () => <div>login</div> }),
    loadNotFoundPage: () => Promise.resolve({ NotFoundPage: () => <div>404</div> }),
    loadRosterPage: () => Promise.resolve({ RosterPage: () => <div>roster</div> }),
    loadSearchPage: () => Promise.resolve({ SearchPage: () => <div>search</div> }),
    loadShareLinkPage: () =>
        Promise.resolve({ ShareLinkPage: () => <div>share</div>, LinkUnavailable: () => <div>unavail</div> }),
    loadStudentDetailPage: () => Promise.resolve({ StudentDetailPage: () => <div>student</div> }),
    loadViewerPage: () => Promise.resolve({ ViewerPage: () => <div>viewer</div> }),
}));

const DOC_1: DocumentRow = {
    id: 'doc-1',
    owner_id: 'user-1',
    title: 'Nocturne Op. 9 No. 2',
    storage_path: 'imslp/ab/hash.pdf',
    page_count: null,
    content_rev: 0,
    thumb_rev: null,
    archived_at: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
};

const makePendingDownload = async (): Promise<ProgressiveDownload> => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(100));
        },
    });
    const fetchMock: typeof fetch = async () =>
        new Response(body, { status: 200, headers: { 'Content-Length': '5000' } });
    const started = await ProgressiveDownload.start('https://storage.local/signed.pdf', fetchMock);
    if (!(started instanceof ProgressiveDownload)) {
        throw new Error('Expected ProgressiveDownload');
    }
    return started;
};

const NavSpy = ({ onReady }: { onReady: (fn: (to: string) => void) => void }) => {
    const navigate = useNavigate();
    useEffect(() => {
        onReady(navigate);
    }, [navigate, onReady]);
    return null;
};

describe('AppRoutes viewerHandoff release on navigation away', () => {
    afterEach(() => {
        cleanup();
        resetViewerHandoff();
    });

    it('releases and aborts a staged prefetched download when navigating away from /doc/:id', async () => {
        const download = await makePendingDownload();
        const abortSpy = vi.spyOn(download, 'abort');
        let navigateTo: ((to: string) => void) | null = null;

        render(
            <MemoryRouter initialEntries={['/search']}>
                <NavSpy
                    onReady={(fn) => {
                        navigateTo = fn;
                    }}
                />
                <AppRoutes />
            </MemoryRouter>,
        );

        // Stage a handoff for doc-1 while on /search, then navigate elsewhere (/login).
        stageViewerHandoff(DOC_1.id, {
            doc: DOC_1,
            role: 'owner',
            signedUrl: 'https://storage.local/signed.pdf',
            prefetchedDownload: Promise.resolve(download),
        });
        expect(stagedViewerHandoffCount()).toBe(1);

        act(() => {
            navigateTo?.('/login');
        });

        await waitFor(() => expect(stagedViewerHandoffCount()).toBe(0));
        expect(abortSpy).toHaveBeenCalledTimes(1);
        expect(consumeViewerHandoff(DOC_1.id)).toBeNull();
    });

    it('keeps a staged handoff when navigating to its matching /doc/:id route, and releases it when switching to another doc', async () => {
        const download = await makePendingDownload();
        const abortSpy = vi.spyOn(download, 'abort');
        let navigateTo: ((to: string) => void) | null = null;

        render(
            <MemoryRouter initialEntries={['/search']}>
                <NavSpy
                    onReady={(fn) => {
                        navigateTo = fn;
                    }}
                />
                <AppRoutes />
            </MemoryRouter>,
        );

        stageViewerHandoff(DOC_1.id, {
            doc: DOC_1,
            role: 'owner',
            signedUrl: 'https://storage.local/signed.pdf',
            prefetchedDownload: Promise.resolve(download),
        });

        act(() => {
            navigateTo?.('/doc/doc-1');
        });
        await waitFor(() => expect(stagedViewerHandoffCount()).toBe(1));
        expect(abortSpy).not.toHaveBeenCalled();

        // Switching to a different doc without consuming doc-1 must immediately abort doc-1.
        act(() => {
            navigateTo?.('/doc/doc-2');
        });
        await waitFor(() => expect(stagedViewerHandoffCount()).toBe(0));
        expect(abortSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects and aborts a staged handoff when navigated with a mismatched expectedStoragePath in router state', async () => {
        const download = await makePendingDownload();
        const abortSpy = vi.spyOn(download, 'abort');

        stageViewerHandoff(DOC_1.id, {
            doc: DOC_1,
            role: 'owner',
            signedUrl: 'https://storage.local/signed.pdf',
            prefetchedDownload: Promise.resolve(download),
        });

        // Passing a different expectedStoragePath (as ViewerPage reads from location.state)
        // must reject the stale handoff and abort its prefetched download.
        expect(consumeViewerHandoff(DOC_1.id, 'imslp/cd/other.pdf')).toBeNull();
        await waitFor(() => expect(abortSpy).toHaveBeenCalledTimes(1));
        expect(stagedViewerHandoffCount()).toBe(0);
    });
});
