import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
    CallPeerEngine,
    type CallEngineSnapshot,
    type CallMediaState,
    type CallState,
} from '@/features/call/peerConnection';
import { findRosterStudent } from '@/features/roster/rosterService';
import { fetchMyRosterProfile } from '@/features/student/studentApi';
import { features } from '@/lib/features';
import { chosenPresenceName } from '@/lib/presenceName';
import { getSupabase } from '@/lib/supabase';
import { isTransportFailure } from '@/lib/useOnline';
import { CallChannel } from '@/sync/callChannel';
import { isRateLimitText, rejoinDelayMs } from '@/sync/realtimeChannel';
import type { CallPresencePeer, CallViewing } from '@/sync/wire';

export type LessonCallSeat = { role: 'teacher'; rosterId: string } | { role: 'student' };

export interface UseLessonCallOptions {
    seat: LessonCallSeat | null;
}

export interface UseLessonCallSessionOptions extends UseLessonCallOptions {
    onRowRefused?: (rosterId: string) => void;
}

export interface UseLessonCallResult extends CallEngineSnapshot {
    teacherInCall: boolean;
    remoteMuted: boolean | null;
    remoteCameraOff: boolean | null;
    start(stream?: MediaStream | null): Promise<void>;
    join(stream?: MediaStream | null): Promise<void>;
    leave(): void;
    end(): void;
    setLocalStream(stream: MediaStream | null): Promise<void>;
    setMediaState(media: CallMediaState): void;
}

export type Viewing = Omit<CallViewing, 'from'>;

export interface LessonCallSession {
    call: UseLessonCallResult;
    rosterId: string | null;
    remoteName: string | null;
    /** The call's student account, known once the roster row is read. */
    studentUserId: string | null;
    remoteInCall: boolean;
    /** For a student: what the teacher last said they have open, unknown again after a rejoin or a channel drop. */
    teacherViewing: Viewing | null;
    sendViewing(viewing: Viewing): void;
    presenceKnown: boolean;
    isRunning(): boolean;
    hasPendingStart(): boolean;
    requestStart(rosterId: string): Promise<void>;
}

interface ActiveCall {
    rosterId: string;
    engine: CallPeerEngine;
    teacherInCall: boolean;
}

interface PendingStart {
    rosterId: string;
    resolve: () => void;
    reject: (error: unknown) => void;
}

interface Session {
    key: string;
    engine: CallEngineSnapshot;
    teacherInCall: boolean;
    presenceKnown: boolean;
    remotePeer?: CallPresencePeer;
    rosterId: string | null;
    studentName: string | null;
    studentUserId: string | null;
    teacherViewing: Viewing | null;
}

const IDLE_ENGINE: CallEngineSnapshot = {
    state: { status: 'idle' },
    remoteStream: null,
    relay: false,
};

const RUNNING_STATUSES: ReadonlySet<CallState['status']> = new Set([
    'starting',
    'ringing',
    'connecting',
    'connected',
    'reconnecting',
]);

export const isCallRunning = (status: CallState['status']): boolean => RUNNING_STATUSES.has(status);

const sessionDisplayName = (authSession: { user?: { user_metadata?: unknown } } | null): string | null => {
    const meta = authSession?.user?.user_metadata as Record<string, unknown> | undefined;
    return chosenPresenceName(typeof meta?.['display_name'] === 'string' ? meta['display_name'] : null);
};

export const useLessonCallSession = ({ seat, onRowRefused }: UseLessonCallSessionOptions): LessonCallSession => {
    const role = seat?.role ?? null;
    const rosterId = seat?.role === 'teacher' ? seat.rosterId : null;
    const [userId, setUserId] = useState<string | null>(null);
    const [session, setSession] = useState<Session | null>(null);
    const activeRef = useRef<ActiveCall | null>(null);
    const channelRef = useRef<{ channel: CallChannel; selfId: string } | null>(null);
    const pendingStream = useRef<MediaStream | null>(null);
    const pendingMedia = useRef<CallMediaState | null>(null);
    const pendingStartRef = useRef<PendingStart | null>(null);
    const selfNameRef = useRef<string | null>(null);
    const userIdRef = useRef<string | null>(null);
    const onRowRefusedRef = useRef(onRowRefused);
    useEffect(() => {
        onRowRefusedRef.current = onRowRefused;
    }, [onRowRefused]);

    const enabled = features.lessonCall && (role === 'student' || !!rosterId);
    const sessionKey = enabled && userId ? JSON.stringify([rosterId, role, userId]) : null;

    const clearPendingStart = useCallback(() => {
        const pending = pendingStartRef.current;
        if (!pending) return;
        pendingStartRef.current = null;
        pending.resolve();
    }, []);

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
        clearPendingStart();
        const active = activeRef.current;
        if (active) active.engine.leave();
        else clearPendingMedia();
    }, [clearPendingStart, clearPendingMedia]);

    const end = useCallback(() => {
        if (role !== 'student') clearPendingStart();
        const active = activeRef.current;
        if (active) active.engine.end();
        else if (role !== 'student') clearPendingMedia();
    }, [role, clearPendingStart, clearPendingMedia]);

    useEffect(() => () => clearPendingStart(), [clearPendingStart]);

    useEffect(() => {
        window.addEventListener('pagehide', leave);
        return () => {
            window.removeEventListener('pagehide', leave);
            clearPendingMedia();
        };
    }, [rosterId, role, enabled, leave, clearPendingMedia]);

    useEffect(() => {
        if (!enabled) return;
        const { data } = getSupabase().auth.onAuthStateChange((_event, authSession) => {
            const nextUserId = authSession?.user.id ?? null;
            selfNameRef.current = sessionDisplayName(authSession);
            if (!nextUserId || (userIdRef.current && userIdRef.current !== nextUserId)) {
                clearPendingStart();
            }
            userIdRef.current = nextUserId;
            setUserId(nextUserId);
        });
        return () => {
            data.subscription.unsubscribe();
            selfNameRef.current = null;
            userIdRef.current = null;
            clearPendingStart();
            setUserId(null);
        };
    }, [enabled, clearPendingStart]);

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
                    prev?.key === sessionKey
                        ? prev
                        : {
                              key: sessionKey,
                              engine: IDLE_ENGINE,
                              teacherInCall: false,
                              presenceKnown: false,
                              rosterId: null,
                              studentName: null,
                              studentUserId: null,
                              teacherViewing: null,
                          };
                return { ...base, ...patch };
            });
        };

        const refuseStart = (refusedRosterId: string | null) => {
            const pending = pendingStartRef.current;
            if (pending && (!refusedRosterId || pending.rosterId === refusedRosterId)) {
                pendingStartRef.current = null;
                pending.resolve();
            }
            if (refusedRosterId) {
                onRowRefusedRef.current?.(refusedRosterId);
            }
        };

        const connect = async () => {
            const lookup = rosterId ? findRosterStudent(rosterId) : fetchMyRosterProfile();
            let retryable = false;
            const row = await lookup.catch((error: unknown) => {
                const limited = error instanceof Error && isRateLimitText(error.message);
                if (!cancelled && (limited || isTransportFailure(error))) {
                    retryable = true;
                    retry = setTimeout(() => void connect(), rejoinDelayMs(attempt++, limited));
                }
                return null;
            });
            if (cancelled) return;
            if (!row || row.archived_at || (rosterId && row.id !== rosterId)) {
                if (!retryable) refuseStart(rosterId);
                return;
            }
            const { teacher_id: ownerId, student_user_id: studentId } = row;
            if (ownerId === studentId || userId !== (role === 'teacher' ? ownerId : studentId)) {
                refuseStart(rosterId);
                return;
            }

            const teacherName = role === 'teacher' ? selfNameRef.current : null;
            const activeCall = new CallChannel({
                supabase: getSupabase(),
                rosterId: row.id,
                ownerId,
                studentId,
                self: {
                    userId,
                    role,
                    inCall: false,
                    muted: true,
                    cameraOff: true,
                    ...(teacherName ? { name: teacherName } : {}),
                },
                onPeers: (peers, synced) => {
                    const teacherInCall = peers.some((peer) => peer.role === 'teacher' && peer.inCall);
                    const remotePeer = peers.find((peer) => peer.role !== role && peer.inCall);
                    if (active) active.teacherInCall = teacherInCall;
                    update({
                        teacherInCall,
                        presenceKnown: synced,
                        remotePeer,
                        ...(synced ? {} : { teacherViewing: null }),
                    });
                },
                onMessage: (message) => {
                    void active?.engine.handleMessage(message);
                },
                onViewing: (viewing) => {
                    if (role === 'student') {
                        const { from: _from, ...rest } = viewing;
                        update({ teacherViewing: rest });
                    }
                },
            });
            call = activeCall;
            channelRef.current = { channel: activeCall, selfId: userId };
            const engine = new CallPeerEngine({
                role,
                selfId: userId,
                rosterId: row.id,
                studentId,
                channel: activeCall,
                onChange: (snapshot) => {
                    update({
                        engine: snapshot,
                        ...(snapshot.state.status === 'starting' ? { teacherViewing: null } : {}),
                    });
                },
            });
            active = { rosterId: row.id, engine, teacherInCall: false };
            activeRef.current = active;
            update({ rosterId: row.id, studentName: row.display_name?.trim() || null, studentUserId: studentId });
            if (pendingMedia.current) {
                engine.setMediaState(pendingMedia.current);
                pendingMedia.current = null;
            }
            if (pendingStream.current) {
                void engine.setLocalStream(pendingStream.current);
                pendingStream.current = null;
            }
            await activeCall.start();
            if (cancelled || activeRef.current !== active) return;
            const pending = pendingStartRef.current;
            if (pending && pending.rosterId === row.id) {
                pendingStartRef.current = null;
                engine.start().then(pending.resolve, pending.reject);
            }
        };
        void connect();

        return () => {
            cancelled = true;
            clearTimeout(retry);
            if (active) active.engine.leave();
            else clearPendingMedia();
            if (activeRef.current === active) activeRef.current = null;
            if (channelRef.current?.channel === call) channelRef.current = null;
            call?.stop();
            setSession((prev) => (prev?.key === sessionKey ? null : prev));
        };
    }, [rosterId, role, userId, sessionKey, clearPendingMedia]);

    const isRunning = useCallback(() => {
        const active = activeRef.current;
        return active !== null && isCallRunning(active.engine.getSnapshot().state.status);
    }, []);

    const hasPendingStart = useCallback(() => pendingStartRef.current !== null, []);

    const sendViewing = useCallback(
        (viewing: Viewing) => {
            const current = channelRef.current;
            if (role === 'teacher' && current) void current.channel.sendViewing({ ...viewing, from: current.selfId });
        },
        [role],
    );

    const requestStart = useCallback(
        async (targetRosterId: string) => {
            if (!targetRosterId || role === 'student' || isRunning() || pendingStartRef.current) return;
            const active = activeRef.current;
            if (active && active.rosterId === targetRosterId) {
                await active.engine.start();
                return;
            }
            await new Promise<void>((resolve, reject) => {
                pendingStartRef.current = { rosterId: targetRosterId, resolve, reject };
            });
        },
        [role, isRunning],
    );

    const start = useCallback(async () => {
        if (role === 'student') return;
        const active = activeRef.current;
        if (active) {
            await active.engine.start();
        } else if (rosterId) {
            await requestStart(rosterId);
        }
    }, [role, rosterId, requestStart]);

    const join = useCallback(async () => {
        const active = activeRef.current;
        if (active?.teacherInCall) await active.engine.join();
    }, []);

    const current = session?.key === sessionKey ? session : null;
    const engineSnapshot = current?.engine ?? IDLE_ENGINE;
    const teacherInCall = current?.teacherInCall ?? false;
    const remoteMuted = current?.remotePeer?.muted ?? null;
    const remoteCameraOff = current?.remotePeer?.cameraOff ?? null;

    const call = useMemo<UseLessonCallResult>(
        () => ({
            ...engineSnapshot,
            teacherInCall,
            remoteMuted,
            remoteCameraOff,
            start,
            join,
            leave,
            end,
            setLocalStream,
            setMediaState,
        }),
        [
            engineSnapshot,
            teacherInCall,
            remoteMuted,
            remoteCameraOff,
            start,
            join,
            leave,
            end,
            setLocalStream,
            setMediaState,
        ],
    );

    return {
        call,
        rosterId: current?.rosterId ?? null,
        remoteName: role === 'teacher' ? (current?.studentName ?? null) : chosenPresenceName(current?.remotePeer?.name),
        studentUserId: current?.studentUserId ?? null,
        remoteInCall: !!current?.remotePeer,
        teacherViewing: current?.teacherViewing ?? null,
        sendViewing,
        presenceKnown: current?.presenceKnown ?? false,
        isRunning,
        hasPendingStart,
        requestStart,
    };
};

export const useLessonCall = (options: UseLessonCallOptions): UseLessonCallResult => useLessonCallSession(options).call;
