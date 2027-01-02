import { useCallback, useEffect, useState } from 'react';

import {
    downgradeExpired,
    freeEntitlements,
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
    eligibilityFailed: boolean;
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
    eligibilityFailed,
}: Pick<EntitlementsState, 'entitlements' | 'loading' | 'eligibilityPending'> & { eligibilityFailed?: boolean }) => {
    if (!entitlements || loading || eligibilityFailed || (eligibilityPending && entitlements.trial_eligible !== true)) {
        return null;
    }
    return entitlements.trial_eligible === true;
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

type PlanRead = {
    userId: string | null;
    entitlements: Entitlements | null;
    status: 'loading' | 'cached' | 'confirmed' | 'failed';
};

const initialRead = (userId: string | null, viaBootstrap: boolean): PlanRead => {
    const hot = userId ? readHotEntitlements(userId) : null;
    return {
        userId,
        entitlements: hot ? downgradeExpired(hot, Date.now()) : null,
        status: hot && !viaBootstrap ? 'cached' : 'loading',
    };
};

const fetchPlan = async (userId: string, viaBootstrap: boolean) => {
    const boot = viaBootstrap ? await fetchLibraryBootstrap(userId).catch(() => null) : null;
    return boot?.entitlements ?? loadEntitlements(userId).catch(() => null);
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
    const [read, setRead] = useState(() => initialRead(userId, viaBootstrap));
    if (read.userId !== userId) {
        setRead(initialRead(userId, viaBootstrap));
    }

    const request = useCallback(() => {
        if (!userId) return Promise.resolve();
        const requestSeq = ++nextRequestSeq;
        return fetchPlan(userId, viaBootstrap).then((next) => {
            if (next && !isFallbackEntitlements(next)) {
                publishEntitlements(userId, next, requestSeq);
                return;
            }
            const now = Date.now();
            setRead((current) => {
                if (current.userId !== userId || current.status === 'confirmed') return current;
                return {
                    userId,
                    entitlements: resolveFallback(userId, current.entitlements, next ?? freeEntitlements(userId), now),
                    status: 'failed',
                };
            });
            downgradeExpiredSubscribers(userId, now);
        });
    }, [userId, viaBootstrap]);

    const refresh = useCallback(() => {
        setRead((current) => (current.status === 'failed' ? { ...current, status: 'loading' } : current));
        return request();
    }, [request]);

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
        const unsubscribe = subscribeEntitlements(userId, {
            applyConfirmed: (next) => {
                setRead({
                    userId,
                    entitlements: next,
                    status: typeof next.trial_eligible === 'boolean' ? 'confirmed' : 'failed',
                });
            },
            downgradeIfExpired: (now) => {
                setRead((current) => {
                    if (!current.entitlements) return current;
                    const checked = downgradeExpired(current.entitlements, now);
                    return checked === current.entitlements
                        ? current
                        : { ...current, entitlements: checked, status: 'failed' };
                });
            },
        });

        void request();
        void readCachedEntitlements(userId)
            .then((cached) => {
                if (mounted && cached) {
                    setRead((current) =>
                        current.status === 'loading' || current.status === 'cached'
                            ? { ...current, entitlements: cached }
                            : current,
                    );
                }
            })
            .catch(() => undefined);

        return () => {
            mounted = false;
            unsubscribe();
        };
    }, [userId, request]);

    return {
        entitlements: read.entitlements,
        loading: !!userId && read.status === 'loading',
        eligibilityPending: !!userId && (read.status === 'loading' || read.status === 'cached'),
        eligibilityFailed: read.status === 'failed',
        refresh,
    };
};
