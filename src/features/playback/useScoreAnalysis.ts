import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
    fetchScoreAnalysisFull,
    fetchScoreAnalysisStatus,
    isProcessingStale,
    loadCachedScoreAnalysis,
    requestScoreAnalysis,
} from '@/features/playback/scoreAnalysisService';
import type { ScoreAnalysisBroadcast } from '@/sync/wire';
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

/** One enabled visit to a document. Replies belong to the visit that asked for them. */
interface Visit {
    docId: string;
    submission: { superseded: boolean } | null;
    /** Latest row `updated_at` seen, in epoch ms. 0 means no row, null means nothing heard yet. */
    latestRowAt: number | null;
}

/** Record a row's version and say whether it is later than every version this visit had seen. */
const isNewVersion = (visit: Visit, updatedAt: string): boolean => {
    const at = Date.parse(updatedAt);
    if (visit.latestRowAt !== null && at <= visit.latestRowAt) {
        return false;
    }
    visit.latestRowAt = at;
    return true;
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
            let status;
            try {
                status = await fetchScoreAnalysisStatus(docIdNow);
            } catch {
                const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
                if (cached?.status === 'ready' && cached.score) {
                    set({
                        kind: 'ready',
                        score: cached.score,
                        bpmDefault: cached.bpmDefault,
                        bpmOverride: cached.bpmOverride ?? null,
                        engineVersion: cached.engineVersion,
                    });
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
            // The first row a visit reads may predate the click, so it only sets the baseline.
            const hadBaseline = visit.latestRowAt !== null;
            if (isNewVersion(visit, status.updatedAt) && hadBaseline && submissionAtRead) {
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

            const cached = await loadCachedScoreAnalysis(docIdNow).catch(() => null);
            if (cached?.status === 'ready' && cached.score && cached.fetchedAt >= status.updatedAt) {
                set({
                    kind: 'ready',
                    score: cached.score,
                    bpmDefault: cached.bpmDefault,
                    bpmOverride: cached.bpmOverride ?? null,
                    engineVersion: cached.engineVersion,
                });
                return;
            }
            const full = await fetchScoreAnalysisFull(docIdNow).catch(() => null);
            if (full?.status === 'ready' && full.score) {
                set({
                    kind: 'ready',
                    score: full.score,
                    bpmDefault: full.bpmDefault,
                    bpmOverride: full.bpmOverride ?? null,
                    engineVersion: full.engineVersion,
                });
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
        visitRef.current = { docId, submission: null, latestRowAt: null };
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
        const submission = { superseded: false };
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
            if (isNewVersion(visit, msg.updated_at) && visit.submission) {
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
