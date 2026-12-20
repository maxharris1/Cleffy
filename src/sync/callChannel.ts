import type { RealtimeChannel } from '@supabase/supabase-js';

import { features } from '@/lib/features';
import type { TypedSupabaseClient } from '@/lib/supabase';
import { fetchRealtimeTopicEpoch, isRateLimitText, rejoinDelayMs, rotationJitterMs } from '@/sync/realtimeChannel';
import { callPresenceSchema, parseCallMessage, type CallMessage, type CallPresencePeer } from '@/sync/wire';

const MAX_EPOCH = 999_999_999;

export const callTopic = (scoreId: string, epoch: number, studentId: string): string => {
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_EPOCH) {
        throw new RangeError('Call topic generation must be an integer from 0 to 999999999');
    }
    return `call:${scoreId}:${epoch}:${studentId}`;
};

export interface CallChannelOptions {
    supabase: TypedSupabaseClient;
    scoreId: string;
    ownerId: string;
    studentId: string;
    self: CallPresencePeer;
    onPeers: (peers: CallPresencePeer[]) => void;
    onMessage?: (message: CallMessage) => void;
}

export class CallChannel {
    private channel: RealtimeChannel | null = null;
    private state: 'idle' | 'connecting' | 'joined' | 'stopped' = 'idle';
    private timer?: ReturnType<typeof setTimeout>;
    private epoch?: number;
    private attempt = 0;
    private self: CallPresencePeer;

    constructor(private readonly options: CallChannelOptions) {
        this.self = options.self;
    }

    private matchesRole(peer: CallPresencePeer): boolean {
        return peer.userId === (peer.role === 'teacher' ? this.options.ownerId : this.options.studentId);
    }

    async start(): Promise<void> {
        const { ownerId, studentId } = this.options;
        if (!features.lessonCall || this.state !== 'idle' || ownerId === studentId || !this.matchesRole(this.self)) {
            return;
        }
        this.state = 'connecting';
        await this.connect();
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

    private async detach(next: 'connecting' | 'stopped'): Promise<void> {
        this.state = next;
        const channel = this.channel;
        if (channel) {
            this.channel = null;
            this.options.onPeers([]);
            await this.options.supabase.removeChannel(channel).catch(() => undefined);
        }
    }

    private async retry(rateLimited: boolean): Promise<void> {
        await this.detach('connecting');
        if (this.state !== 'stopped') {
            this.timer = setTimeout(() => void this.connect(), rejoinDelayMs(this.attempt++, rateLimited));
        }
    }

    private async connect(): Promise<void> {
        const { supabase, scoreId } = this.options;
        const read = await fetchRealtimeTopicEpoch(supabase, scoreId);
        if (this.state === 'stopped') {
            return;
        }
        if (read.status === 'failed') {
            return this.retry(false);
        }
        if (read.status !== 'epoch' || read.epoch > MAX_EPOCH) {
            this.stop();
            return;
        }
        if (this.epoch !== undefined && this.epoch !== read.epoch) {
            this.timer = setTimeout(() => this.open(read.epoch), rotationJitterMs());
        } else {
            this.open(read.epoch);
        }
    }

    private open(epoch: number): void {
        const { supabase, scoreId, studentId, onPeers, onMessage } = this.options;
        this.epoch = epoch;
        const channel = supabase.channel(callTopic(scoreId, epoch, studentId), {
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
            onPeers(peers);
        });
        channel.on('broadcast', { event: '*' }, ({ event, payload }) => {
            if (this.channel === channel && this.state === 'joined' && onMessage) {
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
