// @vitest-environment jsdom
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    __resetKnownSessionForTests,
    clearAccountCachesFromDevice,
    readStoredSessionSync,
    SESSION_EXPIRY_SKEW_S,
    useSession,
} from '@/features/auth/session';
import {
    clearAllHotCaches,
    readHotEntitlements,
    readHotLibraryList,
    writeHotEntitlements,
    writeHotLibraryList,
} from '@/features/library/libraryHotCache';
import type { Entitlements } from '@/types/database';

type AuthListener = (event: AuthChangeEvent, session: Session | null) => void;

const getSessionMock = vi.hoisted(() => vi.fn());
const authListeners = vi.hoisted(() => [] as AuthListener[]);

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: getSessionMock,
            onAuthStateChange: (cb: AuthListener) => {
                authListeners.push(cb);
                return {
                    data: {
                        subscription: {
                            unsubscribe: () => {
                                const idx = authListeners.indexOf(cb);
                                if (idx >= 0) {
                                    authListeners.splice(idx, 1);
                                }
                            },
                        },
                    },
                };
            },
        },
    }),
}));

const AUTH_KEY = 'sb-testproj-auth-token';
const USER_ID = 'user-fast-paint-1';

const ENTITLEMENTS: Entitlements = {
    user_id: USER_ID,
    tier: 'teacher',
    status: 'active',
    source: 'subscription',
    current_period_end: '2027-01-01T00:00:00Z',
    cancel_at_period_end: false,
    limits: {
        cloud_scores: -1,
        omr_runs: 100,
        vision_reads: 100,
        smart_imports: 100,
        pdf_exports: 100,
        students: 50,
    },
};

const makeStoredSession = (expiresAtSeconds: number | undefined, userId = USER_ID): Session =>
    ({
        access_token: 'access-tok',
        refresh_token: 'refresh-tok',
        token_type: 'bearer',
        expires_in: 3600,
        ...(expiresAtSeconds !== undefined ? { expires_at: expiresAtSeconds } : {}),
        user: {
            id: userId,
            aud: 'authenticated',
            app_metadata: {},
            user_metadata: {},
            created_at: '2026-01-01T00:00:00Z',
        },
    }) as unknown as Session;

const seedHotCaches = (userId = USER_ID) => {
    writeHotEntitlements(userId, { ...ENTITLEMENTS, user_id: userId });
    writeHotLibraryList(userId, {
        documents: [
            {
                id: 'doc-1',
                owner_id: userId,
                title: 'Sonata',
                storage_path: 'p/doc-1.pdf',
                page_count: 4,
                content_rev: 0,
                thumb_rev: null,
                archived_at: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
            },
        ],
        hasMore: false,
        favoriteIds: new Set(),
        tags: [],
        documentTags: new Map(),
    });
};

describe('readStoredSessionSync expiry and hot entitlements clearing', () => {
    beforeEach(() => {
        localStorage.clear();
        authListeners.length = 0;
        getSessionMock.mockReset();
        __resetKnownSessionForTests();
    });

    afterEach(() => {
        localStorage.clear();
        clearAllHotCaches();
        __resetKnownSessionForTests();
    });

    it('returns a stored session only when expires_at is beyond the skew window', () => {
        const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
        const nowS = Math.floor(nowMs / 1000);

        localStorage.setItem(AUTH_KEY, JSON.stringify(makeStoredSession(nowS + SESSION_EXPIRY_SKEW_S + 120)));
        const valid = readStoredSessionSync(nowMs);
        expect(valid?.user.id).toBe(USER_ID);
    });

    it('returns an expired or within-skew registered session and keeps its hot caches', () => {
        const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
        const nowS = Math.floor(nowMs / 1000);

        // Already expired, and within the skew window (expires in 15s < 30s skew)
        for (const expiresAt of [nowS - 10, nowS + 15]) {
            seedHotCaches();
            localStorage.setItem(AUTH_KEY, JSON.stringify(makeStoredSession(expiresAt)));
            expect(readStoredSessionSync(nowMs)?.user.id).toBe(USER_ID);
            expect(readHotEntitlements(USER_ID)?.tier).toBe('teacher');
            expect(readHotLibraryList(USER_ID)?.documents).toHaveLength(1);
        }
    });

    it('treats an expired guest, or a session with no expiry, as signed out and clears hot caches', () => {
        const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
        const nowS = Math.floor(nowMs / 1000);

        const guest = makeStoredSession(nowS - 10);
        guest.user.is_anonymous = true;
        seedHotCaches();
        localStorage.setItem(AUTH_KEY, JSON.stringify(guest));
        expect(readStoredSessionSync(nowMs)).toBeNull();
        expect(readHotEntitlements(USER_ID)).toBeNull();
        expect(readHotLibraryList(USER_ID)).toBeNull();

        // Missing expires_at
        seedHotCaches();
        localStorage.setItem(AUTH_KEY, JSON.stringify(makeStoredSession(undefined)));
        expect(readStoredSessionSync(nowMs)).toBeNull();
        expect(readHotEntitlements(USER_ID)).toBeNull();
    });

    it('clears hot entitlements cache when getSession() fails (token refresh failure)', async () => {
        const futureS = Math.floor(Date.now() / 1000) + 600;
        localStorage.setItem(AUTH_KEY, JSON.stringify(makeStoredSession(futureS)));
        seedHotCaches();

        getSessionMock.mockResolvedValue({
            data: { session: null },
            error: { message: 'Invalid Refresh Token' },
        });

        const observed: Array<{ userId: string | null; loading: boolean }> = [];
        const Probe = () => {
            const state = useSession();
            observed.push({ userId: state.session?.user.id ?? null, loading: state.loading });
            return null;
        };

        render(<Probe />);
        // Initial paint used the valid non-expired stored session
        expect(observed[0]).toEqual({ userId: USER_ID, loading: false });

        await waitFor(() => {
            expect(observed.at(-1)).toEqual({ userId: null, loading: false });
        });
        expect(readHotEntitlements(USER_ID)).toBeNull();
        expect(readHotLibraryList(USER_ID)).toBeNull();
    });

    it('clears hot entitlements cache when getSession() rejects', async () => {
        const futureS = Math.floor(Date.now() / 1000) + 600;
        localStorage.setItem(AUTH_KEY, JSON.stringify(makeStoredSession(futureS)));
        seedHotCaches();

        getSessionMock.mockRejectedValue(new Error('network refresh failure'));

        const observed: Array<string | null> = [];
        const Probe = () => {
            const state = useSession();
            observed.push(state.session?.user.id ?? null);
            return null;
        };

        render(<Probe />);
        await waitFor(() => {
            expect(observed.at(-1)).toBeNull();
        });
        expect(readHotEntitlements(USER_ID)).toBeNull();
    });

    it('clears hot entitlements cache on auth state SIGNED_OUT event', async () => {
        const futureS = Math.floor(Date.now() / 1000) + 600;
        const session = makeStoredSession(futureS);
        localStorage.setItem(AUTH_KEY, JSON.stringify(session));
        seedHotCaches();
        getSessionMock.mockResolvedValue({ data: { session }, error: null });

        const observed: Array<{ userId: string | null; event: AuthChangeEvent | null }> = [];
        const Probe = () => {
            const state = useSession();
            observed.push({ userId: state.session?.user.id ?? null, event: state.lastEvent });
            return null;
        };

        render(<Probe />);
        await waitFor(() => {
            expect(authListeners.length).toBe(1);
        });
        expect(readHotEntitlements(USER_ID)?.tier).toBe('teacher');

        act(() => {
            authListeners[0]!('SIGNED_OUT', null);
        });

        expect(observed.at(-1)).toEqual({ userId: null, event: 'SIGNED_OUT' });
        expect(readHotEntitlements(USER_ID)).toBeNull();
        expect(readHotLibraryList(USER_ID)).toBeNull();
    });

    it('clearAccountCachesFromDevice clears all hot entitlements caches even when userId is omitted', async () => {
        seedHotCaches(USER_ID);
        seedHotCaches('other-user');
        expect(readHotEntitlements(USER_ID)?.tier).toBe('teacher');
        expect(readHotEntitlements('other-user')?.tier).toBe('teacher');

        await clearAccountCachesFromDevice();

        expect(readHotEntitlements(USER_ID)).toBeNull();
        expect(readHotEntitlements('other-user')).toBeNull();
        expect(readHotLibraryList(USER_ID)).toBeNull();
    });
});
