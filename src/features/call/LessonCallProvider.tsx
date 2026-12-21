import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';

import { isRegisteredSession, userTypeOf, useSession } from '@/features/auth/session';
import { isCallJoinSearch } from '@/features/call/joinLink';
import { LessonCallContext, type LessonCallContextValue } from '@/features/call/lessonCallContext';
import { useFollowTeacher } from '@/features/call/useFollowTeacher';
import { isCallRunning, useLessonCallSession, type LessonCallSeat, type Viewing } from '@/features/call/useLessonCall';
import { features } from '@/lib/features';
import { isSupabaseConfigured } from '@/lib/supabase';

export type { LessonCallContextValue };

const LazyCallWindow = lazy(() =>
    import('@/features/call/CallWindow').then((module) => ({ default: module.CallWindow })),
);

const LazyStartCallSheet = lazy(() =>
    import('@/features/call/StartCallSheet').then((module) => ({ default: module.StartCallSheet })),
);

const STUDENT_SEAT: LessonCallSeat = { role: 'student' };

const stopTracks = (stream: MediaStream | null | undefined) => {
    stream?.getTracks().forEach((track) => track.stop());
};

const ActiveLessonCallProvider = ({ children }: { children: ReactNode }) => {
    const { session } = useSession();
    const registered = isRegisteredSession(session);
    const userId = registered ? session.user.id : null;
    const isStudent = registered && userTypeOf(session) === 'student';
    const isTeacher = registered && !isStudent;

    const [teacherTarget, setTeacherTarget] = useState<{ userId: string; rosterId: string } | null>(null);
    if (teacherTarget && (!isTeacher || teacherTarget.userId !== userId)) {
        setTeacherTarget(null);
    }

    const activeTeacherRosterId = isTeacher && teacherTarget?.userId === userId ? teacherTarget.rosterId : null;
    const seat = useMemo<LessonCallSeat | null>(
        () =>
            isStudent
                ? STUDENT_SEAT
                : activeTeacherRosterId
                  ? { role: 'teacher', rosterId: activeTeacherRosterId }
                  : null,
        [isStudent, activeTeacherRosterId],
    );

    const handleRowRefused = useCallback((refusedRosterId: string) => {
        setTeacherTarget((prev) => (prev?.rosterId === refusedRosterId ? null : prev));
    }, []);

    const {
        call,
        rosterId,
        remoteName,
        studentUserId,
        remoteInCall,
        teacherViewing,
        sendViewing,
        presenceKnown,
        isRunning,
        hasPendingStart,
        requestStart,
    } = useLessonCallSession({
        seat,
        onRowRefused: handleRowRefused,
    });

    const [handoff, setHandoff] = useState<MediaStream | null>(null);
    const handoffRef = useRef<MediaStream | null>(null);

    const adoptHandoff = useCallback((stream: MediaStream | null) => {
        if (handoffRef.current !== stream) stopTracks(handoffRef.current);
        handoffRef.current = stream;
        setHandoff(stream);
    }, []);

    const releaseUnusedHandoff = useCallback(
        (stream: MediaStream | null) => {
            if (!stream || isRunning()) return;
            stopTracks(stream);
            if (handoffRef.current === stream) {
                handoffRef.current = null;
                setHandoff(null);
            }
        },
        [isRunning],
    );

    const running = isCallRunning(call.state.status);
    useEffect(() => {
        if (!running || !handoff) return;
        return () => stopTracks(handoff);
    }, [running, handoff]);

    const start = useCallback(
        async (targetRosterId: string, stream: MediaStream | null = null) => {
            if (!isTeacher || !userId || !targetRosterId || isRunning() || hasPendingStart()) {
                stopTracks(stream);
                return;
            }
            adoptHandoff(stream);
            const pending = requestStart(targetRosterId);
            setTeacherTarget((prev) =>
                prev?.userId === userId && prev.rosterId === targetRosterId
                    ? prev
                    : { userId, rosterId: targetRosterId },
            );
            try {
                await pending;
            } finally {
                releaseUnusedHandoff(stream);
            }
        },
        [isTeacher, userId, isRunning, hasPendingStart, requestStart, adoptHandoff, releaseUnusedHandoff],
    );

    const [joinedTeacher, setJoinedTeacher] = useState<string | null>(null);
    const join = useCallback(
        async (stream: MediaStream | null = null) => {
            if (isRunning()) {
                stopTracks(stream);
                return;
            }
            adoptHandoff(stream);
            setJoinedTeacher(remoteName ?? 'Your teacher');
            try {
                await call.join();
            } finally {
                releaseUnusedHandoff(stream);
            }
        },
        [call, isRunning, adoptHandoff, releaseUnusedHandoff, remoteName],
    );

    const leave = useCallback(() => {
        const hadPending = hasPendingStart();
        setJoinedTeacher(null);
        call.leave();
        releaseUnusedHandoff(handoffRef.current);
        if (hadPending) {
            setTeacherTarget(null);
        }
    }, [call, hasPendingStart, releaseUnusedHandoff]);

    const end = useCallback(() => {
        const hadPending = hasPendingStart();
        call.end();
        if (hadPending) {
            releaseUnusedHandoff(handoffRef.current);
            setTeacherTarget(null);
        }
    }, [call, hasPendingStart, releaseUnusedHandoff]);

    const [noticeDismissed, setNoticeDismissed] = useState(false);
    if (noticeDismissed && !call.teacherInCall) {
        setNoticeDismissed(false);
    }
    const dismissNotice = useCallback(() => setNoticeDismissed(true), []);
    const role = seat?.role ?? null;

    const studentId = isStudent ? userId : null;
    const [joinSheetFor, setJoinSheetFor] = useState<string | null>(null);
    const [noCallNoticeFor, setNoCallNoticeFor] = useState<string | null>(null);
    if (joinSheetFor && (joinSheetFor !== studentId || !call.teacherInCall)) {
        setJoinSheetFor(null);
    }
    if (noCallNoticeFor && (noCallNoticeFor !== studentId || call.teacherInCall)) {
        setNoCallNoticeFor(null);
    }

    const [searchParams, setSearchParams] = useSearchParams();
    const joinLinkResolved = !!studentId && presenceKnown && isCallJoinSearch(searchParams.toString());
    if (joinLinkResolved) {
        if (!call.teacherInCall) {
            if (noCallNoticeFor !== studentId) setNoCallNoticeFor(studentId);
        } else if (!running && joinSheetFor !== studentId) {
            setJoinSheetFor(studentId);
        }
    }
    useEffect(() => {
        if (!joinLinkResolved) return;
        setSearchParams(
            (params) => {
                params.delete('call');
                return params;
            },
            { replace: true },
        );
    }, [joinLinkResolved, setSearchParams]);
    const [localViewing, setLocalViewing] = useState<Viewing | null>(null);
    const [announced, setAnnounced] = useState(0);
    const announceViewing = useCallback(() => setAnnounced((n) => n + 1), []);
    useEffect(() => {
        if (role === 'teacher' && running && remoteInCall) {
            sendViewing(localViewing ?? { documentId: null });
        }
    }, [role, running, remoteInCall, localViewing, announced, sendViewing]);

    const follow = useFollowTeacher({
        studentUserId: isStudent ? studentUserId : null,
        teacherViewing,
        teacherName: remoteName,
        running,
        localDocumentId: localViewing?.documentId ?? null,
    });

    const joinSheetOpen = !!studentId && joinSheetFor === studentId && call.teacherInCall;
    const awaitingCall = !!studentId && noCallNoticeFor === studentId && !call.teacherInCall;

    const teacherEnded = role === 'student' && call.state.status === 'ended' && joinedTeacher !== null;
    const showWindow = running || call.state.status === 'failed' || teacherEnded;
    const value = useMemo<LessonCallContextValue>(
        () => ({
            state: call.state,
            call,
            role,
            rosterId,
            remoteName,
            start,
            join,
            leave,
            end,
            noticeDismissed,
            dismissNotice,
            awaitingCall,
            reportViewing: setLocalViewing,
            announceViewing,
            follow,
        }),
        [
            call,
            role,
            rosterId,
            remoteName,
            start,
            join,
            leave,
            end,
            noticeDismissed,
            dismissNotice,
            awaitingCall,
            announceViewing,
            follow,
        ],
    );

    return (
        <LessonCallContext.Provider value={value}>
            {children}
            {showWindow && role ? (
                <Suspense fallback={null}>
                    <LazyCallWindow
                        call={{ ...call, leave, join, start: () => start(rosterId ?? '') }}
                        role={role}
                        remoteName={teacherEnded ? joinedTeacher : remoteName}
                        initialStream={handoff}
                        follow={
                            follow.strip
                                ? {
                                      teacherName: follow.strip.teacherName,
                                      title: follow.strip.title,
                                      onGo: follow.open,
                                  }
                                : undefined
                        }
                    />
                </Suspense>
            ) : null}
            {joinSheetOpen ? (
                <Suspense fallback={null}>
                    <LazyStartCallSheet teacherName={remoteName} onClose={() => setJoinSheetFor(null)} />
                </Suspense>
            ) : null}
        </LessonCallContext.Provider>
    );
};

export const LessonCallProvider = ({ children }: { children: ReactNode }) =>
    features.lessonCall && isSupabaseConfigured() ? (
        <ActiveLessonCallProvider>{children}</ActiveLessonCallProvider>
    ) : (
        children
    );
