import type { RealtimeChannel } from '@supabase/supabase-js';

import { features } from '@/lib/features';
import type { TypedSupabaseClient } from '@/lib/supabase';
import { isRateLimitText, rejoinDelayMs } from '@/sync/realtimeChannel';
import {
    CALL_VIEWING_EVENT,
    callPresenceSchema,
    parseCallMessage,
    parseViewingMessage,
    type CallMessage,
    type CallPresencePeer,
    type CallViewing,
} from '@/sync/wire';

export const lessonTopic = (rosterId: string): string => `lesson:${rosterId}`;

export interface CallChannelOptions {
    supabase: TypedSupabaseClient;
    rosterId: string;
    ownerId: string;
    studentId: string;
    self: CallPresencePeer;
    onPeers: (peers: CallPresencePeer[], synced: boolean) => void;
    onMessage?: (message: CallMessage) => void;
    onViewing?: (viewing: CallViewing) => void;
}

type AccessRead = 'allowed' | 'denied' | 'failed' | 'rate-limited';

export class CallChannel {
    private channel: RealtimeChannel | null = null;
    private state: 'idle' | 'connecting' | 'joined' | 'stopped' = 'idle';
    private timer?: ReturnType<typeof setTimeout>;
    private attempt = 0;
    private self: CallPresencePeer;

    constructor(private readonly options: CallChannelOptions) {
        this.self = options.self;
    }

    private matchesRole(peer: CallPresencePeer): boolean {
        return peer.userId === (peer.role === 'teacher' ? this.options.ownerId : this.options.studentId);
    }

    async start(): Promise<void> {
        const { rosterId, ownerId, studentId } = this.options;
        if (
            !features.lessonCall ||
            this.state !== 'idle' ||
            !rosterId ||
            ownerId === studentId ||
            !this.matchesRole(this.self)
        ) {
            return;
        }
        this.state = 'connecting';
        this.open();
    }

    stop(): void {
        clearTimeout(this.timer);
        void this.detach('stopped');
    }

    setPresence({ inCall, muted, cameraOff }: Pick<CallPresencePeer, 'inCall' | 'muted' | 'cameraOff'>): void {
        this.self = { ...this.self, inCall, muted, cameraOff };
        if (this.state === 'joined' && this.channel) {
            void this.track(this.channel);
        }
    }

    private async track(channel: RealtimeChannel): Promise<void> {
        const presence = this.self;
        const result = await channel.track(presence).catch(() => 'error');
        if (this.channel !== channel || this.self !== presence) {
            return;
        }
        if (result === 'ok') {
            this.attempt = 0;
        } else {
            await this.retry(isRateLimitText(result));
        }
    }

    async send({ event, payload }: CallMessage): Promise<boolean> {
        if (!this.channel || this.state !== 'joined' || payload.from !== this.self.userId) {
            return false;
        }
        const message = parseCallMessage(event, payload, this.options);
        return !!message && (await this.channel.send({ type: 'broadcast', ...message })) === 'ok';
    }

    async sendViewing(payload: CallViewing): Promise<boolean> {
        if (!this.channel || this.state !== 'joined' || payload.from !== this.self.userId) {
            return false;
        }
        const viewing = parseViewingMessage(CALL_VIEWING_EVENT, payload, this.options);
        return (
            !!viewing &&
            (await this.channel.send({ type: 'broadcast', event: CALL_VIEWING_EVENT, payload: viewing })) === 'ok'
        );
    }

    private async detach(next: 'connecting' | 'stopped'): Promise<void> {
        this.state = next;
        const channel = this.channel;
        if (channel) {
            this.channel = null;
            this.options.onPeers([], false);
            await this.options.supabase.removeChannel(channel).catch(() => undefined);
        }
    }

    private async retry(rateLimited: boolean): Promise<void> {
        await this.detach('connecting');
        if (this.state !== 'stopped') {
            clearTimeout(this.timer);
            this.timer = setTimeout(() => void this.rejoin(), rejoinDelayMs(this.attempt++, rateLimited));
        }
    }

    private async checkAccess(): Promise<AccessRead> {
        const { supabase, rosterId, ownerId, studentId } = this.options;
        try {
            const { data, error } = await supabase
                .from('managed_students')
                .select('id, teacher_id, student_user_id, archived_at')
                .eq('id', rosterId)
                .maybeSingle();
            if (error) {
                return isRateLimitText(error.message) ? 'rate-limited' : 'failed';
            }
            if (
                !data ||
                data.id !== rosterId ||
                data.archived_at !== null ||
                data.teacher_id !== ownerId ||
                data.student_user_id !== studentId
            ) {
                return 'denied';
            }
            if (this.state === 'stopped') {
                return 'denied';
            }
            if (this.self.role === 'student') {
                const { data: revoked, error: rpcError } = await supabase.rpc('student_access_revoked');
                if (rpcError) {
                    return isRateLimitText(rpcError.message) ? 'rate-limited' : 'failed';
                }
                if (typeof revoked !== 'boolean') {
                    return 'failed';
                }
                if (revoked) {
                    return 'denied';
                }
            }
            return 'allowed';
        } catch (error) {
            return error instanceof Error && isRateLimitText(error.message) ? 'rate-limited' : 'failed';
        }
    }

    private async rejoin(): Promise<void> {
        const access = await this.checkAccess();
        if (this.state === 'stopped') {
            return;
        }
        if (access === 'failed' || access === 'rate-limited') {
            return this.retry(access === 'rate-limited');
        }
        if (access === 'denied') {
            this.stop();
            return;
        }
        this.open();
    }

    private open(): void {
        const { supabase, rosterId, onPeers, onMessage, onViewing } = this.options;
        const channel = supabase.channel(lessonTopic(rosterId), {
            config: { private: true, presence: { key: this.self.userId } },
        });
        this.channel = channel;

        channel.on('presence', { event: 'sync' }, () => {
            if (this.channel !== channel) {
                return;
            }
            const peers: CallPresencePeer[] = [];
            for (const [key, entries] of Object.entries(channel.presenceState())) {
                for (const entry of entries) {
                    const parsed = callPresenceSchema.safeParse(entry);
                    if (parsed.success && parsed.data.userId === key && this.matchesRole(parsed.data)) {
                        peers.push(parsed.data);
                    }
                }
            }
            onPeers(peers, true);
        });
        channel.on('broadcast', { event: '*' }, ({ event, payload }) => {
            if (this.channel !== channel || this.state !== 'joined') {
                return;
            }
            if (event === CALL_VIEWING_EVENT) {
                const viewing = parseViewingMessage(event, payload, this.options);
                if (viewing && viewing.from !== this.self.userId) {
                    onViewing?.(viewing);
                }
            } else if (onMessage) {
                const message = parseCallMessage(event, payload, this.options);
                if (message && message.payload.from !== this.self.userId) {
                    onMessage(message);
                }
            }
        });
        channel.on('system', {}, (notice) => {
            if (this.channel === channel && notice?.status === 'error' && isRateLimitText(notice.message)) {
                void this.retry(true);
            }
        });
        channel.subscribe((status, error) => {
            if (this.channel !== channel) {
                return;
            }
            if (status === 'SUBSCRIBED') {
                this.state = 'joined';
                void this.track(channel);
            } else {
                void this.retry(isRateLimitText(error?.message));
            }
        });
    }
}
