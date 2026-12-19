import { useEffect, useState } from 'react';

import { fetchDocument } from '@/features/library/documentsService';
import { features } from '@/lib/features';
import { getSupabase } from '@/lib/supabase';
import { isTransportFailure } from '@/lib/useOnline';
import { CallChannel } from '@/sync/callChannel';
import { isRateLimitText, rejoinDelayMs } from '@/sync/realtimeChannel';
import type { CallPresencePeer } from '@/sync/wire';

interface PresenceSnapshot {
    scoreId: string;
    studentId: string;
    userId: string;
    peers: CallPresencePeer[];
}

export const useCallPresence = (scoreId: string, studentId: string | null) => {
    const [userId, setUserId] = useState<string | null>(null);
    const [snapshot, setSnapshot] = useState<PresenceSnapshot | null>(null);
    const enabled = features.lessonCall && !!scoreId && !!studentId;

    useEffect(() => {
        if (!enabled) return;
        const { data } = getSupabase().auth.onAuthStateChange((_event, session) => {
            setUserId(session?.user.id ?? null);
        });
        return () => {
            data.subscription.unsubscribe();
            setUserId(null);
        };
    }, [enabled]);

    useEffect(() => {
        if (!enabled || !studentId || !userId) return;

        let cancelled = false;
        let call: CallChannel | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let attempt = 0;
        const listen = async () => {
            const score = await fetchDocument(scoreId).catch((error: unknown) => {
                const limited = error instanceof Error && isRateLimitText(error.message);
                if (!cancelled && (limited || isTransportFailure(error))) {
                    retry = setTimeout(listen, rejoinDelayMs(attempt++, limited));
                }
                return null;
            });
            if (cancelled || !score || (userId !== score.owner_id && userId !== studentId)) return;

            call = new CallChannel({
                supabase: getSupabase(),
                scoreId,
                ownerId: score.owner_id,
                studentId,
                self: {
                    userId,
                    role: userId === studentId ? 'student' : 'teacher',
                    inCall: false,
                    muted: true,
                    cameraOff: true,
                },
                onPeers: (peers) => setSnapshot({ scoreId, studentId, userId, peers }),
            });
            await call.start();
        };
        void listen();
        return () => {
            cancelled = true;
            clearTimeout(retry);
            call?.stop();
        };
    }, [enabled, scoreId, studentId, userId]);

    const peers =
        enabled && snapshot?.scoreId === scoreId && snapshot.studentId === studentId && snapshot.userId === userId
            ? snapshot.peers
            : [];
    return {
        teacherInCall: peers.some((peer) => peer.role === 'teacher' && peer.inCall),
        studentInCall: peers.some((peer) => peer.role === 'student' && peer.inCall),
        peers,
    };
};
