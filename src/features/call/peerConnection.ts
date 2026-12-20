import {
    fetchCallIce,
    type CallIceFailureReason,
    type CallIceRequest,
    type CallIceResult,
    type FetchCallIceOptions,
} from '@/features/call/callIceApi';
import type { CallMessage, CallPresencePeer } from '@/sync/wire';

export type CallRole = 'teacher' | 'student';
export type CallFailureReason = CallIceFailureReason | 'connection';
export type CallState =
    | { status: 'idle' | 'starting' | 'ringing' | 'connecting' | 'connected' | 'reconnecting' | 'ended' }
    | { status: 'failed'; reason: CallFailureReason };

export type CallEngineSnapshot = {
    state: CallState;
    remoteStream: MediaStream | null;
    relay: boolean;
};

export type CallPresenceUpdate = Pick<CallPresencePeer, 'inCall' | 'muted' | 'cameraOff'>;

export interface CallSignalingChannel {
    send(message: CallMessage): Promise<boolean>;
    setPresence(presence: CallPresenceUpdate): void;
}

export interface PeerConnectionTransceiverLike {
    readonly sender: {
        replaceTrack(track: MediaStreamTrack | null): Promise<void>;
    };
}

export interface PeerConnectionIceEventLike {
    readonly candidate: RTCIceCandidateInit | null;
}

export interface PeerConnectionTrackEventLike {
    readonly streams: readonly MediaStream[];
    readonly track: MediaStreamTrack;
}

export interface PeerConnectionLike {
    readonly signalingState: RTCSignalingState;
    readonly localDescription: RTCSessionDescriptionInit | null;
    readonly remoteDescription: RTCSessionDescriptionInit | null;
    readonly iceConnectionState: RTCIceConnectionState;
    get onnegotiationneeded(): unknown;
    set onnegotiationneeded(handler: (() => void) | null);
    get onicecandidate(): unknown;
    set onicecandidate(handler: ((event: PeerConnectionIceEventLike) => void) | null);
    get oniceconnectionstatechange(): unknown;
    set oniceconnectionstatechange(handler: (() => void) | null);
    get ontrack(): unknown;
    set ontrack(handler: ((event: PeerConnectionTrackEventLike) => void) | null);
    addTransceiver(trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit): PeerConnectionTransceiverLike;
    setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void>;
    setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
    addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void>;
    restartIce(): void;
    setConfiguration(configuration?: RTCConfiguration): void;
    getStats(): Promise<ReadonlyMap<string, unknown>>;
    close(): void;
}

export type FetchCallIceFn = (request: CallIceRequest, options?: FetchCallIceOptions) => Promise<CallIceResult>;

export interface CallStartOptions {
    signal?: AbortSignal;
}

export interface CallPeerEngineOptions {
    role: CallRole;
    selfId: string;
    scoreId: string;
    studentId: string;
    channel: CallSignalingChannel;
    createPeerConnection?: (configuration: RTCConfiguration) => PeerConnectionLike;
    fetchIce?: FetchCallIceFn;
    onChange?: (snapshot: CallEngineSnapshot) => void;
}

const defaultCreatePeerConnection = (configuration: RTCConfiguration): PeerConnectionLike =>
    new RTCPeerConnection(configuration);

export class CallPeerEngine {
    protected pc: PeerConnectionLike | null = null;
    protected audioTransceiver: PeerConnectionTransceiverLike | null = null;
    protected videoTransceiver: PeerConnectionTransceiverLike | null = null;
    protected iceTtlSeconds: number | null = null;

    private startAbort: AbortController | null = null;
    private state: CallState = { status: 'idle' };
    private remoteStream: MediaStream | null = null;
    private relay = false;

    constructor(private readonly options: CallPeerEngineOptions) {}

    getSnapshot(): CallEngineSnapshot {
        return {
            state: this.state,
            remoteStream: this.remoteStream,
            relay: this.relay,
        };
    }

    async start(options?: CallStartOptions): Promise<void> {
        if (this.options.role !== 'teacher') return;
        await this.begin(options?.signal);
    }

    async join(options?: CallStartOptions): Promise<void> {
        if (this.options.role !== 'student') return;
        await this.begin(options?.signal);
    }

    private transition(state: CallState): void {
        this.state = state;
        this.options.onChange?.(this.getSnapshot());
    }

    private async begin(externalSignal?: AbortSignal): Promise<void> {
        if (this.state.status !== 'idle' && this.state.status !== 'ended' && this.state.status !== 'failed') {
            return;
        }
        if (externalSignal?.aborted) {
            return;
        }

        this.remoteStream = null;
        this.relay = false;
        this.iceTtlSeconds = null;
        this.transition({ status: 'starting' });
        if (externalSignal?.aborted) {
            return;
        }

        const controller = new AbortController();
        this.startAbort = controller;
        const onExternalAbort = () => controller.abort(externalSignal?.reason);
        externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

        const fetchIce = this.options.fetchIce ?? fetchCallIce;
        let ice: CallIceResult;
        try {
            ice = await fetchIce(
                { scoreId: this.options.scoreId, studentId: this.options.studentId },
                { signal: controller.signal },
            );
            if (controller.signal.aborted || this.startAbort !== controller) {
                return;
            }
        } catch (error) {
            if (controller.signal.aborted || this.startAbort !== controller) {
                return;
            }
            this.transition({ status: 'idle' });
            throw error;
        } finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
            if (this.startAbort === controller) {
                this.startAbort = null;
            }
        }

        if (!ice.ok) {
            this.transition({ status: 'failed', reason: ice.reason });
            return;
        }

        const createPeerConnection = this.options.createPeerConnection ?? defaultCreatePeerConnection;
        const pc = createPeerConnection({ iceServers: ice.iceServers });
        this.pc = pc;
        this.audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
        this.videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
        this.iceTtlSeconds = ice.ttlSeconds;
        this.options.channel.setPresence({ inCall: true, muted: true, cameraOff: true });
        this.transition({ status: this.options.role === 'teacher' ? 'ringing' : 'connecting' });
    }
}
