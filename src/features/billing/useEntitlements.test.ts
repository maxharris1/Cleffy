// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as EntitlementsServiceModule from '@/features/billing/entitlementsService';
import { trialEligibilityOf, useEntitlements } from '@/features/billing/useEntitlements';
import { writeHotEntitlements } from '@/features/library/libraryHotCache';
import type { Entitlements } from '@/types/database';

const readCachedEntitlements = vi.fn();
const loadEntitlements = vi.fn();
const fetchLibraryBootstrap = vi.fn();
const fallbackValues = new WeakSet<Entitlements>();

const markFallback = (value: Entitlements): Entitlements => {
    fallbackValues.add(value);
    return value;
};

vi.mock('@/features/billing/entitlementsService', async (importOriginal) => {
    const actual = await importOriginal<typeof EntitlementsServiceModule>();
    return {
        downgradeExpired: actual.downgradeExpired,
        freeEntitlements: actual.freeEntitlements,
        readCachedEntitlements: (...args: unknown[]) => readCachedEntitlements(...args),
        loadEntitlements: (...args: unknown[]) => loadEntitlements(...args),
        isFallbackEntitlements: (value: Entitlements) => fallbackValues.has(value),
    };
});

vi.mock('@/features/library/libraryBootstrap', () => ({
    fetchLibraryBootstrap: (...args: unknown[]) => fetchLibraryBootstrap(...args),
}));

const entitlements = (tier: Entitlements['tier']): Entitlements => ({
    user_id: 'teacher-1',
    tier,
    status: null,
    source: 'none',
    current_period_end: null,
    limits: { cloud_scores: 3, omr_runs: 3, vision_reads: 5, smart_imports: 2, pdf_exports: 1, students: 0 },
});

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
};

/** Records the order in which the hook reached for its two sources. */
const order: string[] = [];

beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    order.length = 0;
    readCachedEntitlements.mockImplementation(async () => {
        order.push('cache');
        return null;
    });
    loadEntitlements.mockImplementation(async () => {
        order.push('server');
        return entitlements('free');
    });
    fetchLibraryBootstrap.mockImplementation(async () => {
        order.push('bootstrap');
        return { entitlements: entitlements('teacher') };
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('useEntitlements', () => {
    it('keeps library billing loading until the bootstrap checks the cached plan', async () => {
        writeHotEntitlements('teacher-1', entitlements('free'));
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
        expect(result.current.entitlements?.tier).toBe('free');
        expect(result.current.loading).toBe(true);
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entitlements?.tier).toBe('teacher');
    });

    it('dispatches the server request before waiting on the cache read', async () => {
        const { result } = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(order).toEqual(['server', 'cache']);
        expect(result.current.entitlements?.tier).toBe('free');
    });

    it('dispatches the bootstrap before the cache read when the library shell asks', async () => {
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(order).toEqual(['bootstrap', 'cache']);
        expect(result.current.entitlements?.tier).toBe('teacher');
        expect(loadEntitlements).not.toHaveBeenCalled();
    });

    it('does not paint a cached plan over a fresh one that arrived first', async () => {
        const cacheRead = deferred<Entitlements>();
        readCachedEntitlements.mockReturnValue(cacheRead.promise);
        const { result } = renderHook(() => useEntitlements('teacher-1'));

        await waitFor(() => expect(result.current.entitlements?.tier).toBe('free'));
        cacheRead.resolve(entitlements('academy'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entitlements?.tier).toBe('free');
    });

    it('paints the cached plan while the server is still out, then the fresh one', async () => {
        const server = deferred<Entitlements>();
        loadEntitlements.mockReturnValue(server.promise);
        readCachedEntitlements.mockResolvedValue(entitlements('teacher'));
        const { result } = renderHook(() => useEntitlements('teacher-1'));

        await waitFor(() => expect(result.current.entitlements?.tier).toBe('teacher'));
        server.resolve(entitlements('free'));
        await waitFor(() => expect(result.current.entitlements?.tier).toBe('free'));
    });

    it('falls back to the lean RPC when the bootstrap fails', async () => {
        fetchLibraryBootstrap.mockRejectedValue(new Error('rpc missing'));
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entitlements?.tier).toBe('free');
        expect(loadEntitlements).toHaveBeenCalledWith('teacher-1');
    });

    it('carries trial_eligible and trial_end from the lean RPC', async () => {
        loadEntitlements.mockResolvedValue({
            ...entitlements('teacher'),
            status: 'trialing',
            source: 'subscription',
            current_period_end: '2027-01-01T00:00:00Z',
            trial_eligible: false,
            trial_end: '2027-01-01T00:00:00Z',
        });
        const { result } = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entitlements?.trial_eligible).toBe(false);
        expect(result.current.entitlements?.trial_end).toBe('2027-01-01T00:00:00Z');
    });

    it('carries trial_eligible and trial_end from the library bootstrap', async () => {
        fetchLibraryBootstrap.mockResolvedValue({
            entitlements: {
                ...entitlements('teacher'),
                status: 'trialing',
                source: 'subscription',
                current_period_end: '2027-01-01T00:00:00Z',
                trial_eligible: false,
                trial_end: '2027-01-01T00:00:00Z',
            },
        });
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.entitlements?.trial_eligible).toBe(false);
        expect(result.current.entitlements?.trial_end).toBe('2027-01-01T00:00:00Z');
        expect(loadEntitlements).not.toHaveBeenCalled();
    });

    it('shares fresh entitlements across mounted hooks for the same user', async () => {
        const trialing: Entitlements = {
            ...entitlements('teacher'),
            status: 'trialing',
            source: 'subscription',
            current_period_end: '2027-01-01T00:00:00Z',
            trial_end: '2027-01-01T00:00:00Z',
        };
        const active: Entitlements = {
            ...entitlements('teacher'),
            status: 'active',
            source: 'subscription',
            current_period_end: '2027-02-01T00:00:00Z',
            trial_end: null,
        };
        loadEntitlements.mockResolvedValueOnce(trialing).mockResolvedValueOnce(active);

        const shell = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: false }));
        await waitFor(() => expect(shell.result.current.entitlements?.status).toBe('trialing'));

        const account = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(account.result.current.entitlements?.status).toBe('active'));
        expect(shell.result.current.entitlements?.status).toBe('active');
    });

    it('shares refresh() results with sibling hooks for the same user without leaking across users', async () => {
        const trialing: Entitlements = { ...entitlements('teacher'), status: 'trialing', source: 'subscription' };
        const active: Entitlements = { ...entitlements('teacher'), status: 'active', source: 'subscription' };
        const otherUser: Entitlements = {
            ...entitlements('teacher'),
            user_id: 'teacher-2',
            status: 'trialing',
            source: 'subscription',
        };
        loadEntitlements.mockImplementation(async (uid: string) => (uid === 'teacher-2' ? otherUser : trialing));

        const shell = renderHook(() => useEntitlements('teacher-1'));
        const account = renderHook(() => useEntitlements('teacher-1'));
        const sibling = renderHook(() => useEntitlements('teacher-2'));
        await waitFor(() => {
            expect(shell.result.current.entitlements?.status).toBe('trialing');
            expect(account.result.current.entitlements?.status).toBe('trialing');
            expect(sibling.result.current.entitlements?.status).toBe('trialing');
        });

        loadEntitlements.mockResolvedValueOnce(active);
        await act(async () => {
            await account.result.current.refresh();
        });

        expect(account.result.current.entitlements?.status).toBe('active');
        expect(shell.result.current.entitlements?.status).toBe('active');
        expect(sibling.result.current.entitlements?.status).toBe('trialing');
    });

    it('does not let an older in-flight read overwrite a newer confirmed status', async () => {
        const older = deferred<Entitlements>();
        const newer = deferred<Entitlements>();
        loadEntitlements.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

        const shell = renderHook(() => useEntitlements('teacher-1'));
        const account = renderHook(() => useEntitlements('teacher-1'));

        newer.resolve({ ...entitlements('teacher'), status: 'active', source: 'subscription' });
        await waitFor(() => expect(shell.result.current.entitlements?.status).toBe('active'));

        older.resolve({ ...entitlements('teacher'), status: 'trialing', source: 'subscription' });
        await act(async () => {
            await Promise.resolve();
        });
        expect(shell.result.current.entitlements?.status).toBe('active');
        expect(account.result.current.entitlements?.status).toBe('active');
    });

    it('does not let a later fallback read block an earlier successful read', async () => {
        const older = deferred<Entitlements>();
        const newer = deferred<Entitlements>();
        loadEntitlements.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

        const shell = renderHook(() => useEntitlements('teacher-1'));
        const account = renderHook(() => useEntitlements('teacher-1'));

        newer.resolve(markFallback(entitlements('free')));
        await waitFor(() => expect(account.result.current.entitlements?.tier).toBe('free'));

        older.resolve({ ...entitlements('teacher'), status: 'active', source: 'subscription' });
        await waitFor(() => {
            expect(shell.result.current.entitlements?.tier).toBe('teacher');
            expect(shell.result.current.entitlements?.status).toBe('active');
            expect(account.result.current.entitlements?.tier).toBe('teacher');
            expect(account.result.current.entitlements?.status).toBe('active');
        });
    });

    it('does not let a failing bootstrap-to-lean fallback block an earlier successful read', async () => {
        const older = deferred<Entitlements>();
        loadEntitlements.mockReturnValueOnce(older.promise).mockResolvedValueOnce(markFallback(entitlements('free')));
        fetchLibraryBootstrap.mockRejectedValueOnce(new Error('network error'));

        const account = renderHook(() => useEntitlements('teacher-1'));
        const shell = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));

        await waitFor(() => expect(shell.result.current.entitlements?.tier).toBe('free'));

        older.resolve({ ...entitlements('teacher'), status: 'active', source: 'subscription' });
        await waitFor(() => {
            expect(shell.result.current.entitlements?.tier).toBe('teacher');
            expect(account.result.current.entitlements?.tier).toBe('teacher');
        });
    });

    it('does not let a failing refresh() fallback block an earlier read or clobber a confirmed plan', async () => {
        const initial = deferred<Entitlements>();
        loadEntitlements.mockReturnValueOnce(initial.promise);

        const shell = renderHook(() => useEntitlements('teacher-1'));

        loadEntitlements.mockResolvedValueOnce(markFallback(entitlements('free')));
        await act(async () => {
            await shell.result.current.refresh();
        });
        expect(shell.result.current.entitlements?.tier).toBe('free');

        initial.resolve({ ...entitlements('teacher'), status: 'active', source: 'subscription' });
        await waitFor(() => expect(shell.result.current.entitlements?.tier).toBe('teacher'));

        loadEntitlements.mockResolvedValueOnce(markFallback(entitlements('free')));
        await act(async () => {
            await shell.result.current.refresh();
        });
        expect(shell.result.current.entitlements?.tier).toBe('teacher');
        expect(shell.result.current.entitlements?.status).toBe('active');
    });

    it('keeps a sibling hook on the already-confirmed plan when its own read falls back', async () => {
        loadEntitlements
            .mockResolvedValueOnce({ ...entitlements('teacher'), status: 'active', source: 'subscription' })
            .mockResolvedValueOnce(markFallback(entitlements('free')));

        const shell = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(shell.result.current.entitlements?.tier).toBe('teacher'));

        const account = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(account.result.current.loading).toBe(false));
        expect(account.result.current.entitlements?.tier).toBe('teacher');
        expect(shell.result.current.entitlements?.tier).toBe('teacher');
    });

    it('rechecks expiry on confirmed values when a sibling falls back and keeps the ordering guard for later renewals', async () => {
        const periodEnd = '2027-01-15T12:00:00Z';
        const periodEndMs = Date.parse(periodEnd);
        let nowMs = periodEndMs - 1;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const expiringTeacher: Entitlements = {
            ...entitlements('teacher'),
            status: 'trialing',
            source: 'subscription',
            current_period_end: periodEnd,
            cancel_at_period_end: true,
            trial_end: periodEnd,
        };
        const renewedTeacher: Entitlements = {
            ...entitlements('teacher'),
            status: 'active',
            source: 'subscription',
            current_period_end: '2027-02-15T12:00:00Z',
            cancel_at_period_end: false,
            trial_end: null,
        };

        loadEntitlements
            .mockResolvedValueOnce(expiringTeacher)
            .mockResolvedValueOnce(markFallback(entitlements('free')))
            .mockResolvedValueOnce(markFallback(entitlements('free')));

        const shell = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(shell.result.current.entitlements?.tier).toBe('teacher'));

        // 1ms before expiry: fallback still keeps the confirmed unexpired plan.
        const beforeExpiry = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(beforeExpiry.result.current.loading).toBe(false));
        expect(beforeExpiry.result.current.entitlements?.tier).toBe('teacher');

        // At exact expiry: fallback downgrades both the caller and expired siblings to Free.
        nowMs = periodEndMs;
        const afterExpiry = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(afterExpiry.result.current.loading).toBe(false));
        expect(afterExpiry.result.current.entitlements?.tier).toBe('free');
        expect(shell.result.current.entitlements?.tier).toBe('free');
        expect(beforeExpiry.result.current.entitlements?.tier).toBe('free');

        // A later confirmed renewal still publishes through the ordering guard.
        loadEntitlements.mockResolvedValueOnce(renewedTeacher);
        await act(async () => {
            await afterExpiry.result.current.refresh();
        });
        expect(afterExpiry.result.current.entitlements?.tier).toBe('teacher');
        expect(afterExpiry.result.current.entitlements?.status).toBe('active');
        expect(shell.result.current.entitlements?.tier).toBe('teacher');
    });

    it('downgrades an expired unconfirmed current plan when refresh() falls back offline', async () => {
        const periodEnd = '2027-01-15T12:00:00Z';
        const periodEndMs = Date.parse(periodEnd);
        let nowMs = periodEndMs - 60_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const cachedTeacher: Entitlements = {
            ...entitlements('teacher'),
            status: 'active',
            source: 'subscription',
            current_period_end: periodEnd,
            cancel_at_period_end: true,
        };
        readCachedEntitlements.mockResolvedValue(cachedTeacher);
        loadEntitlements
            .mockResolvedValueOnce(markFallback(cachedTeacher))
            .mockResolvedValueOnce(markFallback(entitlements('free')));

        const hook = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(hook.result.current.loading).toBe(false));
        expect(hook.result.current.entitlements?.tier).toBe('teacher');

        nowMs = periodEndMs + 60_000;
        await act(async () => {
            await hook.result.current.refresh();
        });
        expect(hook.result.current.entitlements?.tier).toBe('free');
    });

    it('holds trial eligibility while a cached plan without trial_eligible awaits the server', async () => {
        writeHotEntitlements('teacher-1', entitlements('free'));
        const server = deferred<Entitlements>();
        loadEntitlements.mockReturnValue(server.promise);
        const { result } = renderHook(() => useEntitlements('teacher-1'));

        expect(result.current.loading).toBe(false);
        expect(trialEligibilityOf(result.current)).toBeNull();
        await act(async () => server.resolve({ ...entitlements('free'), trial_eligible: true }));
        expect(trialEligibilityOf(result.current)).toBe(true);
    });

    it.each([
        ['an empty cache', null],
        ['a cached plan without trial_eligible', entitlements('free')],
        ['a cached refusal', { ...entitlements('free'), trial_eligible: false }],
    ] as const)('keeps eligibility unknown with %s offline', async (_label, cached) => {
        if (cached) writeHotEntitlements('teacher-1', cached);
        const server = deferred<Entitlements>();
        loadEntitlements.mockReturnValue(server.promise);
        const { result } = renderHook(() => useEntitlements('teacher-1'));

        expect(trialEligibilityOf(result.current)).toBeNull();
        await act(async () => server.resolve(markFallback(cached ?? entitlements('free'))));
        expect(trialEligibilityOf(result.current)).toBeNull();
        expect(result.current.eligibilityFailed).toBe(true);
        expect(result.current.eligibilityPending).toBe(false);
    });

    it.each([true, false])(
        'retries both failed reads and keeps confirmed eligibility %s on fallback',
        async (eligible) => {
            fetchLibraryBootstrap.mockRejectedValue(new Error('400'));
            loadEntitlements.mockResolvedValue(markFallback(entitlements('free')));
            const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
            await waitFor(() => expect(result.current.loading).toBe(false));
            expect(trialEligibilityOf(result.current)).toBeNull();
            expect(result.current.eligibilityFailed).toBe(true);

            const retry = deferred<Entitlements>();
            loadEntitlements.mockReturnValueOnce(retry.promise);
            act(() => void result.current.refresh());
            expect(result.current.eligibilityPending).toBe(true);
            expect(result.current.eligibilityFailed).toBe(false);
            expect(trialEligibilityOf(result.current)).toBeNull();
            await act(async () => retry.resolve({ ...entitlements('free'), trial_eligible: eligible }));
            expect(trialEligibilityOf(result.current)).toBe(eligible);
            await act(() => result.current.refresh());
            expect(trialEligibilityOf(result.current)).toBe(eligible);
            expect(result.current.eligibilityFailed).toBe(false);
        },
    );

    it('resets a failed check and a cached offer when accounts change', async () => {
        const cached = { ...entitlements('free'), trial_eligible: true };
        writeHotEntitlements('teacher-1', cached);
        loadEntitlements.mockResolvedValueOnce(markFallback(cached)).mockReturnValue(deferred<Entitlements>().promise);
        const { result, rerender } = renderHook(useEntitlements, { initialProps: 'teacher-1' as string | null });
        await waitFor(() => expect(result.current.eligibilityFailed).toBe(true));
        expect(trialEligibilityOf(result.current)).toBeNull();

        rerender('teacher-2');
        expect(result.current.eligibilityPending).toBe(true);
        expect(result.current.eligibilityFailed).toBe(false);
        expect(trialEligibilityOf(result.current)).toBeNull();
        rerender(null);
        expect(trialEligibilityOf(result.current)).toBeNull();
        rerender('teacher-1');
        expect(result.current.eligibilityPending).toBe(true);
        expect(result.current.eligibilityFailed).toBe(false);
    });

    it('accepts a late bootstrap answer after a failed reread, even when the cache also failed', async () => {
        const original = deferred<{ entitlements: Entitlements }>();
        fetchLibraryBootstrap.mockReturnValueOnce(original.promise).mockRejectedValueOnce(new Error('400'));
        loadEntitlements.mockRejectedValueOnce(new Error('cache unavailable'));
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));

        await act(() => result.current.refresh());
        expect(result.current.eligibilityFailed).toBe(true);
        expect(trialEligibilityOf(result.current)).toBeNull();
        await act(async () => original.resolve({ entitlements: { ...entitlements('free'), trial_eligible: true } }));
        expect(result.current.eligibilityFailed).toBe(false);
        expect(trialEligibilityOf(result.current)).toBe(true);
    });

    it('requires an explicit eligibility answer even when the plan loads', async () => {
        const { result } = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.eligibilityFailed).toBe(true);
        expect(trialEligibilityOf(result.current)).toBeNull();
    });

    it('paints a cached trial_eligible at once', () => {
        writeHotEntitlements('teacher-1', { ...entitlements('free'), trial_eligible: true });
        loadEntitlements.mockReturnValue(deferred<Entitlements>().promise);
        const { result } = renderHook(() => useEntitlements('teacher-1'));

        expect(trialEligibilityOf(result.current)).toBe(true);
    });
});

describe('useEntitlements on tab resume', () => {
    const setVisibility = (state: DocumentVisibilityState) =>
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });

    afterEach(() => {
        setVisibility('visible');
    });

    it('rereads the library bootstrap when the tab comes back, so a cancel made elsewhere lands', async () => {
        const trialing = { ...entitlements('teacher'), status: 'trialing', cancel_at_period_end: false };
        fetchLibraryBootstrap.mockResolvedValue({ entitlements: trialing });
        const { result } = renderHook(() => useEntitlements('teacher-1', { viaLibraryBootstrap: true }));
        await waitFor(() => expect(result.current.entitlements?.cancel_at_period_end).toBe(false));
        expect(fetchLibraryBootstrap).toHaveBeenCalledTimes(1);

        fetchLibraryBootstrap.mockResolvedValue({ entitlements: { ...trialing, cancel_at_period_end: true } });
        setVisibility('visible');
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('focus'));
        });

        await waitFor(() => expect(result.current.entitlements?.cancel_at_period_end).toBe(true));
        expect(fetchLibraryBootstrap).toHaveBeenCalledTimes(2);
    });

    it('rereads the lean RPC on focus for other surfaces', async () => {
        const { result } = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(loadEntitlements).toHaveBeenCalledTimes(1);

        loadEntitlements.mockResolvedValue(entitlements('teacher'));
        act(() => {
            window.dispatchEvent(new Event('focus'));
        });
        await waitFor(() => expect(result.current.entitlements?.tier).toBe('teacher'));
        expect(loadEntitlements).toHaveBeenCalledTimes(2);
    });

    it('does not reread while the tab is hidden', async () => {
        const { result } = renderHook(() => useEntitlements('teacher-1'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        setVisibility('hidden');
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await Promise.resolve();
        expect(loadEntitlements).toHaveBeenCalledTimes(1);
    });
});
