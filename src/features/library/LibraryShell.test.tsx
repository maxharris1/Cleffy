import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { MemoryRouter, Route, Routes, useNavigate, useOutletContext, useParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCheckoutSession } from '@/features/billing/billingApi';
import { useEntitlements } from '@/features/billing/useEntitlements';
import type * as EntitlementsHook from '@/features/billing/useEntitlements';
import type * as Bootstrap from '@/features/library/libraryBootstrap';
import { LibraryShell, type LibraryOutletContext } from '@/features/library/LibraryShell';
import { ScoreLimitNotice } from '@/features/library/ScoreLimitNotice';
import { savePendingPlan, takePendingPlan } from '@/features/marketing/pendingPlan';
import { features } from '@/lib/features';
import { perfReport } from '@/lib/perf';
import { getDb } from '@/sync/db';
import { dialogPanelModule } from '@/ui/lazyPrimitives';
import type { Entitlements } from '@/types/database';

const toast = vi.hoisted(() => ({
    success: vi.fn(),
    saved: vi.fn(),
    shared: vi.fn(),
    error: vi.fn(),
    promise: vi.fn(<T,>(promise: Promise<T>) => promise),
}));
vi.mock('@/ui/toast', async (importOriginal) => ({ ...(await importOriginal<object>()), toast }));

const rpc = vi.fn();
vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ rpc }),
    isSupabaseConfigured: () => true,
}));

vi.mock('@/features/auth/AuthGates', () => ({
    RequireRegistered: ({ children }: { children: (session: unknown) => React.ReactNode }) =>
        children({ user: { id: sessionMocks.userId, email: 'teacher@example.com' } }),
}));

const sessionMocks = vi.hoisted(() => ({
    userId: 'teacher-1',
    signOut: vi.fn(async () => undefined),
    syncBeforeSignOut: vi.fn(async () => ({ pending: 0, refused: 0 })),
}));
vi.mock('@/features/auth/session', () => ({
    displayNameOf: () => 'Ada Teacher',
    storedDisplayNameOf: () => 'Ada Teacher',
    signOut: () => sessionMocks.signOut(),
    syncBeforeSignOut: () => sessionMocks.syncBeforeSignOut(),
}));

const entitlementsState = vi.hoisted(() => {
    const unlimited: Entitlements = {
        user_id: 'teacher-1',
        tier: 'teacher',
        status: 'active',
        source: 'subscription',
        current_period_end: null,
        limits: { cloud_scores: -1, omr_runs: -1, vision_reads: -1, smart_imports: -1, pdf_exports: -1, students: -1 },
    };
    return { current: unlimited, unlimited, loading: false };
});

const freeEntitlements = (): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'free',
    status: 'active',
    source: 'managed',
    current_period_end: null,
    limits: { cloud_scores: 3, omr_runs: 3, vision_reads: 3, smart_imports: 3, pdf_exports: 1, students: 0 },
});

const studentEntitlements = (): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'student',
    status: 'active',
    source: 'managed',
    current_period_end: null,
    limits: { cloud_scores: 0, omr_runs: 0, vision_reads: 0, smart_imports: 0, pdf_exports: 0, students: 0 },
});

vi.mock('@/features/billing/useEntitlements', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useEntitlements: vi.fn(() => ({
        entitlements: entitlementsState.current,
        loading: entitlementsState.loading,
        refresh: vi.fn(),
    })),
}));

vi.mock('@/features/billing/billingApi', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createCheckoutSession: vi.fn(),
    createPortalSession: vi.fn(),
}));

const uploadDocument = vi.fn();
const importDocumentFromImslp = vi.fn();
vi.mock('@/features/library/documentsService', () => ({
    LIBRARY_PAGE_SIZE: 50,
    importDocumentFromImslp: (...args: unknown[]) => importDocumentFromImslp(...args),
    loadDocumentBytes: vi.fn(),
    uploadDocument: (...args: unknown[]) => uploadDocument(...args),
}));

const readCachedLibraryList = vi.fn();
const prependCachedLibraryDocument = vi.fn();
const fetchLibraryBootstrap = vi.fn();
vi.mock('@/features/library/libraryBootstrap', () => ({
    readCachedLibraryList: (...args: unknown[]) => readCachedLibraryList(...args),
    prependCachedLibraryDocument: (...args: unknown[]) => prependCachedLibraryDocument(...args),
    fetchLibraryBootstrap: (...args: unknown[]) => fetchLibraryBootstrap(...args),
    // No answer has just landed in these tests: the cap check asks for one.
    recentLibraryBootstrap: () => null,
}));

const shouldOfferImport = vi.hoisted(() => vi.fn());

vi.mock('@/features/import/importPromptService', () => ({
    recordImportStatus: vi.fn(),
    shouldOfferImport: (...args: unknown[]) => shouldOfferImport(...args),
}));

const prescanDocument = vi.hoisted(() => vi.fn());
vi.mock('@/features/import/prescan', () => ({
    prescanDocument: (...args: unknown[]) => prescanDocument(...args),
}));

/** A routed page with the one thing the tests need from it: browser Back. */
const Page = ({ name }: { name: string }) => {
    const navigate = useNavigate();
    return (
        <div>
            <p>{name}</p>
            <button type="button" onClick={() => navigate(-1)}>
                go back
            </button>
        </div>
    );
};

/** The viewer, saying which score it opened. */
const DocPage = () => {
    const { id } = useParams();
    return (
        <div>
            <Page name="viewer page" />
            <p>score {id}</p>
        </div>
    );
};

/** Ways out of the shell altogether, which unmount it rather than change its page. */
const LeaveShell = () => {
    const navigate = useNavigate();
    return (
        <div>
            <button type="button" onClick={() => navigate('/doc/d1')}>
                open another score
            </button>
            <button type="button" onClick={() => navigate('/terms')}>
                read the terms
            </button>
        </div>
    );
};

const ShellPage = ({ name }: { name: string }) => {
    const { limitNotice, quotaUpgradeHint, openPricing } = useOutletContext<LibraryOutletContext>();
    return (
        <div>
            <Page name={name} />
            <LeaveShell />
            <ScoreLimitNotice limit={limitNotice} upgradeHint={quotaUpgradeHint !== false} onUpgrade={openPricing} />
        </div>
    );
};

/**
 * Drives onImportImslp the way ImslpBrowser does, with a cancel handle that
 * leaving the page aborts.
 */
const importControl = { controller: new AbortController() };
const ImportPage = () => {
    const { onImportImslp, limitNotice, importLimit, quotaExhausted, quotaUpgradeHint, openPricing } =
        useOutletContext<LibraryOutletContext>();
    useEffect(() => () => importControl.controller.abort(), []);
    return (
        <div>
            <p>search page</p>
            <LeaveShell />
            <button
                type="button"
                onClick={() => {
                    importControl.controller = new AbortController();
                    void onImportImslp('a.pdf', 'Sonata', true, undefined, importControl.controller.signal).catch(
                        () => undefined,
                    );
                }}
            >
                import
            </button>
            <ScoreLimitNotice limit={limitNotice} upgradeHint={quotaUpgradeHint !== false} onUpgrade={openPricing} />
            {importLimit ? <p>imports spent</p> : null}
            {quotaExhausted ? <p>uploads blocked</p> : null}
        </div>
    );
};

const listSnapshot = (documents: Array<{ id: string; owner_id: string; archived_at: string | null }>) => ({
    documents,
    hasMore: false,
    favoriteIds: new Set(),
    tags: [],
    documentTags: new Map(),
    entitlements: entitlementsState.current,
    fetchedAtEpoch: 0,
});

const ownedDoc = (id: string, ownerId = 'teacher-1') => ({ id, owner_id: ownerId, archived_at: null });

const shell = (initialEntry = '/library') => (
    <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
            <Route element={<LibraryShell />}>
                <Route path="/library" element={<ShellPage name="library page" />} />
                <Route path="/students" element={<ShellPage name="students page" />} />
                <Route path="/students/:studentId" element={<ShellPage name="student page" />} />
                <Route path="/search" element={<ImportPage />} />
            </Route>
            <Route path="/doc/:id" element={<DocPage />} />
            <Route path="/terms" element={<Page name="terms page" />} />
        </Routes>
    </MemoryRouter>
);

const renderShell = (initialEntry = '/library') => render(shell(initialEntry));

afterEach(() => {
    cleanup();
    sessionMocks.userId = 'teacher-1';
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    performance.clearMarks();
    localStorage.clear();
});

describe('LibraryShell', () => {
    beforeEach(() => {
        entitlementsState.current = entitlementsState.unlimited;
        entitlementsState.loading = false;
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot([]));
        readCachedLibraryList.mockResolvedValue(null);
    });

    const savePendingTeacher = () => {
        for (const slot of ['PERSONAL_MONTHLY', 'PERSONAL_ANNUAL', 'TEACHER_MONTHLY', 'TEACHER_ANNUAL']) {
            vi.stubEnv(`VITE_STRIPE_PRICE_${slot}`, `price_${slot}`);
        }
        savePendingPlan('teacher');
    };

    it('opens the /pricing choice once, after library entitlements load', async () => {
        savePendingTeacher();
        entitlementsState.loading = true;
        const view = renderShell();
        expect(localStorage.getItem('cleffy.pendingPlan')).not.toBeNull();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        entitlementsState.current = { ...freeEntitlements(), trial_eligible: true };
        entitlementsState.loading = false;
        view.rerender(shell());
        expect(await screen.findByRole('heading', { name: 'Start your Teacher trial' })).toBeVisible();
        expect(takePendingPlan()).toBeNull();
        view.unmount();
        renderShell();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    describe('pending Teacher after signup', () => {
        beforeEach(async () => {
            const billing = await vi.importActual<typeof EntitlementsHook>('@/features/billing/useEntitlements');
            const library = await vi.importActual<typeof Bootstrap>('@/features/library/libraryBootstrap');
            vi.mocked(useEntitlements).mockImplementation(billing.useEntitlements);
            fetchLibraryBootstrap.mockImplementation(library.fetchLibraryBootstrap);
            await getDb().entitlements.clear();
            savePendingTeacher();
            rpc.mockResolvedValue({ status: 400, error: { message: 'Bad request' }, data: null });
        });

        afterEach(() => {
            vi.mocked(useEntitlements).mockReset();
        });

        it('blocks paid review when both reads fail, including after reload', async () => {
            const view = renderShell();
            const dialog = within(await screen.findByRole('dialog', { name: 'Plans' }));
            expect(rpc).toHaveBeenCalledWith('library_bootstrap');
            expect(rpc).toHaveBeenCalledWith('get_entitlements', {});
            expect(dialog.queryByRole('heading', { name: 'Review your Teacher subscription' })).toBeNull();
            expect(dialog.queryByRole('checkbox')).toBeNull();
            expect(dialog.getByRole('alert')).toHaveTextContent(/free trial/i);
            expect(dialog.getByRole('button', { name: 'Try again' })).toBeEnabled();
            expect(dialog.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
            expect(createCheckoutSession).not.toHaveBeenCalled();

            view.unmount();
            rpc.mockClear();
            renderShell();
            await waitFor(() => expect(rpc).toHaveBeenCalledWith('get_entitlements', {}));
            expect(localStorage.getItem('cleffy.pendingPlan')).toBeNull();
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(createCheckoutSession).not.toHaveBeenCalled();
        });

        it('explains a confirmed refusal before showing paid consent', async () => {
            rpc.mockResolvedValueOnce({ data: { entitlements: { ...freeEntitlements(), trial_eligible: false } } });
            renderShell();
            const paid = await screen.findByRole('heading', { name: 'Review your Teacher subscription' });
            expect(screen.getByText(/isn’t eligible for a free trial/)).toAppearBefore(paid);
            expect(screen.getByRole('checkbox')).not.toBeChecked();
            expect(screen.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
            expect(createCheckoutSession).not.toHaveBeenCalled();
        });

        it('opens an unticked trial after a delayed successful retry', async () => {
            renderShell();
            const retry = await screen.findByRole('button', { name: 'Try again' });
            expect(screen.queryByRole('checkbox')).toBeNull();
            expect(createCheckoutSession).not.toHaveBeenCalled();

            let reply!: () => void;
            rpc.mockReturnValueOnce(
                new Promise((resolve) => {
                    reply = () => resolve({ data: { entitlements: { ...freeEntitlements(), trial_eligible: true } } });
                }),
            );
            await userEvent.click(retry);
            expect(screen.getByText('Checking for a free trial…')).toBeVisible();
            expect(screen.queryByRole('checkbox')).toBeNull();
            expect(screen.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
            expect(createCheckoutSession).not.toHaveBeenCalled();

            await act(async () => reply());
            expect(await screen.findByRole('heading', { name: 'Start your Teacher trial' })).toBeVisible();
            expect(screen.getByRole('checkbox')).not.toBeChecked();
            expect(screen.queryByText('Review your Teacher subscription')).toBeNull();
            expect(createCheckoutSession).not.toHaveBeenCalled();
        });
    });

    it('offers plans above the library when free Teacher access is ending soon', async () => {
        entitlementsState.current = {
            ...entitlementsState.unlimited,
            source: 'grant',
            current_period_end: new Date(Date.now() + 10 * 86_400_000).toISOString(),
        };
        renderShell();

        const notice = screen.getByText(/Your free Teacher access ends/);
        expect(notice).toAppearBefore(screen.getByText('library page'));
        await userEvent.click(screen.getByRole('button', { name: 'Keep Teacher' }));
        expect(await screen.findByRole('dialog', { name: 'Plans' })).toBeVisible();
    });

    it('tells a teacher by name that free access has ended and offers plans', async () => {
        entitlementsState.current = {
            ...freeEntitlements(),
            access_grant: {
                tier: 'teacher',
                starts_at: '2026-06-01T00:00:00Z',
                ends_at: '2026-12-01T00:00:00Z',
                state: 'ended',
            },
        };
        renderShell();

        const ended = await screen.findByRole('dialog', { name: 'Your free Teacher access has ended' });
        expect(ended).toHaveTextContent("Thanks for trying Cleffy, Ada. You're on Free now, and nothing was charged.");
        await userEvent.click(within(ended).getByRole('button', { name: 'Choose a plan' }));
        expect(await screen.findByRole('dialog', { name: 'Plans' })).toBeVisible();
        expect(screen.queryByRole('dialog', { name: 'Your free Teacher access has ended' })).toBeNull();
    });

    it('puts an uploaded score at the top of the snapshot read before the upload cleared it', async () => {
        const user = userEvent.setup();
        const before = {
            documents: [{ id: 'd1' }],
            hasMore: false,
            favoriteIds: new Set(),
            tags: [],
            documentTags: new Map(),
        };
        readCachedLibraryList.mockResolvedValue(before);
        prependCachedLibraryDocument.mockResolvedValue(undefined);
        const document = { id: 'd2', title: 'New score' };
        uploadDocument.mockResolvedValue({ document });
        renderShell();

        const input = screen.getByLabelText('Upload score', { selector: 'input' });
        await user.upload(input, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }));

        expect(await screen.findByText('viewer page')).toBeInTheDocument();
        expect(readCachedLibraryList).toHaveBeenCalledWith('teacher-1');
        expect(prependCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', before, document);
    });

    it('swaps the upload caption in place while a score uploads', async () => {
        const user = userEvent.setup();
        readCachedLibraryList.mockResolvedValue(null);
        uploadDocument.mockReturnValue(new Promise(() => undefined));
        renderShell();

        const input = screen.getByLabelText('Upload score', { selector: 'input' });
        await user.upload(input, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }));

        expect(await screen.findByLabelText('Uploading…', { selector: 'input' })).toBeDisabled();
        const caption = screen.getByText('Uploading…', { selector: '[data-swap-active]' });
        expect(caption.parentElement).toHaveClass('swap-label');
        expect(screen.getByText('Upload score', { selector: 'span' })).toHaveAttribute('aria-hidden', 'true');
    });

    it('never offers smart import after an upload while the feature is off', async () => {
        const user = userEvent.setup();
        readCachedLibraryList.mockResolvedValue(null);
        uploadDocument.mockResolvedValue({ document: { id: 'd3', title: 'Marked-up score' } });
        shouldOfferImport.mockResolvedValue(true);
        renderShell();

        const input = screen.getByLabelText('Upload score', { selector: 'input' });
        await user.upload(input, new File(['%PDF-1.4'], 'marked.pdf', { type: 'application/pdf' }));

        expect(await screen.findByText('viewer page')).toBeInTheDocument();
        // VITE_FEATURE_SMART_IMPORT is unset in tests, as in the launch build.
        expect(shouldOfferImport).not.toHaveBeenCalled();
    });

    it('opens an imported IMSLP score', async () => {
        const user = userEvent.setup();
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));

        expect(await screen.findByText('viewer page')).toBeInTheDocument();
        expect(importDocumentFromImslp).toHaveBeenCalledWith('a.pdf', 'Sonata', 'teacher-1', true, {
            onStage: undefined,
            signal: importControl.controller.signal,
        });
        expect(perfReport().map((row) => row.mark)).toEqual(['imslp-navigate']);
    });

    it('keeps a score that lands after the user cancelled, without pulling them back to it', async () => {
        const user = userEvent.setup();
        let land: ((value: unknown) => void) | undefined;
        importDocumentFromImslp.mockReturnValue(
            new Promise((resolve) => {
                land = resolve;
            }),
        );
        prependCachedLibraryDocument.mockResolvedValue(undefined);
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));
        await waitFor(() => expect(importDocumentFromImslp).toHaveBeenCalled());
        importControl.controller.abort();
        const document = { id: 'd4', title: 'Sonata', owner_id: 'teacher-1', archived_at: null };
        land?.({ ok: true, document });

        await waitFor(() => expect(prependCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', null, document));
        expect(screen.getByText('search page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(perfReport()).toEqual([]);
    });

    it('reports a failed IMSLP import, but not one the user cancelled while queued', async () => {
        const user = userEvent.setup();
        const { ImslpImportCancelledError } = await import('@/features/imslp/imslpApi');
        importDocumentFromImslp.mockRejectedValueOnce(new ImslpImportCancelledError());
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));
        await waitFor(() => expect(importDocumentFromImslp).toHaveBeenCalledTimes(1));
        expect(toast.error).not.toHaveBeenCalled();

        importDocumentFromImslp.mockRejectedValueOnce(new Error('IMSLP is down'));
        await user.click(screen.getByRole('button', { name: 'import' }));
        // A toast: the import is over, and nothing on the page waits on it.
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('IMSLP is down'));
    });

    describe('account menu plan', () => {
        const endsAt = '2099-05-21T12:00:00Z';
        const teacher: Entitlements = {
            ...entitlementsState.unlimited,
            status: 'trialing',
            current_period_end: endsAt,
        };
        const deferred = { ...teacher, trial_recorded: false, trial_end: null };

        const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
            await user.click(screen.getByRole('button', { name: 'Account menu (Ada Teacher)' }));
            return within(await screen.findByRole('menu', { name: 'Account' }));
        };

        const expectPlainTeacher = async (user: ReturnType<typeof userEvent.setup>) => {
            const menu = await openMenu(user);
            expect(menu.queryByText(/trial/i)).not.toBeInTheDocument();
            const badge = menu.getByText('Teacher');
            expect(badge).toBeVisible();
            expect(badge).not.toHaveClass('bg-rose-100!');
        };

        it('shows Teacher without a trial for a deferred first payment, including after reload', async () => {
            const user = userEvent.setup();
            entitlementsState.current = deferred;
            const view = renderShell();
            await expectPlainTeacher(user);

            view.unmount();
            renderShell();
            await expectPlainTeacher(user);
        });

        it('shows a recorded trial and drops it when switching to a deferred Teacher', async () => {
            const user = userEvent.setup();
            entitlementsState.current = { ...teacher, trial_recorded: true, trial_end: endsAt };
            const view = renderShell();
            const menu = await openMenu(user);
            expect(menu.getByText('Teacher · trial')).toHaveClass('bg-rose-100!', 'text-rose-800!');

            await user.keyboard('{Escape}');
            sessionMocks.userId = 'teacher-2';
            entitlementsState.current = { ...deferred, user_id: sessionMocks.userId };
            view.rerender(shell());
            await expectPlainTeacher(user);
        });

        it.each([
            ['a legacy response without trial proof', { ...teacher, trial_end: endsAt }],
            [
                'a recorded trial without dates',
                { ...teacher, trial_recorded: true, current_period_end: null, trial_end: null },
            ],
        ] as const)('shows plain Teacher for %s', async (_, entitlements) => {
            entitlementsState.current = entitlements;
            renderShell();
            await expectPlainTeacher(userEvent.setup());
        });

        it.each([
            ['Free', freeEntitlements()],
            ['Student', studentEntitlements()],
        ] as const)('keeps %s neutral even with trialing status', async (label, entitlements) => {
            entitlementsState.current = { ...entitlements, status: 'trialing' };
            renderShell();
            const menu = await openMenu(userEvent.setup());
            expect(menu.getByText(label)).toHaveClass('bg-ink/6', 'text-ink-soft');
        });
    });

    it('opens the account menu on paper, as the viewer’s Export menu does', async () => {
        const user = userEvent.setup();
        renderShell();

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));

        const menu = await screen.findByRole('menu', { name: 'Account' });
        expect(menu).toHaveClass('bg-paper', 'rounded-[18px]');
        expect(menu).not.toHaveClass('bg-white');
    });

    it('keeps the account menu closed after coming back to the route it was opened on', async () => {
        const user = userEvent.setup();
        renderShell();

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));
        expect(await screen.findByRole('menu', { name: 'Account' })).toBeInTheDocument();

        // Enter on a link dispatches click and no pointerdown, so the menu's
        // outside-click listener never learns that the route changed.
        const studentsLink = screen.getByRole('link', { name: 'Students' });
        // Wait for the menu's scheduled initial focus before focusing the nav
        // link; otherwise pending focus work can steal Enter on a busy CI worker.
        await waitFor(() => expect(screen.getByRole('menu', { name: 'Account' })).toHaveFocus());
        studentsLink.focus();
        expect(studentsLink).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(await screen.findByText('students page')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'go back' }));
        expect(await screen.findByText('library page')).toBeInTheDocument();
        expect(screen.queryByRole('menu', { name: 'Account' })).not.toBeInTheDocument();
    });

    it('says it is saving changes while the upload before sign-out runs', async () => {
        const user = userEvent.setup();
        let finish: (r: { pending: number; refused: number }) => void = () => undefined;
        sessionMocks.syncBeforeSignOut.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        renderShell();

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

        // The menu closed on click; the wait must still be visible.
        expect(screen.getByRole('status')).toHaveTextContent('Saving changes…');
        expect(screen.getByRole('progressbar', { name: 'Saving changes before signing out' })).toBeInTheDocument();
        // Reopening the menu does not offer a second sign-out meanwhile.
        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        // Disabled the menu way: still focusable for screen readers, but inert.
        expect(await screen.findByRole('menuitem', { name: 'Saving changes…' })).toHaveAttribute(
            'aria-disabled',
            'true',
        );
        expect(sessionMocks.signOut).not.toHaveBeenCalled();

        finish({ pending: 0, refused: 0 });
        await waitFor(() => expect(sessionMocks.signOut).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('keeps the saving status and its progress inside the bar, off the page below', async () => {
        const user = userEvent.setup();
        sessionMocks.syncBeforeSignOut.mockReturnValue(new Promise(() => undefined));
        renderShell('/search');

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

        const status = screen.getByRole('status');
        expect(status).toHaveClass('absolute', 'bottom-px', 'pointer-events-none');
        expect(status).not.toHaveClass('sm:top-full');
        expect(status.closest('.relative')).toHaveClass('sm:h-16');
        const progress = screen.getByRole('progressbar', { name: 'Saving changes before signing out' });
        expect(progress).toHaveClass('sm:top-[var(--safe-top)]', 'sm:bottom-auto', 'sm:pointer-events-none');
        expect(progress).not.toHaveClass('sm:top-full');
    });

    it('lets the side safe-area insets share the gutter from sm up instead of adding to it', async () => {
        const user = userEvent.setup();
        sessionMocks.syncBeforeSignOut.mockReturnValue(new Promise(() => undefined));
        renderShell('/search');

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

        expect(screen.getByRole('banner')).toHaveClass('sm:pl-0', 'sm:pr-0');
        const row = screen.getByRole('navigation', { name: 'Main' }).parentElement;
        expect(row).toHaveClass(
            'sm:pl-[max(1.5rem,var(--safe-left))]',
            'sm:pr-[max(1.5rem,var(--safe-right))]',
            'lg:pl-[max(2.5rem,var(--safe-left))]',
            'lg:pr-[max(2.5rem,var(--safe-right))]',
        );
        expect(screen.getByRole('status')).toHaveClass(
            'sm:right-[max(1.5rem,var(--safe-right))]',
            'lg:right-[max(2.5rem,var(--safe-right))]',
        );
    });

    it('offers help and the legal pages from the account menu', async () => {
        const user = userEvent.setup();
        renderShell();

        await user.click(await screen.findByRole('button', { name: /Account menu/ }));
        expect(
            within(await screen.findByRole('menu', { name: 'Account' }))
                .getAllByRole('menuitem')
                .filter(
                    (item) =>
                        !item.classList.contains('pointer-coarse:min-h-11') &&
                        !item.classList.contains('pointer-coarse:hit-44'),
                )
                .map((item) => item.textContent),
        ).toEqual([]);
        expect(await screen.findByRole('menuitem', { name: 'Help & support' })).toHaveAttribute(
            'href',
            'mailto:support@cleffy.io',
        );
        expect(await screen.findByRole('menuitem', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
        expect(await screen.findByRole('menuitem', { name: 'Terms' })).toHaveAttribute('href', '/terms');
        expect(await screen.findByRole('menuitem', { name: 'Refunds' })).toHaveAttribute('href', '/refunds');
        expect(await screen.findByRole('menuitem', { name: 'Copyright' })).toHaveAttribute('href', '/copyright');
    });

    it('marks only the current tab as the current page', () => {
        renderShell('/search');
        const nav = screen.getByRole('navigation', { name: 'Main' });
        expect(within(nav).getByRole('link', { name: 'Find a score' })).toHaveAttribute('aria-current', 'page');
        expect(within(nav).getByRole('link', { name: 'Library' })).not.toHaveAttribute('aria-current');
    });

    it('keeps the Students tab current on one student’s page', async () => {
        renderShell('/students/student-1');
        const nav = screen.getByRole('navigation', { name: 'Main' });
        expect(await within(nav).findByRole('link', { name: 'Students' })).toHaveAttribute('aria-current', 'page');
        expect(within(nav).getByRole('link', { name: 'Library' })).not.toHaveAttribute('aria-current');
    });

    it('tabs through the wordmark, the nav, the upload and the account menu in that order', async () => {
        const user = userEvent.setup();
        renderShell('/search');
        const nav = () => screen.getByRole('navigation', { name: 'Main' });
        const expected = [
            () => screen.getByRole('link', { name: 'Cleffy' }),
            () => within(nav()).getByRole('link', { name: 'Library' }),
            () => within(nav()).getByRole('link', { name: 'Students' }),
            () => within(nav()).getByRole('link', { name: 'Find a score' }),
            () => screen.getByLabelText('Upload score'),
            () => screen.getByRole('button', { name: /Account menu/ }),
        ];
        for (const element of expected) {
            await user.tab();
            expect(document.activeElement).toBe(element());
        }
    });

    it('pads the chrome for the iPhone status bar', () => {
        renderShell();
        expect(screen.getByRole('banner')).toHaveClass('pt-[var(--safe-top)]');
    });

    it('explains the owned-score cap, with the way to the plans, before any upload is tried', async () => {
        // The greyed-out button alone said nothing: the notice used to wait for a
        // refusal that a disabled button can never produce.
        entitlementsState.current = freeEntitlements();
        const docs = [ownedDoc('d1'), ownedDoc('d2'), ownedDoc('d3')];
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot(docs));
        readCachedLibraryList.mockResolvedValue(listSnapshot(docs));
        renderShell();

        const input = await screen.findByLabelText('Upload score', { selector: 'input' });
        await waitFor(() => expect(input).toBeDisabled());
        expect(uploadDocument).not.toHaveBeenCalled();
        expect(screen.queryByRole('progressbar', { name: 'Uploading score' })).not.toBeInTheDocument();
        expect(screen.getByText('You have reached your 3 free cloud scores')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'See plans' })).toBeInTheDocument();
    });

    it('refuses an add at the cap with the plan notice, not a bare red error', async () => {
        const user = userEvent.setup();
        entitlementsState.current = freeEntitlements();
        const docs = [ownedDoc('d1'), ownedDoc('d2'), ownedDoc('d3')];
        // The cap is only known from the snapshot read at the moment of the add.
        fetchLibraryBootstrap.mockReturnValue(new Promise(() => undefined));
        readCachedLibraryList.mockResolvedValueOnce(null).mockResolvedValue(listSnapshot(docs));
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));

        expect(await screen.findByText('You have reached your 3 free cloud scores')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'See plans' })).toBeInTheDocument();
        expect(screen.queryByText(/^error:/)).not.toBeInTheDocument();
        expect(importDocumentFromImslp).not.toHaveBeenCalled();
    });

    it("blocks only IMSLP adds when the month's imports are spent, and says which allowance it was", async () => {
        const user = userEvent.setup();
        entitlementsState.current = freeEntitlements();
        const { LimitReachedError } = await import('@/features/billing/limitErrors');
        importDocumentFromImslp.mockRejectedValue(
            new LimitReachedError({ code: 'limit_reached', metric: 'smart_imports', limit: 2, tier: 'free' }),
        );
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));

        expect(
            await screen.findByText('You have used your 2 free imports from Find a score this month'),
        ).toBeInTheDocument();
        expect(screen.getByText('imports spent')).toBeInTheDocument();
        // Uploading a PDF of one's own draws on a different allowance.
        expect(screen.queryByText('uploads blocked')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Upload score', { selector: 'input' })).not.toBeDisabled();
    });

    it('does not show a limit notice below the cap', async () => {
        entitlementsState.current = freeEntitlements();
        const docs = [ownedDoc('d1'), ownedDoc('d2')];
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot(docs));
        readCachedLibraryList.mockResolvedValue(listSnapshot(docs));
        renderShell();

        const input = await screen.findByLabelText('Upload score', { selector: 'input' });
        await waitFor(() => expect(fetchLibraryBootstrap).toHaveBeenCalled());
        expect(input).not.toBeDisabled();
        expect(screen.queryByRole('button', { name: 'See plans' })).not.toBeInTheDocument();
        expect(screen.queryByText(/reached your 3 free cloud scores/)).not.toBeInTheDocument();
    });

    it('does not treat a shared-only library as at the cap', async () => {
        entitlementsState.current = freeEntitlements();
        const docs = [ownedDoc('s1', 'someone-else'), ownedDoc('s2', 'someone-else'), ownedDoc('s3', 'someone-else')];
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot(docs));
        readCachedLibraryList.mockResolvedValue(listSnapshot(docs));
        renderShell();

        const input = await screen.findByLabelText('Upload score', { selector: 'input' });
        await waitFor(() => expect(fetchLibraryBootstrap).toHaveBeenCalled());
        expect(input).not.toBeDisabled();
        expect(screen.queryByRole('button', { name: 'See plans' })).not.toBeInTheDocument();
        expect(screen.queryByText(/reached your 3 free cloud scores/)).not.toBeInTheDocument();
    });

    it('disables upload for a student without an upgrade notice', async () => {
        entitlementsState.current = studentEntitlements();
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot([]));
        readCachedLibraryList.mockResolvedValue(listSnapshot([]));
        renderShell();

        const input = await screen.findByLabelText('Upload score', { selector: 'input' });
        expect(input).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'See plans' })).not.toBeInTheDocument();
        expect(screen.queryByText(/reached your 0 free cloud scores/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Upgrade for unlimited scores/)).not.toBeInTheDocument();
    });

    it('says once, without red error text, that a student cannot add a score', async () => {
        const user = userEvent.setup();
        entitlementsState.current = studentEntitlements();
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot([]));
        readCachedLibraryList.mockResolvedValue(listSnapshot([]));
        renderShell('/search');

        await user.click(screen.getByRole('button', { name: 'import' }));

        await waitFor(() => expect(screen.getAllByText('This account cannot add cloud scores.')).toHaveLength(1));
        expect(screen.queryByText(/^error:/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'See plans' })).not.toBeInTheDocument();
        expect(importDocumentFromImslp).not.toHaveBeenCalled();
    });
});

describe('LibraryShell upload bar', () => {
    beforeEach(() => {
        entitlementsState.current = entitlementsState.unlimited;
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot([]));
        readCachedLibraryList.mockResolvedValue(null);
        prependCachedLibraryDocument.mockResolvedValue(undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const reduceMotion = () =>
        vi.stubGlobal(
            'matchMedia',
            vi.fn((query: string) => ({
                matches: query.includes('reduce'),
                media: query,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
            })),
        );
    const pickFile = () =>
        fireEvent.change(screen.getByLabelText('Upload score', { selector: 'input' }), {
            target: { files: [new File(['%PDF-1.4'], 'nocturne.pdf', { type: 'application/pdf' })] },
        });
    const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const bar = (name = 'Uploading score') => screen.getByRole('progressbar', { name });
    const uploadReaching = (pct: number) =>
        uploadDocument.mockImplementation(
            async (_file: File, _user: string, onProgress: (p: { loaded: number; total: number }) => void) => {
                onProgress({ loaded: pct, total: 100 });
                return { document: { id: 'd9', title: 'Nocturne' } };
            },
        );

    it('fills to 100%, holds, fades, then opens the score with a toast', async () => {
        uploadReaching(40);
        renderShell();
        pickFile();
        await elapse(0);

        // Done, whatever the last progress event said.
        expect(bar()).toHaveAttribute('aria-valuenow', '100');
        expect(bar()).not.toHaveAttribute('data-done');

        // The 200ms fill, then the 120ms hold.
        await elapse(319);
        expect(bar()).not.toHaveAttribute('data-done');
        await elapse(1);
        expect(bar()).toHaveAttribute('data-done');
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).not.toHaveBeenCalled();

        // The 150ms fade, then the viewer and the toast together.
        await elapse(150);
        expect(screen.getByText('viewer page')).toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
    });

    it('does not wait on a fill that already happened', async () => {
        uploadReaching(100);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(120);
        expect(bar()).toHaveAttribute('data-done');
    });

    it('jumps to full under reduced motion, keeping the hold and the fade', async () => {
        reduceMotion();
        uploadReaching(40);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(119);
        expect(bar()).not.toHaveAttribute('data-done');
        await elapse(1);
        expect(bar()).toHaveAttribute('data-done');
        await elapse(150);
        expect(screen.getByText('viewer page')).toBeInTheDocument();
    });

    it('fades a failed upload where it stopped and says why in a toast', async () => {
        uploadDocument.mockImplementation(
            async (_file: File, _user: string, onProgress: (p: { loaded: number; total: number }) => void) => {
                onProgress({ loaded: 40, total: 100 });
                throw new Error('The connection dropped');
            },
        );
        renderShell();
        pickFile();
        await elapse(0);

        expect(bar()).toHaveAttribute('aria-valuenow', '40');
        expect(bar()).toHaveAttribute('data-done');
        expect(toast.error).toHaveBeenCalledWith('The connection dropped');
        await elapse(150);
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
        expect(screen.getByText('library page')).toBeInTheDocument();
        expect(toast.success).not.toHaveBeenCalled();
    });

    it('skips the hold, and stays put, for a teacher who has moved to another page', async () => {
        let finish: (value: unknown) => void = () => undefined;
        uploadDocument.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        renderShell();
        pickFile();
        await elapse(0);
        fireEvent.click(screen.getByRole('link', { name: /Find a score/ }));
        expect(screen.getByText('search page')).toBeInTheDocument();

        finish({ document: { id: 'd9', title: 'Nocturne' } });
        await elapse(0);
        // No hold: the toast is up at once, and the teacher is not pulled back.
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
        await elapse(500);
        expect(screen.getByText('search page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(prependCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', null, {
            id: 'd9',
            title: 'Nocturne',
        });
    });

    it('stays on the page a teacher goes to during the upload hold', async () => {
        uploadReaching(100);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(60);
        expect(bar()).not.toHaveAttribute('data-done');

        fireEvent.click(screen.getByRole('link', { name: /Find a score/ }));
        await elapse(500);
        expect(screen.getByText('search page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        // Saved and cached all the same, and the toast says where it went.
        expect(prependCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', null, {
            id: 'd9',
            title: 'Nocturne',
        });
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
    });

    it('stays on the page a teacher goes to during the upload fade', async () => {
        uploadReaching(100);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(120);
        expect(bar()).toHaveAttribute('data-done');

        await elapse(75);
        fireEvent.click(screen.getByRole('link', { name: /Find a score/ }));
        await elapse(500);
        expect(screen.getByText('search page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
    });

    it('stays on the score a teacher opens, leaving the shell, during the upload hold', async () => {
        uploadReaching(100);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(60);
        expect(bar()).not.toHaveAttribute('data-done');

        fireEvent.click(screen.getByRole('button', { name: 'open another score' }));
        await elapse(500);
        expect(screen.getByText('score d1')).toBeInTheDocument();
        expect(screen.queryByText('score d9')).not.toBeInTheDocument();
        expect(prependCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', null, {
            id: 'd9',
            title: 'Nocturne',
        });
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
    });

    it('stays on the legal page a teacher opens, leaving the shell, during the upload fade', async () => {
        uploadReaching(100);
        renderShell();
        pickFile();
        await elapse(0);
        await elapse(120);
        expect(bar()).toHaveAttribute('data-done');

        await elapse(75);
        fireEvent.click(screen.getByRole('button', { name: 'read the terms' }));
        await elapse(500);
        expect(screen.getByText('terms page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
    });

    describe('with smart import on', () => {
        beforeEach(async () => {
            // Loaded up front, so the offer renders the moment it is made.
            await dialogPanelModule.load();
            (features as { smartImport: boolean }).smartImport = true;
            prescanDocument.mockResolvedValue(true);
            shouldOfferImport.mockResolvedValue(true);
        });

        afterEach(() => {
            (features as { smartImport: boolean }).smartImport = false;
        });

        const offer = () => screen.queryByRole('alertdialog', { name: 'Existing marks found' });

        it('offers the import after the finish to a teacher still on the page', async () => {
            uploadReaching(100);
            renderShell();
            pickFile();
            await elapse(0);
            expect(offer()).not.toBeInTheDocument();
            await elapse(270);
            expect(offer()).toBeInTheDocument();
            expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
        });

        it('does not put the offer to a teacher who left during the hold', async () => {
            uploadReaching(100);
            renderShell();
            pickFile();
            await elapse(0);
            await elapse(60);

            fireEvent.click(screen.getByRole('link', { name: /Find a score/ }));
            await elapse(500);
            expect(offer()).not.toBeInTheDocument();
            expect(screen.getByText('search page')).toBeInTheDocument();
            expect(toast.success).toHaveBeenCalledWith('Score uploaded', { description: 'Nocturne' });
        });

        it('does not put the offer to a teacher who left during the fade', async () => {
            uploadReaching(100);
            renderShell();
            pickFile();
            await elapse(0);
            await elapse(120);
            expect(bar()).toHaveAttribute('data-done');

            await elapse(75);
            fireEvent.click(screen.getByRole('link', { name: /Find a score/ }));
            await elapse(500);
            expect(offer()).not.toBeInTheDocument();
            expect(screen.getByText('search page')).toBeInTheDocument();
        });
    });

    it('runs the upload bar along the top of the bar from sm up, off the current tab underline', async () => {
        uploadReaching(40);
        renderShell();
        pickFile();
        await elapse(0);
        expect(bar()).toHaveClass('sm:top-[var(--safe-top)]', 'sm:bottom-auto');
    });

    it('runs the IMSLP import bar along the top of the bar from sm up, off the current tab underline', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        expect(bar('Importing score')).toHaveClass('sm:top-[var(--safe-top)]', 'sm:bottom-auto');
    });

    it('turns the IMSLP sweep into a full bar for the same beat before opening the score', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);

        expect(bar('Importing score')).toHaveAttribute('aria-valuenow', '100');
        await elapse(120);
        expect(bar('Importing score')).toHaveAttribute('data-done');
        await elapse(150);
        expect(screen.getByText('viewer page')).toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    it('stays on the Library for a teacher who leaves Search during the hold', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(60);
        expect(bar('Importing score')).not.toHaveAttribute('data-done');

        fireEvent.click(screen.getByRole('link', { name: 'Library' }));
        expect(importControl.controller.signal.aborted).toBe(true);
        await elapse(500);
        expect(screen.getByText('library page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        // The score is still theirs: the toast says where it went.
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    it('stays on the Library for a teacher who leaves Search during the fade', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(120);
        expect(bar('Importing score')).toHaveAttribute('data-done');

        await elapse(75);
        fireEvent.click(screen.getByRole('link', { name: 'Library' }));
        expect(importControl.controller.signal.aborted).toBe(true);
        await elapse(500);
        expect(screen.getByText('library page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    // The two cases above leave Search and abort at once. These pull the two
    // apart, so each check after the finish is shown to matter on its own.
    it('does not open an IMSLP score cancelled during the finish, on the same page', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(60);

        importControl.controller.abort();
        await elapse(500);
        expect(screen.getByText('search page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    it('does not open an IMSLP score from another page, even when the import was not cancelled', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(60);

        // Detach the import's cancel handle, so leaving Search changes the
        // page without aborting it.
        const { signal } = importControl.controller;
        importControl.controller = new AbortController();
        fireEvent.click(screen.getByRole('link', { name: 'Library' }));
        expect(signal.aborted).toBe(false);
        await elapse(500);
        expect(screen.getByText('library page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    // Leaving the shell unmounts Search, which aborts the import too; these
    // detach the cancel handle as above, so the shell's own check is shown
    // to hold for an import with nothing to abort it.
    it('does not open an IMSLP score past a teacher who leaves the shell during the hold', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(60);

        const { signal } = importControl.controller;
        importControl.controller = new AbortController();
        fireEvent.click(screen.getByRole('button', { name: 'open another score' }));
        expect(signal.aborted).toBe(false);
        await elapse(500);
        expect(screen.getByText('score d1')).toBeInTheDocument();
        expect(screen.queryByText('score d3')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });

    it('does not open an IMSLP score past a teacher who leaves the shell during the fade', async () => {
        importDocumentFromImslp.mockResolvedValue({ ok: true, document: { id: 'd3', title: 'Sonata' } });
        renderShell('/search');
        fireEvent.click(screen.getByRole('button', { name: 'import' }));
        await elapse(0);
        await elapse(120);
        expect(bar('Importing score')).toHaveAttribute('data-done');

        await elapse(75);
        const { signal } = importControl.controller;
        importControl.controller = new AbortController();
        fireEvent.click(screen.getByRole('button', { name: 'read the terms' }));
        expect(signal.aborted).toBe(false);
        await elapse(500);
        expect(screen.getByText('terms page')).toBeInTheDocument();
        expect(screen.queryByText('viewer page')).not.toBeInTheDocument();
        expect(toast.success).toHaveBeenCalledWith('Score imported', { description: 'Sonata' });
    });
});

const INDEX_CSS = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

const luminance = (color: string) => {
    const channel = (i: number) => {
        const v = parseInt(color.slice(1 + i * 2, 3 + i * 2), 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
};

const contrast = (a: string, b: string) => {
    const [la, lb] = [luminance(a), luminance(b)];
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

describe('LibraryShell account menu trigger', () => {
    beforeEach(() => {
        entitlementsState.current = entitlementsState.unlimited;
        fetchLibraryBootstrap.mockResolvedValue(listSnapshot([]));
        readCachedLibraryList.mockResolvedValue(null);
    });

    it('paints the avatar teacher red #dc2626 with white initials at 4.5:1 or better', async () => {
        renderShell();

        const trigger = await screen.findByRole('button', { name: /Account menu/ });
        const avatar = trigger.querySelector('[aria-hidden="true"]');
        expect(avatar?.classList).toContain('bg-teacher-red');
        expect(avatar?.classList).toContain('text-white');
        expect([...(avatar?.classList ?? [])].filter((c) => c.startsWith('bg-red-'))).toEqual([]);

        const teacherRed = INDEX_CSS.match(/--color-teacher-red:\s*(#[0-9a-f]{6});/)?.[1];
        expect(teacherRed).toBe('#dc2626');
        expect(contrast(teacherRed ?? '', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    });

    it('gives coarse pointers a 44px hit area at every width', async () => {
        renderShell();

        const trigger = await screen.findByRole('button', { name: /Account menu/ });
        const tokens = [...trigger.classList];
        expect(tokens).toContain('pointer-coarse:hit-44');
        expect(tokens.filter((c) => c.endsWith(':hit-44') && c !== 'pointer-coarse:hit-44')).toEqual([]);
    });
});
