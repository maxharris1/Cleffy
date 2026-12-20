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
    registered?: boolean;
    owner: boolean;
    studentId: string | null;
}

export interface LessonCallEntry {
    seat: 'teacher' | 'student' | null;
    running: boolean;
    call: UseLessonCallResult;
}

export const useLessonCallEntry = ({
    scoreId,
    userId,
    registered = true,
    owner,
    studentId,
}: LessonCallEntryOptions): LessonCallEntry => {
    const participantId = features.lessonCall && registered ? userId : null;
    const { entitlements } = useEntitlements(owner ? participantId : null);
    const entitled =
        owner && !!participantId && entitlements?.user_id === participantId && CALL_TIERS.has(entitlements.tier);
    const call = useLessonCall({
        scoreId,
        studentId: owner ? (entitled ? studentId : null) : participantId,
        role: owner ? 'teacher' : 'student',
    });
    const running = RUNNING.has(call.state.status);
    const invited = participantId && !owner && call.teacherInCall && !running;
    const seat = entitled ? 'teacher' : invited ? 'student' : null;
    return { seat, running, call };
};
