import { useCallback, useEffect, useRef, useState } from 'react';

import { CallPeerEngine, type CallEngineSnapshot, type CallRole } from '@/features/call/peerConnection';
import { fetchDocument } from '@/features/library/documentsService';
import { features } from '@/lib/features';
import { getSupabase } from '@/lib/supabase';
import { isTransportFailure } from '@/lib/useOnline';
import { CallChannel } from '@/sync/callChannel';
import { isRateLimitText, rejoinDelayMs } from '@/sync/realtimeChannel';

export interface UseLessonCallOptions {
    scoreId: string;
    studentId: string | null;
    role: CallRole;
}

export interface UseLessonCallResult extends CallEngineSnapshot {
    teacherInCall: boolean;
    start(): Promise<void>;
    join(): Promise<void>;
}

interface ActiveCall {
    engine: CallPeerEngine;
    teacherInCall: boolean;
}

interface Session {
    key: string;
    engine: CallEngineSnapshot;
    teacherInCall: boolean;
}

const IDLE_ENGINE: CallEngineSnapshot = {
    state: { status: 'idle' },
    remoteStream: null,
    relay: false,
};

export const useLessonCall = ({ scoreId, studentId, role }: UseLessonCallOptions): UseLessonCallResult => {
    const [userId, setUserId] = useState<string | null>(null);
    const [session, setSession] = useState<Session | null>(null);
    const activeRef = useRef<ActiveCall | null>(null);
    const enabled = features.lessonCall && !!scoreId && !!studentId;
    const sessionKey = enabled && userId ? JSON.stringify([scoreId, studentId, role, userId]) : null;

    useEffect(() => {
        if (!enabled) return;
        const { data } = getSupabase().auth.onAuthStateChange((_event, authSession) => {
            setUserId(authSession?.user.id ?? null);
        });
        return () => {
            data.subscription.unsubscribe();
            setUserId(null);
        };
    }, [enabled]);

    useEffect(() => {
        if (!sessionKey || !studentId || !userId) return;

        let cancelled = false;
        let call: CallChannel | undefined;
        let active: ActiveCall | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let attempt = 0;

        const update = (patch: Partial<Pick<Session, 'engine' | 'teacherInCall'>>) => {
            if (cancelled) return;
            setSession((prev) => {
                const base =
                    prev?.key === sessionKey ? prev : { key: sessionKey, engine: IDLE_ENGINE, teacherInCall: false };
                return { ...base, ...patch };
            });
        };

        const connect = async () => {
            const score = await fetchDocument(scoreId).catch((error: unknown) => {
                const limited = error instanceof Error && isRateLimitText(error.message);
                if (!cancelled && (limited || isTransportFailure(error))) {
                    retry = setTimeout(() => void connect(), rejoinDelayMs(attempt++, limited));
                }
                return null;
            });
            if (cancelled || !score || score.owner_id === studentId) return;
            if (userId !== (role === 'teacher' ? score.owner_id : studentId)) return;

            const activeCall = new CallChannel({
                supabase: getSupabase(),
                scoreId,
                ownerId: score.owner_id,
                studentId,
                self: {
                    userId,
                    role,
                    inCall: false,
                    muted: true,
                    cameraOff: true,
                },
                onPeers: (peers) => {
                    const teacherInCall = peers.some((peer) => peer.role === 'teacher' && peer.inCall);
                    if (active) active.teacherInCall = teacherInCall;
                    update({ teacherInCall });
                },
                onMessage: (message) => {
                    void active?.engine.handleMessage(message);
                },
            });
            call = activeCall;
            const engine = new CallPeerEngine({
                role,
                selfId: userId,
                scoreId,
                studentId,
                channel: activeCall,
                onChange: (snapshot) => {
                    update({ engine: snapshot });
                },
            });
            active = { engine, teacherInCall: false };
            activeRef.current = active;
            await activeCall.start();
        };
        void connect();

        return () => {
            cancelled = true;
            clearTimeout(retry);
            active?.engine.leave();
            if (activeRef.current === active) activeRef.current = null;
            call?.stop();
            setSession((prev) => (prev?.key === sessionKey ? null : prev));
        };
    }, [scoreId, studentId, role, userId, sessionKey]);

    const start = useCallback(async () => {
        await activeRef.current?.engine.start();
    }, []);

    const join = useCallback(async () => {
        const active = activeRef.current;
        if (active?.teacherInCall) await active.engine.join();
    }, []);

    if (!sessionKey || session?.key !== sessionKey) {
        return { ...IDLE_ENGINE, teacherInCall: false, start, join };
    }
    return {
        ...session.engine,
        teacherInCall: session.teacherInCall,
        start,
        join,
    };
};
