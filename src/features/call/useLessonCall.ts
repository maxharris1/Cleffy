import { useCallback, useEffect, useRef, useState } from 'react';

import { CallPeerEngine, type CallEngineSnapshot, type CallMediaState } from '@/features/call/peerConnection';
import { findRosterStudent } from '@/features/roster/rosterService';
import { fetchMyRosterProfile } from '@/features/student/studentApi';
import { features } from '@/lib/features';
import { getSupabase } from '@/lib/supabase';
import { isTransportFailure } from '@/lib/useOnline';
import { CallChannel } from '@/sync/callChannel';
import { isRateLimitText, rejoinDelayMs } from '@/sync/realtimeChannel';

export type LessonCallSeat = { role: 'teacher'; rosterId: string } | { role: 'student' };

export interface UseLessonCallOptions {
    scoreId: string;
    seat: LessonCallSeat | null;
}

export interface UseLessonCallResult extends CallEngineSnapshot {
    teacherInCall: boolean;
    remoteMuted: boolean | null;
    remoteCameraOff: boolean | null;
    start(): Promise<void>;
    join(): Promise<void>;
    leave(): void;
    end(): void;
    setLocalStream(stream: MediaStream | null): Promise<void>;
    setMediaState(media: CallMediaState): void;
}

interface ActiveCall {
    engine: CallPeerEngine;
    teacherInCall: boolean;
}

interface Session {
    key: string;
    engine: CallEngineSnapshot;
    teacherInCall: boolean;
    remotePeer?: CallMediaState;
}

const IDLE_ENGINE: CallEngineSnapshot = {
    state: { status: 'idle' },
    remoteStream: null,
    relay: false,
};

export const useLessonCall = ({ scoreId, seat }: UseLessonCallOptions): UseLessonCallResult => {
    const role = seat?.role ?? null;
    const rosterId = seat?.role === 'teacher' ? seat.rosterId : null;
    const [userId, setUserId] = useState<string | null>(null);
    const [session, setSession] = useState<Session | null>(null);
    const activeRef = useRef<ActiveCall | null>(null);
    const pendingStream = useRef<MediaStream | null>(null);
    const pendingMedia = useRef<CallMediaState | null>(null);
    const enabled = features.lessonCall && !!scoreId && (role === 'student' || !!rosterId);
    const sessionKey = enabled && userId ? JSON.stringify([scoreId, rosterId, role, userId]) : null;

    const replacePendingStream = useCallback((stream: MediaStream | null) => {
        const previous = pendingStream.current;
        pendingStream.current = stream;
        if (!previous) return;
        const kept = new Set(stream?.getTracks());
        for (const track of previous.getTracks()) {
            if (!kept.has(track)) track.stop();
        }
    }, []);

    const setLocalStream = useCallback(
        async (stream: MediaStream | null) => {
            const active = activeRef.current;
            if (active) await active.engine.setLocalStream(stream);
            else replacePendingStream(stream);
        },
        [replacePendingStream],
    );

    const setMediaState = useCallback((media: CallMediaState) => {
        const active = activeRef.current;
        if (active) active.engine.setMediaState(media);
        else pendingMedia.current = media;
    }, []);

    const clearPendingMedia = useCallback(() => {
        pendingMedia.current = null;
        replacePendingStream(null);
    }, [replacePendingStream]);

    const leave = useCallback(() => {
        const active = activeRef.current;
        if (active) active.engine.leave();
        else clearPendingMedia();
    }, [clearPendingMedia]);

    const end = useCallback(() => {
        const active = activeRef.current;
        if (active) active.engine.end();
        else if (role !== 'student') clearPendingMedia();
    }, [role, clearPendingMedia]);

    useEffect(() => {
        window.addEventListener('pagehide', leave);
        return () => {
            window.removeEventListener('pagehide', leave);
            clearPendingMedia();
        };
    }, [scoreId, rosterId, role, enabled, leave, clearPendingMedia]);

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
        if (!sessionKey || !role || !userId) return;

        let cancelled = false;
        let call: CallChannel | undefined;
        let active: ActiveCall | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let attempt = 0;

        const update = (patch: Partial<Omit<Session, 'key'>>) => {
            if (cancelled) return;
            setSession((prev) => {
                const base =
                    prev?.key === sessionKey ? prev : { key: sessionKey, engine: IDLE_ENGINE, teacherInCall: false };
                return { ...base, ...patch };
            });
        };

        const connect = async () => {
            const lookup = rosterId ? findRosterStudent(rosterId) : fetchMyRosterProfile();
            const row = await lookup.catch((error: unknown) => {
                const limited = error instanceof Error && isRateLimitText(error.message);
                if (!cancelled && (limited || isTransportFailure(error))) {
                    retry = setTimeout(() => void connect(), rejoinDelayMs(attempt++, limited));
                }
                return null;
            });
            if (cancelled || !row || row.archived_at) return;
            const { teacher_id: ownerId, student_user_id: studentId } = row;
            if (ownerId === studentId || userId !== (role === 'teacher' ? ownerId : studentId)) return;

            const activeCall = new CallChannel({
                supabase: getSupabase(),
                scoreId,
                ownerId,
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
                    const remotePeer = peers.find((peer) => peer.role !== role && peer.inCall);
                    if (active) active.teacherInCall = teacherInCall;
                    update({ teacherInCall, remotePeer });
                },
                onMessage: (message) => {
                    void active?.engine.handleMessage(message);
                },
            });
            call = activeCall;
            const engine = new CallPeerEngine({
                role,
                selfId: userId,
                rosterId: row.id,
                studentId,
                channel: activeCall,
                onChange: (snapshot) => {
                    update({ engine: snapshot });
                },
            });
            active = { engine, teacherInCall: false };
            activeRef.current = active;
            if (pendingMedia.current) {
                engine.setMediaState(pendingMedia.current);
                pendingMedia.current = null;
            }
            if (pendingStream.current) {
                void engine.setLocalStream(pendingStream.current);
                pendingStream.current = null;
            }
            await activeCall.start();
        };
        void connect();

        return () => {
            cancelled = true;
            clearTimeout(retry);
            leave();
            if (activeRef.current === active) activeRef.current = null;
            call?.stop();
            setSession((prev) => (prev?.key === sessionKey ? null : prev));
        };
    }, [scoreId, rosterId, role, userId, sessionKey, leave]);

    const start = useCallback(async () => {
        await activeRef.current?.engine.start();
    }, []);

    const join = useCallback(async () => {
        const active = activeRef.current;
        if (active?.teacherInCall) await active.engine.join();
    }, []);

    const current = session?.key === sessionKey ? session : null;
    return {
        ...(current?.engine ?? IDLE_ENGINE),
        teacherInCall: current?.teacherInCall ?? false,
        remoteMuted: current?.remotePeer?.muted ?? null,
        remoteCameraOff: current?.remotePeer?.cameraOff ?? null,
        start,
        join,
        leave,
        end,
        setLocalStream,
        setMediaState,
    };
};
