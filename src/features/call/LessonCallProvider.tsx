import { lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';

import { isRegisteredSession, userTypeOf, useSession } from '@/features/auth/session';
import { LessonCallContext, type LessonCallContextValue } from '@/features/call/lessonCallContext';
import { isCallRunning, useLessonCallSession, type LessonCallSeat } from '@/features/call/useLessonCall';
import { features } from '@/lib/features';
import { isSupabaseConfigured } from '@/lib/supabase';

export type { LessonCallContextValue };

const LazyCallWindow = lazy(() =>
    import('@/features/call/CallWindow').then((module) => ({ default: module.CallWindow })),
);

const STUDENT_SEAT: LessonCallSeat = { role: 'student' };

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

    const { call, rosterId, remoteName, isRunning, hasPendingStart, requestStart } = useLessonCallSession({
        seat,
        onRowRefused: handleRowRefused,
    });

    const start = useCallback(
        async (targetRosterId: string) => {
            if (!isTeacher || !userId || !targetRosterId || isRunning() || hasPendingStart()) return;
            const pending = requestStart(targetRosterId);
            setTeacherTarget((prev) =>
                prev?.userId === userId && prev.rosterId === targetRosterId
                    ? prev
                    : { userId, rosterId: targetRosterId },
            );
            await pending;
        },
        [isTeacher, userId, isRunning, hasPendingStart, requestStart],
    );

    const leave = useCallback(() => {
        const hadPending = hasPendingStart();
        call.leave();
        if (hadPending) {
            setTeacherTarget(null);
        }
    }, [call, hasPendingStart]);

    const end = useCallback(() => {
        const hadPending = hasPendingStart();
        call.end();
        if (hadPending) {
            setTeacherTarget(null);
        }
    }, [call, hasPendingStart]);

    const value = useMemo<LessonCallContextValue>(
        () => ({
            state: call.state,
            call,
            rosterId,
            remoteName,
            start,
            join: call.join,
            leave,
            end,
        }),
        [call, rosterId, remoteName, start, leave, end],
    );

    const role = seat?.role ?? null;
    const running = isCallRunning(call.state.status);

    return (
        <LessonCallContext.Provider value={value}>
            {children}
            {running && role ? (
                <Suspense fallback={null}>
                    <LazyCallWindow call={call} role={role} remoteName={remoteName} />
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
