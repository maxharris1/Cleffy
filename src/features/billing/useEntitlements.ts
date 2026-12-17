import { useCallback, useEffect, useState } from 'react';

import {
    downgradeExpired,
    isFallbackEntitlements,
    loadEntitlements,
    readCachedEntitlements,
} from '@/features/billing/entitlementsService';
import { fetchLibraryBootstrap } from '@/features/library/libraryBootstrap';
import { readHotEntitlements } from '@/features/library/libraryHotCache';
import type { Entitlements } from '@/types/database';

export interface EntitlementsState {
    entitlements: Entitlements | null;
    loading: boolean;
    refresh: () => Promise<void>;
}

export interface UseEntitlementsOptions {
    /**
     * When true (library shell), load via library_bootstrap so the page and
     * plan badge share one HTTP round-trip. Account and other surfaces keep
     * the lean get_entitlements RPC.
     */
    viaLibraryBootstrap?: boolean;
}

/** get_entitlements().trial_eligible, or null until the server has answered. */
export const trialEligibilityOf = ({ entitlements, loading }: Pick<EntitlementsState, 'entitlements' | 'loading'>) =>
    loading ? null : entitlements?.trial_eligible === true;

type EntitlementsListener = (next: Entitlements) => void;

const subscribers = new Map<string, Set<EntitlementsListener>>();
let nextRequestSeq = 0;
const latestAppliedSeq = new Map<string, number>();
const latestConfirmedValue = new Map<string, Entitlements>();

const subscribeEntitlements = (userId: string, listener: EntitlementsListener): (() => void) => {
    let set = subscribers.get(userId);
    if (!set) {
        set = new Set();
        subscribers.set(userId, set);
    }
    set.add(listener);
    return () => {
        set.delete(listener);
        if (set.size === 0) {
            subscribers.delete(userId);
            latestConfirmedValue.delete(userId);
        }
    };
};

const publishEntitlements = (userId: string, next: Entitlements, requestSeq: number): void => {
    const applied = latestAppliedSeq.get(userId) ?? 0;
    if (requestSeq < applied) {
        return;
    }
    latestAppliedSeq.set(userId, requestSeq);
    const set = subscribers.get(userId);
    if (!set) {
        return;
    }
    latestConfirmedValue.set(userId, next);
    for (const listener of set) {
        listener(next);
    }
};

const resolveFallback = (userId: string, current: Entitlements | null, fallback: Entitlements): Entitlements =>
    latestConfirmedValue.get(userId) ?? (current?.user_id === userId ? current : null) ?? fallback;

/**
 * Loads entitlements alongside the session.
 *
 * Deliberately a plain hook with no context, matching useSession — this app has
 * no auth provider, and a second one just for billing would be a new pattern
 * for very little gain. The Dexie cache means repeat mounts are cheap and the
 * first paint is instant even offline.
 */
export const useEntitlements = (userId: string | null, options: UseEntitlementsOptions = {}): EntitlementsState => {
    const viaBootstrap = options.viaLibraryBootstrap === true;
    const [entitlements, setEntitlements] = useState<Entitlements | null>(() => {
        if (!userId) {
            return null;
        }
        const hot = readHotEntitlements(userId);
        return hot ? downgradeExpired(hot, Date.now()) : null;
    });
    const [loading, setLoading] = useState(userId !== null && (viaBootstrap || entitlements === null));

    const refresh = useCallback(async () => {
        if (!userId) {
            return;
        }
        const requestSeq = ++nextRequestSeq;
        if (viaBootstrap) {
            try {
                const next = (await fetchLibraryBootstrap(userId)).entitlements;
                publishEntitlements(userId, next, requestSeq);
                return;
            } catch {
                // Fall through to the lean RPC.
            }
        }
        const next = await loadEntitlements(userId);
        if (isFallbackEntitlements(next)) {
            if (subscribers.has(userId)) {
                setEntitlements((current) => resolveFallback(userId, current, next));
            }
            return;
        }
        publishEntitlements(userId, next, requestSeq);
    }, [userId, viaBootstrap]);

    useEffect(() => {
        if (!userId) {
            return;
        }

        let mounted = true;
        // Server first, cache alongside — two independent legs. The request
        // must not wait behind an IndexedDB open it does not need, and its
        // answer must not wait behind the cache read either. A fresh answer
        // that lands before the cached row is read makes the cached paint moot.
        let freshArrived = false;
        const unsubscribe = subscribeEntitlements(userId, (next) => {
            freshArrived = true;
            if (mounted) {
                setEntitlements(next);
                setLoading(false);
            }
        });
        const requestSeq = ++nextRequestSeq;
        const fresh: Promise<Entitlements> = viaBootstrap
            ? fetchLibraryBootstrap(userId).then((boot) => boot.entitlements)
            : loadEntitlements(userId);

        void (async () => {
            try {
                const cached = await readCachedEntitlements(userId);
                if (mounted && cached && !freshArrived) {
                    setEntitlements(cached);
                }
            } catch {
                // Cache miss is not worth surfacing — the server read follows.
            }
        })();

        void (async () => {
            let value: Entitlements | null = null;
            try {
                value = await fresh;
            } catch {
                if (viaBootstrap) {
                    try {
                        // loadEntitlements already falls back to cache, then to free.
                        value = await loadEntitlements(userId);
                    } catch {
                        value = null;
                    }
                }
            }
            if (value) {
                if (isFallbackEntitlements(value)) {
                    if (mounted && !freshArrived) {
                        setEntitlements((current) => resolveFallback(userId, current, value));
                    }
                } else {
                    freshArrived = true;
                    publishEntitlements(userId, value, requestSeq);
                }
            }
            if (mounted) {
                setLoading(false);
            }
        })();

        return () => {
            mounted = false;
            unsubscribe();
        };
    }, [userId, viaBootstrap]);

    // Derived rather than stored, so signing out needs no effect-driven reset.
    if (!userId) {
        return { entitlements: null, loading: false, refresh };
    }
    return { entitlements, loading, refresh };
};
