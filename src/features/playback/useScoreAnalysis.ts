import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
    fetchScoreAnalysisFull,
    fetchScoreAnalysisStatus,
    isProcessingStale,
    loadCachedScoreAnalysis,
    requestScoreAnalysis,
} from '@/features/playback/scoreAnalysisService';
import type { CachedScoreAnalysis } from '@/sync/db';
import type { ScoreAnalysisBroadcast } from '@/sync/wire';
import type { ScoreAnalysisStatus } from '@/types/database';
import type { ScoreData } from '@/types/scoreData';

export type ScoreAnalysisState =
    | { kind: 'unavailable' } // local doc, offline without cache, …
    | { kind: 'none' } // no analysis requested yet
    | { kind: 'pending' }
    | { kind: 'processing'; progress: number | null }
    | {
          kind: 'ready';
          score: ScoreData;
          bpmDefault: number | null;
          bpmOverride: number | null;
          /** Which engine produced this, so a stale analysis can offer a re-run. */
          engineVersion: string | null;
      }
    | { kind: 'failed'; code: string };

interface Submission {
    clickedAt: string;
    superseded: boolean;
}

interface Visit {
    docId: string;
    submission: Submission | null;
    processing: { at: number; progress: number | null } | null;
    /** Latest row `updated_at` seen, in epoch µs. 0 means no row, null means nothing heard yet. */
    latestRowAt: number | null;
    shownCopy: CachedScoreAnalysis | null;
}

/** Postgres stamps rows to the microsecond, which `Date.parse` cuts to the millisecond. */
const toMicros = (timestamp: string): number => {
    const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? '';
    return Math.floor(Date.parse(timestamp) / 1000) * 1e6 + Number(fraction.slice(0, 6).padEnd(6, '0'));
};

const isLive = (status: ScoreAnalysisStatus, updatedAt: string): boolean =>
    (status === 'pending' || status === 'processing') && !isProcessingStale(updatedAt);

/**
 * Record a row's version and say whether it outranks a Generate reply still to come.
 * A later version does. So does the latest version while its job is live, even if it
 * was seen before, because a refusal would hide that job and stop the poll. A finished
 * job in the first row of a visit may predate the click, so it only sets the baseline.
 */
const outranksGenerate = (visit: Visit, status: ScoreAnalysisStatus, updatedAt: string): boolean => {
    const at = toMicros(updatedAt);
    const isFirstRow = visit.latestRowAt === null;
    const latest = visit.latestRowAt ?? 0;
    visit.latestRowAt = Math.max(latest, at);
    return isLive(status, updatedAt) ? at >= latest : at > latest && !isFirstRow;
};

/** Compares what an analysis plays, not when it was fetched or the user's own tempo. */
const isSameAnalysis = (a: CachedScoreAnalysis, b: CachedScoreAnalysis): boolean => {
    const content = (row: CachedScoreAnalysis) => JSON.stringify([row.engineVersion, row.bpmDefault, row.score]);
    return content(a) === content(b);
};

/** For a score with no row version to go by: it differs from the known copy or, with none, was fetched after the click. */
const isNewScore = (known: CachedScoreAnalysis | null, score: CachedScoreAnalysis, submission: Submission): boolean =>
    known ? !isSameAnalysis(known, score) : score.fetchedAt >= submission.clickedAt;

/** What to show for a row that has no score to play. */
const stateWithoutScore = (row: {
    status: ScoreAnalysisStatus;
    error: string | null;
    progress?: number | null;
    updatedAt: string;
}): ScoreAnalysisState => {
    if (row.status === 'failed' || row.status === 'ready') {
        return { kind: 'failed', code: row.error ?? 'internal' };
    }
    if (isProcessingStale(row.updatedAt)) {
        return { kind: 'failed', code: 'stale' };
    }
    return row.status === 'processing' ? { kind: 'processing', progress: row.progress ?? null } : { kind: 'pending' };
};

/** Fallback poll while pending/processing — Realtime is primary. */
const POLL_MS = 30_000;

/**
 * Lifecycle of a document's play-along analysis: read the existing status on
 * open (never starts one — only `generate()` does, from the user's click) →
 * poll while the OMR service works (30s fallback; Realtime drives sub-second
 * updates) → deliver validated ScoreData, with the Dexie cache covering
 * offline opens.
 */
export const useScoreAnalysis = (docId: string, enabled: boolean) => {
    const [state, setState] = useState<ScoreAnalysisState>({ kind: enabled ? 'none' : 'unavailable' });
    const visitRef = useRef<Visit | null>(null);

    const [resetKey, setResetKey] = useState(`${docId}:${enabled}`);
    const key = `${docId}:${enabled}`;
    if (resetKey !== key) {
        setResetKey(key);
        setState({ kind: enabled ? 'none' : 'unavailable' });
    }

    const setVisitState = useCallback((visit: Visit, next: ScoreAnalysisState, at = 0) => {
        if (visit.processing && at > 0 && at < visit.processing.at) {
            return;
        }
        if (next.kind !== 'processing') {
            visit.processing = null;
            setState(next);
            return;
        }
        const progress = next.progress ?? (visit.processing?.at === at ? visit.processing.progress : null);
        visit.processing = { at, progress };
        setState({ kind: 'processing', progress });
    }, []);

    const applyStatus = useCallback(
        async (docIdNow: string): Promise<void> => {
            const visit = visitRef.current;
            if (visit?.docId !== docIdNow) {
                return;
            }
            // Only a read that started after the click can supersede, so each read takes its own snapshot.
            const submissionAtRead = visit.submission;
            const latestRowAtRead = visit.latestRowAt;
            let rowAt = 0;
            /** Version of the row this read found, in epoch µs. */
            let foundRowAt = 0;
            const recordVersion = (
                rowStatus: ScoreAnalysisStatus,
                updatedAt: string,
                submission: Submission | null,
            ) => {
                rowAt = toMicros(updatedAt);
                foundRowAt = Math.max(foundRowAt, rowAt);
                if (outranksGenerate(visit, rowStatus, updatedAt) && submission) {
                    submission.superseded = true;
                }
            };
            const canShow = () => {
                // A newer row that arrived while this read was out is already on screen or being read.
                const isOvertaken = visit.latestRowAt !== latestRowAtRead && (visit.latestRowAt ?? 0) > foundRowAt;
                return visitRef.current === visit && !isOvertaken;
            };
            const set = (next: ScoreAnalysisState) => {
                if (canShow()) {
                    setVisitState(visit, next, rowAt);
                }
            };
            const show = (copy: CachedScoreAnalysis, score: ScoreData) => {
                if (!canShow()) {
                    return;
                }
                visit.shownCopy = copy;
                const { bpmDefault, bpmOverride = null, engineVersion } = copy;
                setVisitState(visit, { kind: 'ready', score, bpmDefault, bpmOverride, engineVersion }, rowAt);
            };
            let status;
            try {
                status = await fetchScoreAnalysisStatus(docIdNow);
            } catch {
                if (visitRef.current !== visit) {
                    return;
                }
                const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
                if (cached?.status === 'ready' && cached.score) {
                    const { submission, latestRowAt } = visit;
                    const cachedRowAt = cached.serverUpdatedAt ? toMicros(cached.serverUpdatedAt) : null;
                    if (cachedRowAt) {
                        visit.latestRowAt = Math.max(latestRowAt ?? 0, cachedRowAt);
                        foundRowAt = cachedRowAt;
                    }
                    // A copy that will not be shown must not hide the reply either.
                    if (submission && canShow()) {
                        const isNewer =
                            cachedRowAt && latestRowAt
                                ? cachedRowAt > latestRowAt
                                : isNewScore(visit.shownCopy, cached, submission);
                        submission.superseded ||= isNewer;
                    }
                    show(cached, cached.score);
                } else {
                    set({ kind: 'unavailable' });
                }
                return;
            }
            if (visitRef.current !== visit) {
                return;
            }

            if (!status) {
                visit.latestRowAt ??= 0;
                set({ kind: 'none' });
                return;
            }
            const isFirstRow = visit.latestRowAt === null;
            recordVersion(status.status, status.updatedAt, submissionAtRead);
            if (status.status !== 'ready') {
                set(stateWithoutScore(status));
                return;
            }

            // The first row's version is only a baseline, so its score is judged by content instead.
            const supersedeIfNew = (known: CachedScoreAnalysis | null, delivered: CachedScoreAnalysis) => {
                if (isFirstRow && submissionAtRead && isNewScore(known, delivered, submissionAtRead)) {
                    submissionAtRead.superseded = true;
                }
            };
            const submissionAtCacheRead = visit.submission;
            const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
            // An old row can be fetched before an update and cached after it, so its version has to match too.
            const isCacheCurrent =
                cached !== null &&
                cached.fetchedAt >= status.updatedAt &&
                (!cached.serverUpdatedAt || toMicros(cached.serverUpdatedAt) >= toMicros(status.updatedAt));
            if (isCacheCurrent && cached.status === 'ready' && cached.score) {
                if (cached.serverUpdatedAt) {
                    recordVersion(cached.status, cached.serverUpdatedAt, submissionAtCacheRead);
                }
                supersedeIfNew(visit.shownCopy, cached);
                show(cached, cached.score);
                return;
            }
            if (visitRef.current !== visit) {
                return;
            }
            const submissionAtFullRead = visit.submission;
            const full = await fetchScoreAnalysisFull(docIdNow).catch(() => null);
            // The score row can be later than the status read before it, so its own version counts too.
            const fullUpdatedAt = full?.serverUpdatedAt ?? status.updatedAt;
            if (full) {
                recordVersion(full.status, fullUpdatedAt, submissionAtFullRead);
            }
            if (full?.status === 'ready' && full.score) {
                supersedeIfNew(visit.shownCopy ?? cached, full);
                show(full, full.score);
            } else {
                set(
                    full
                        ? stateWithoutScore({ ...full, updatedAt: fullUpdatedAt })
                        : { kind: 'failed', code: 'internal' },
                );
            }
        },
        [setVisitState],
    );

    // A layout effect, so the old visit ends with the commit. Passive cleanup can
    // run later, and a reply landing in that gap would still pass as current.
    useLayoutEffect(() => {
        if (!enabled) {
            return;
        }
        visitRef.current = { docId, submission: null, latestRowAt: null, processing: null, shownCopy: null };
        void applyStatus(docId);
        return () => {
            visitRef.current = null;
        };
    }, [docId, enabled, applyStatus]);

    const inFlight = state.kind === 'pending' || state.kind === 'processing';
    useEffect(() => {
        if (!inFlight || !enabled) {
            return;
        }
        const timer = setInterval(() => {
            if (document.visibilityState === 'visible') {
                void applyStatus(docId);
            }
        }, POLL_MS);
        return () => clearInterval(timer);
    }, [inFlight, enabled, docId, applyStatus]);

    const generate = useCallback(async () => {
        const visit = visitRef.current;
        // A disabled analysis (local doc, or play-along switched off for the
        // release) never asks for an OMR run, whoever calls this.
        if (!enabled || visit?.docId !== docId || visit.submission) {
            return;
        }
        const submission: Submission = { clickedAt: new Date().toISOString(), superseded: false };
        visit.submission = submission;
        setVisitState(visit, { kind: 'pending' });
        let result;
        try {
            result = await requestScoreAnalysis(docId);
        } finally {
            visit.submission = null;
        }
        if (visitRef.current !== visit || submission.superseded) {
            return;
        }
        if (!result.ok && result.code === 'already_running') {
            return;
        }
        // backlog_full — show copy, Generate/Retry remains available via failed UI.
        if (!result.ok && result.code === 'backlog_full') {
            setVisitState(visit, { kind: 'failed', code: 'backlog_full' });
            return;
        }
        if (!result.ok) {
            setVisitState(visit, { kind: 'failed', code: result.code ?? 'internal' });
        }
    }, [docId, enabled, setVisitState]);

    const refresh = useCallback(() => {
        if (enabled) {
            void applyStatus(docId);
        }
    }, [applyStatus, docId, enabled]);

    /** Apply trimmed realtime payload; only fetch full ScoreData on ready. */
    const applyBroadcast = useCallback(
        (msg: ScoreAnalysisBroadcast) => {
            const visit = visitRef.current;
            if (!enabled || msg.document_id !== docId || visit?.docId !== docId) {
                return;
            }
            const at = toMicros(msg.updated_at);
            if (at < (visit.latestRowAt ?? 0)) {
                return;
            }
            if (outranksGenerate(visit, msg.status, msg.updated_at) && visit.submission) {
                visit.submission.superseded = true;
            }
            switch (msg.status) {
                case 'pending':
                    setVisitState(visit, { kind: 'pending' }, at);
                    return;
                case 'processing':
                    setVisitState(visit, { kind: 'processing', progress: msg.progress ?? null }, at);
                    return;
                case 'failed':
                    setVisitState(visit, { kind: 'failed', code: msg.error ?? 'internal' }, at);
                    return;
                case 'ready':
                    void applyStatus(docId);
                    return;
                default: {
                    const _exhaustive: never = msg.status;
                    return _exhaustive;
                }
            }
        },
        [docId, enabled, applyStatus, setVisitState],
    );

    return { state, generate, refresh, applyBroadcast };
};
