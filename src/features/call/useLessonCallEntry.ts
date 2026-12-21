import { useMemo } from 'react';

import { useEntitlements } from '@/features/billing/useEntitlements';
import { useLessonCallContext } from '@/features/call/lessonCallContext';
import type { CallState } from '@/features/call/peerConnection';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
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
    userId: string | null;
    registered?: boolean;
    owner: boolean;
    rosterId: string | null;
}

export interface LessonCallEntry {
    seat: 'teacher' | 'student' | null;
    running: boolean;
    rosterId?: string | null;
    remoteName?: string | null;
    call: UseLessonCallResult;
}

export const useLessonCallEntry = ({
    userId,
    registered = true,
    owner,
    rosterId,
}: LessonCallEntryOptions): LessonCallEntry => {
    const participantId = features.lessonCall && registered ? userId : null;
    const { entitlements } = useEntitlements(owner ? participantId : null);
    const entitled =
        owner && !!participantId && entitlements?.user_id === participantId && CALL_TIERS.has(entitlements.tier);
    const ctx = useLessonCallContext();
    const call = useMemo<UseLessonCallResult>(
        () => ({
            ...ctx.call,
            start: (stream) => (entitled && rosterId ? ctx.start(rosterId, stream) : Promise.resolve()),
            join: ctx.join,
            leave: ctx.leave,
            end: ctx.end,
        }),
        [ctx, entitled, rosterId],
    );
    const running = Boolean(participantId) && RUNNING.has(ctx.state.status);
    const invited = participantId && !owner && call.teacherInCall && !running;
    const seat = entitled ? 'teacher' : invited ? 'student' : null;
    return { seat, running, call, rosterId, remoteName: ctx.remoteName };
};
