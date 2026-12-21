import type { CallFailureReason, CallRole } from '@/features/call/peerConnection';

export type CallStopReason = CallFailureReason | 'ended';

export interface CallError {
    message: string;
    action: 'plans' | 'retry' | 'close';
}

const UNAVAILABLE: CallError = { message: 'This call is no longer available.', action: 'close' };

export const callErrorFor = (
    reason: CallStopReason,
    role: CallRole,
    { teacherName, teacherGone }: { teacherName: string | null; teacherGone: boolean },
): CallError => {
    if (reason === 'ended') {
        return { message: `${teacherName ?? 'Your teacher'} ended the call.`, action: 'close' };
    }
    if (reason === 'plan' && role === 'teacher') {
        return { message: 'Lesson calls come with the Teacher plan.', action: 'plans' };
    }
    if (reason === 'connection' && !teacherGone) {
        return { message: 'The call dropped. Check your connection and try again.', action: 'retry' };
    }
    return UNAVAILABLE;
};
