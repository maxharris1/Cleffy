import { useEntitlements } from '@/features/billing/useEntitlements';
import type { CallState } from '@/features/call/peerConnection';
import { useLessonCall, type UseLessonCallResult } from '@/features/call/useLessonCall';
import { features } from '@/lib/features';
import type { EffectiveTier } from '@/types/database';

const CALL_TIERS: ReadonlySet<EffectiveTier> = new Set(['teacher', 'academy']);

const RUNNING: ReadonlySet<CallState['status']> = new Set([
    'starting',
    'ringing',
    'connecting',
    'connected',
    'reconnecting',
]);

export interface LessonCallEntryOptions {
    scoreId: string;
    userId: string | null;
    owner: boolean;
    studentId: string | null;
}

export interface LessonCallEntry {
    seat: 'teacher' | 'student' | null;
    running: boolean;
    call: UseLessonCallResult;
}

export const useLessonCallEntry = ({ scoreId, userId, owner, studentId }: LessonCallEntryOptions): LessonCallEntry => {
    const { entitlements } = useEntitlements(features.lessonCall && owner ? userId : null);
    const entitled =
        features.lessonCall &&
        owner &&
        !!userId &&
        entitlements?.user_id === userId &&
        CALL_TIERS.has(entitlements.tier);
    const call = useLessonCall({
        scoreId,
        studentId: owner ? (entitled ? studentId : null) : userId,
        role: owner ? 'teacher' : 'student',
    });
    const running = RUNNING.has(call.state.status);
    const seat = entitled
        ? 'teacher'
        : features.lessonCall && !owner && call.teacherInCall && !running
          ? 'student'
          : null;
    return { seat, running, call };
};
