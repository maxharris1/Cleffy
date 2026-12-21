import { createContext, useContext } from 'react';

import type { CallState } from '@/features/call/peerConnection';
import { IDLE_FOLLOW, type FollowTeacher } from '@/features/call/useFollowTeacher';
import type { LessonCallSeat, UseLessonCallResult, Viewing } from '@/features/call/useLessonCall';

export interface LessonCallContextValue {
    state: CallState;
    call: UseLessonCallResult;
    role: LessonCallSeat['role'] | null;
    rosterId: string | null;
    remoteName: string | null;
    start(rosterId: string, stream?: MediaStream | null): Promise<void>;
    join(stream?: MediaStream | null): Promise<void>;
    leave(): void;
    end(): void;
    noticeDismissed: boolean;
    dismissNotice(): void;
    awaitingCall: boolean;
    /** The score (and lesson page) this app has open, or null off a score. */
    reportViewing(viewing: Viewing | null): void;
    /** Teacher: say again what is open, so the student hears of a copy shared just now. */
    announceViewing(): void;
    follow: FollowTeacher;
}

const noop = () => {};
const noopAsync = async () => {};

const IDLE_CALL: UseLessonCallResult = {
    state: { status: 'idle' },
    remoteStream: null,
    relay: false,
    teacherInCall: false,
    remoteMuted: null,
    remoteCameraOff: null,
    start: noopAsync,
    join: noopAsync,
    leave: noop,
    end: noop,
    setLocalStream: noopAsync,
    setMediaState: noop,
};

export const IDLE_LESSON_CALL_CONTEXT: LessonCallContextValue = {
    state: IDLE_CALL.state,
    call: IDLE_CALL,
    role: null,
    rosterId: null,
    remoteName: null,
    start: noopAsync,
    join: noopAsync,
    leave: noop,
    end: noop,
    noticeDismissed: false,
    dismissNotice: noop,
    awaitingCall: false,
    reportViewing: noop,
    announceViewing: noop,
    follow: IDLE_FOLLOW,
};

export const LessonCallContext = createContext<LessonCallContextValue>(IDLE_LESSON_CALL_CONTEXT);

export const useLessonCallContext = (): LessonCallContextValue => useContext(LessonCallContext);
