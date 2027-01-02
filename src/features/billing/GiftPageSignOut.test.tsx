import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BackgroundSync } from '@/app/BackgroundSync';
import { __resetKnownSessionForTests } from '@/features/auth/session';
import { GiftPage } from '@/features/billing/GiftPage';
import type { GiftAcceptResult, GiftPreview } from '@/features/billing/giftApi';
import { AnnotationStore } from '@/sync/annotationStore';
import { getDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import { pendingCloudOpCount } from '@/sync/signOutSync';
import type { Annotation } from '@/types/models';

const previewGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftPreview>>());
const acceptGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftAcceptResult>>());

const authState = vi.hoisted(() => ({
    session: null as Session | null,
    listeners: new Set<(event: AuthChangeEvent, session: Session | null) => void>(),
    online: false,
    uploadedIds: [] as string[],
}));

const signOutAuth = vi.hoisted(() =>
    vi.fn(async () => {
        authState.session = null;
        for (const listener of authState.listeners) {
            listener('SIGNED_OUT', null);
        }
        return { error: null };
    }),
);

vi.mock('@/features/billing/giftApi', () => ({
    previewGift: (token: string) => previewGift(token),
    acceptGift: (token: string) => acceptGift(token),
}));

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    getSupabase: () => ({
        auth: {
            getSession: async () => ({ data: { session: authState.session } }),
            onAuthStateChange: (cb: (event: AuthChangeEvent, session: Session | null) => void) => {
                authState.listeners.add(cb);
                return {
                    data: {
                        subscription: {
                            unsubscribe: () => {
                                authState.listeners.delete(cb);
                            },
                        },
                    },
                };
            },
            signOut: () => signOutAuth(),
        },
        from: (table: string) => {
            if (table === 'annotation_snapshots') {
                return {
                    upsert: async () =>
                        authState.online
                            ? { error: null, status: 201 }
                            : { error: { message: 'Failed to fetch' }, status: 0 },
                };
            }
            if (table !== 'annotations') {
                throw new Error(`Unexpected table ${table}`);
            }
            return {
                upsert: async (row: { id: string }) => {
                    if (!authState.online) {
                        return { error: { message: 'Failed to fetch' }, status: 0 };
                    }
                    authState.uploadedIds.push(row.id);
                    return { error: null, status: 201 };
                },
            };
        },
    }),
}));

const CLOUD_DOC = 'c0ffee00-0000-4000-8000-0000000000bb';
const USER_ID = 'user-1';
const TOKEN = 'not-a-real-token';

const makeSession = (email: string): Session =>
    ({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_in: 3600,
        token_type: 'bearer',
        user: {
            id: USER_ID,
            email,
            is_anonymous: false,
        },
    }) as Session;

const makeStroke = (id: string): Annotation => ({
    id,
    docId: CLOUD_DOC,
    page: 0,
    kind: 'stroke',
    color: '#111111',
    payload: { pts: [0.1, 0.1, 0.5], w: 0.005 },
    createdBy: USER_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
});

const queueStroke = async (id: string) => {
    const store = new AnnotationStore(getDb(), CLOUD_DOC);
    store.setAuthor(USER_ID);
    await store.create(makeStroke(id));
};

const renderApp = () =>
    render(
        <MemoryRouter initialEntries={[`/gift#${TOKEN}`]}>
            <BackgroundSync />
            <Routes>
                <Route path="/gift" element={<GiftPage />} />
                <Route path="/login" element={<p>login page</p>} />
                <Route path="/library" element={<p>library page</p>} />
            </Routes>
        </MemoryRouter>,
    );

beforeEach(async () => {
    authState.session = makeSession('teacher@cleffy.test');
    authState.listeners.clear();
    authState.online = false;
    authState.uploadedIds = [];
    signOutAuth.mockClear();
    previewGift.mockReset();
    acceptGift.mockReset();
    __resetKnownSessionForTests();
    resetInkRecoveryForTests();
    const db = getDb();
    await Promise.all([
        db.annotations.clear(),
        db.ops.clear(),
        db.syncState.clear(),
        db.annotationSnapshots.clear(),
        db.fingeringRegions.clear(),
        db.entitlements.clear(),
    ]);
});

afterEach(() => {
    cleanup();
    authState.listeners.clear();
    __resetKnownSessionForTests();
    resetInkRecoveryForTests();
});

describe('GiftPage guarded sign-out', () => {
    it('warns before discarding unsynced edits from the wrong-account screen and preserves them on Stay signed in', async () => {
        const user = userEvent.setup();
        const db = getDb();
        await queueStroke('stroke-wrong');
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'other@cleffy.test',
        });

        renderApp();

        await user.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        const dialog = await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
        expect(dialog).toHaveTextContent('You have 1 unsynced change');
        expect(signOutAuth).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Stay signed in' }));

        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
        expect(screen.getByText('This invite is for o•••@cleffy.test.')).toBeVisible();
        expect(signOutAuth).not.toHaveBeenCalled();
        expect([await pendingCloudOpCount(db), await db.annotations.count()]).toEqual([1, 1]);

        await user.click(screen.getByRole('button', { name: 'Sign out and switch account' }));
        await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
        await user.click(screen.getByRole('button', { name: 'Sign out anyway' }));

        await waitFor(() => expect(signOutAuth).toHaveBeenCalledTimes(1));
        expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
        expect([await pendingCloudOpCount(db), await db.annotations.count()]).toEqual([0, 0]);
    });

    it('warns before discarding unsynced edits after not_eligible and preserves them on Stay signed in', async () => {
        const user = userEvent.setup();
        const db = getDb();
        await queueStroke('stroke-ineligible');
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        acceptGift.mockResolvedValue({ kind: 'not_eligible' });

        renderApp();

        await user.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));
        await user.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        const dialog = await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
        expect(dialog).toHaveTextContent('You have 1 unsynced change');
        expect(signOutAuth).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Stay signed in' }));

        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
        expect(screen.queryByText(/This invite is for/)).toBeNull();
        expect(signOutAuth).not.toHaveBeenCalled();
        expect([await pendingCloudOpCount(db), await db.annotations.count()]).toEqual([1, 1]);
    });

    it('uploads queued edits before signing out when online without showing a warning dialog', async () => {
        const user = userEvent.setup();
        const db = getDb();
        authState.online = true;
        await queueStroke('stroke-online');
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'other@cleffy.test',
        });

        renderApp();

        await user.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        await waitFor(() => expect(signOutAuth).toHaveBeenCalledTimes(1));
        expect(authState.uploadedIds).toEqual(['stroke-online']);
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
        expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
        expect([await pendingCloudOpCount(db), await db.annotations.count()]).toEqual([0, 0]);
    });
});
