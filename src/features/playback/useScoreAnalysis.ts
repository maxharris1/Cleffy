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

/** One Generate request whose reply is still to come. */
interface Submission {
    clickedAt: string;
    superseded: boolean;
}

/** One enabled visit to a document. Replies belong to the visit that asked for them. */
interface Visit {
    docId: string;
    submission: Submission | null;
    /** Latest row `updated_at` seen, in epoch µs. 0 means no row, null means nothing heard yet. */
    latestRowAt: number | null;
    /** The last score this visit put on screen. */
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
 * was seen before, because a refusal would hide that job and stop the poll.
 */
const outranksGenerate = (visit: Visit, status: ScoreAnalysisStatus, updatedAt: string): boolean => {
    const at = toMicros(updatedAt);
    const latest = visit.latestRowAt ?? 0;
    visit.latestRowAt = Math.max(latest, at);
    return at > latest || (at === latest && isLive(status, updatedAt));
};

/** Compares what an analysis plays, not when it was fetched or the user's own tempo. */
const isSameAnalysis = (a: CachedScoreAnalysis, b: CachedScoreAnalysis): boolean => {
    const content = (row: CachedScoreAnalysis) => JSON.stringify([row.engineVersion, row.bpmDefault, row.score]);
    return content(a) === content(b);
};

/** For a score with no row version to go by: it differs from the known copy or, with none, was fetched after the click. */
const isNewScore = (known: CachedScoreAnalysis | null, score: CachedScoreAnalysis, submission: Submission): boolean =>
    known ? !isSameAnalysis(known, score) : score.fetchedAt >= submission.clickedAt;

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

    const applyStatus = useCallback(
        async (docIdNow: string): Promise<void> => {
            const visit = visitRef.current;
            if (visit?.docId !== docIdNow) {
                return;
            }
            const submissionAtRead = visit.submission;
            const set = (next: ScoreAnalysisState) => {
                if (visitRef.current === visit) {
                    setState(next);
                }
            };
            const show = (copy: CachedScoreAnalysis, score: ScoreData) => {
                visit.shownCopy = copy;
                set({
                    kind: 'ready',
                    score,
                    bpmDefault: copy.bpmDefault,
                    bpmOverride: copy.bpmOverride ?? null,
                    engineVersion: copy.engineVersion,
                });
            };
            let status;
            try {
                status = await fetchScoreAnalysisStatus(docIdNow);
            } catch {
                const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
                if (cached?.status === 'ready' && cached.score) {
                    const { submission, latestRowAt } = visit;
                    const cachedRowAt = cached.serverUpdatedAt ? toMicros(cached.serverUpdatedAt) : null;
                    if (submission) {
                        const isNewer =
                            cachedRowAt && latestRowAt
                                ? cachedRowAt > latestRowAt
                                : isNewScore(visit.shownCopy, cached, submission);
                        submission.superseded ||= isNewer;
                    }
                    if (cachedRowAt) {
                        visit.latestRowAt = Math.max(latestRowAt ?? 0, cachedRowAt);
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
            // A finished job in the first row a visit reads may predate the click, so its version only
            // sets the baseline. A score that differs from the known copy still outranks, below.
            const isFirstRow = visit.latestRowAt === null;
            const canOutrank = !isFirstRow || isLive(status.status, status.updatedAt);
            if (outranksGenerate(visit, status.status, status.updatedAt) && canOutrank && submissionAtRead) {
                submissionAtRead.superseded = true;
            }
            if (status.status === 'failed') {
                set({ kind: 'failed', code: status.error ?? 'internal' });
                return;
            }
            if (status.status === 'pending' || status.status === 'processing') {
                if (isProcessingStale(status.updatedAt)) {
                    set({ kind: 'failed', code: 'stale' });
                } else if (status.status === 'processing') {
                    set({ kind: 'processing', progress: status.progress });
                } else {
                    set({ kind: 'pending' });
                }
                return;
            }

            const submissionAtScoreRead = visit.submission;
            // The score row can be later than the status read before it, so its own version counts too.
            const recordVersion = ({ status: rowStatus, serverUpdatedAt }: CachedScoreAnalysis) => {
                if (serverUpdatedAt && outranksGenerate(visit, rowStatus, serverUpdatedAt) && submissionAtScoreRead) {
                    submissionAtScoreRead.superseded = true;
                }
            };
            const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
            const supersedeIfNew = (known: CachedScoreAnalysis | null, delivered: CachedScoreAnalysis) => {
                if (isFirstRow && submissionAtRead && isNewScore(known, delivered, submissionAtRead)) {
                    submissionAtRead.superseded = true;
                }
            };
            if (cached?.status === 'ready' && cached.score && cached.fetchedAt >= status.updatedAt) {
                recordVersion(cached);
                supersedeIfNew(visit.shownCopy, cached);
                show(cached, cached.score);
                return;
            }
            const full = await fetchScoreAnalysisFull(docIdNow).catch(() => null);
            if (full) {
                recordVersion(full);
            }
            if (full?.status === 'ready' && full.score) {
                supersedeIfNew(visit.shownCopy ?? cached, full);
                show(full, full.score);
            } else {
                set({ kind: 'failed', code: 'internal' });
            }
        },
        [setState],
    );

    // A layout effect, so the old visit ends with the commit. Passive cleanup can
    // run later, and a reply landing in that gap would still pass as current.
    useLayoutEffect(() => {
        if (!enabled) {
            return;
        }
        visitRef.current = { docId, submission: null, latestRowAt: null, shownCopy: null };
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
        setState({ kind: 'pending' });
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
            setState({ kind: 'failed', code: 'backlog_full' });
            return;
        }
        if (!result.ok) {
            setState({ kind: 'failed', code: result.code ?? 'internal' });
        }
    }, [docId, enabled]);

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
            if (outranksGenerate(visit, msg.status, msg.updated_at) && visit.submission) {
                visit.submission.superseded = true;
            }
            switch (msg.status) {
                case 'pending':
                    setState({ kind: 'pending' });
                    return;
                case 'processing':
                    setState({ kind: 'processing', progress: msg.progress ?? null });
                    return;
                case 'failed':
                    setState({ kind: 'failed', code: msg.error ?? 'internal' });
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
        [docId, enabled, applyStatus],
    );

    return { state, generate, refresh, applyBroadcast };
};
