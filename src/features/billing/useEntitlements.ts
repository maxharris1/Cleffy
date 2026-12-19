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
    /** This mount's server read for the user has not settled yet. */
    eligibilityPending: boolean;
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
export const trialEligibilityOf = ({
    entitlements,
    loading,
    eligibilityPending,
}: Pick<EntitlementsState, 'entitlements' | 'loading' | 'eligibilityPending'>) => {
    if (loading || (eligibilityPending && entitlements?.trial_eligible === undefined)) {
        return null;
    }
    return entitlements?.trial_eligible === true;
};

type EntitlementsSubscriber = {
    applyConfirmed: (next: Entitlements) => void;
    downgradeIfExpired: (now: number) => void;
};

const subscribers = new Map<string, Set<EntitlementsSubscriber>>();
let nextRequestSeq = 0;
const latestAppliedSeq = new Map<string, number>();
const latestConfirmedValue = new Map<string, Entitlements>();
const resumeRereads = new Set<string>();

const subscribeEntitlements = (userId: string, subscriber: EntitlementsSubscriber): (() => void) => {
    let set = subscribers.get(userId);
    if (!set) {
        set = new Set();
        subscribers.set(userId, set);
    }
    set.add(subscriber);
    return () => {
        set.delete(subscriber);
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
    for (const subscriber of set) {
        subscriber.applyConfirmed(next);
    }
};

const downgradeExpiredSubscribers = (userId: string, now: number): void => {
    const confirmed = latestConfirmedValue.get(userId);
    if (confirmed && downgradeExpired(confirmed, now) !== confirmed) {
        latestConfirmedValue.delete(userId);
    }
    const set = subscribers.get(userId);
    if (!set) {
        return;
    }
    for (const subscriber of set) {
        subscriber.downgradeIfExpired(now);
    }
};

const resolveFallback = (
    userId: string,
    current: Entitlements | null,
    fallback: Entitlements,
    now: number,
): Entitlements => {
    const checkedFallback = downgradeExpired(fallback, now);
    const confirmed = latestConfirmedValue.get(userId);
    if (confirmed) {
        const checkedConfirmed = downgradeExpired(confirmed, now);
        return checkedConfirmed === confirmed ? checkedConfirmed : checkedFallback;
    }
    if (current?.user_id === userId) {
        const checkedCurrent = downgradeExpired(current, now);
        return checkedCurrent === current ? checkedCurrent : checkedFallback;
    }
    return checkedFallback;
};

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
    const [settledFor, setSettledFor] = useState<string | null>(null);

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
                const now = Date.now();
                setEntitlements((current) => resolveFallback(userId, current, next, now));
                downgradeExpiredSubscribers(userId, now);
            }
            return;
        }
        publishEntitlements(userId, next, requestSeq);
    }, [userId, viaBootstrap]);

    // A cancel or purchase made in another tab (or from an emailed link) lands
    // when this one comes back. Hooks mounted together share one reread.
    useEffect(() => {
        if (!userId) {
            return;
        }
        const key = `${userId}:${viaBootstrap}`;
        const reread = () => {
            if (document.visibilityState !== 'visible' || resumeRereads.has(key)) {
                return;
            }
            resumeRereads.add(key);
            void refresh()
                .catch(() => undefined)
                .finally(() => resumeRereads.delete(key));
        };
        window.addEventListener('focus', reread);
        document.addEventListener('visibilitychange', reread);
        return () => {
            window.removeEventListener('focus', reread);
            document.removeEventListener('visibilitychange', reread);
        };
    }, [userId, viaBootstrap, refresh]);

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
        const unsubscribe = subscribeEntitlements(userId, {
            applyConfirmed: (next) => {
                freshArrived = true;
                if (mounted) {
                    setEntitlements(next);
                    setLoading(false);
                    setSettledFor(userId);
                }
            },
            downgradeIfExpired: (now) => {
                if (mounted) {
                    setEntitlements((current) => (current ? downgradeExpired(current, now) : current));
                }
            },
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
                    const now = Date.now();
                    if (mounted && !freshArrived) {
                        setEntitlements((current) => resolveFallback(userId, current, value, now));
                    }
                    if (mounted) {
                        downgradeExpiredSubscribers(userId, now);
                    }
                } else {
                    freshArrived = true;
                    publishEntitlements(userId, value, requestSeq);
                }
            }
            if (mounted) {
                setLoading(false);
                setSettledFor(userId);
            }
        })();

        return () => {
            mounted = false;
            unsubscribe();
        };
    }, [userId, viaBootstrap]);

    // Derived rather than stored, so signing out needs no effect-driven reset.
    if (!userId) {
        return { entitlements: null, loading: false, eligibilityPending: false, refresh };
    }
    return { entitlements, loading, eligibilityPending: settledFor !== userId, refresh };
};
