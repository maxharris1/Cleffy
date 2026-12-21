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

export type CallMediaState = Pick<CallPresencePeer, 'muted' | 'cameraOff'>;
export type CallPresenceUpdate = Pick<CallPresencePeer, 'inCall' | 'muted' | 'cameraOff'>;

const IDLE_PRESENCE: CallPresenceUpdate = { inCall: false, muted: true, cameraOff: true };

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
    createMediaStream?: () => MediaStream;
    fetchIce?: FetchCallIceFn;
    onChange?: (snapshot: CallEngineSnapshot) => void;
}

type WireIceCandidate = {
    candidate: string;
    sdpMid?: string;
    sdpMLineIndex?: number;
    usernameFragment?: string;
};

type WireIcePayload = { end: true } | { candidate: WireIceCandidate };

type DescriptionMessage = Extract<CallMessage, { event: 'call:offer' | 'call:answer' }>;
type DescriptionEvent = DescriptionMessage['event'];
type HangupReason = Extract<CallMessage, { event: 'call:hangup' }>['payload']['reason'];

const DESCRIPTION_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000] as const;
const ICE_DISCONNECTED_RESTART_DELAY_MS = 3_000;
const ICE_RECOVERY_TIMEOUT_MS = 30_000;
const ICE_REFRESH_LEAD_MS = 60_000;
const ICE_REFRESH_RETRY_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const iceRefreshDelayMs = (ttlSeconds: number): number => {
    const ttlMs = ttlSeconds * 1000;
    return Math.min(MAX_TIMER_DELAY_MS, ttlMs - Math.min(ICE_REFRESH_LEAD_MS, ttlMs / 2));
};

const hasText = (value: string | null | undefined): value is string => typeof value === 'string' && /\S/.test(value);

const toWireIceCandidate = (candidate: RTCIceCandidateInit | null): WireIcePayload | null => {
    if (!candidate || !hasText(candidate.candidate)) {
        return { end: true };
    }
    const sdpMid = hasText(candidate.sdpMid) ? candidate.sdpMid : undefined;
    const sdpMLineIndex =
        typeof candidate.sdpMLineIndex === 'number' &&
        Number.isInteger(candidate.sdpMLineIndex) &&
        candidate.sdpMLineIndex >= 0 &&
        candidate.sdpMLineIndex <= 65535
            ? candidate.sdpMLineIndex
            : undefined;
    if (sdpMid === undefined && sdpMLineIndex === undefined) {
        return null;
    }
    const wireCandidate: WireIceCandidate = { candidate: candidate.candidate };
    if (sdpMid !== undefined) {
        wireCandidate.sdpMid = sdpMid;
    }
    if (sdpMLineIndex !== undefined) {
        wireCandidate.sdpMLineIndex = sdpMLineIndex;
    }
    if (hasText(candidate.usernameFragment)) {
        wireCandidate.usernameFragment = candidate.usernameFragment;
    }
    return { candidate: wireCandidate };
};

const defaultCreatePeerConnection = (configuration: RTCConfiguration): PeerConnectionLike =>
    new RTCPeerConnection(configuration);

const defaultCreateMediaStream = (): MediaStream => new MediaStream();

const createRelease = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

const stopTracks = (tracks: readonly MediaStreamTrack[]): void => {
    for (const track of tracks) {
        track.stop();
    }
};

const closePeerConnection = (pc: PeerConnectionLike): void => {
    pc.onnegotiationneeded = null;
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.ontrack = null;
    pc.close();
};

type StatsRecord = Record<string, unknown>;

const isStatsRecord = (value: unknown): value is StatsRecord => typeof value === 'object' && value !== null;

const isRelayCandidate = (report: ReadonlyMap<string, unknown>, candidateId: unknown): boolean => {
    if (typeof candidateId !== 'string' || candidateId.length === 0) {
        return false;
    }
    const candidate = report.get(candidateId);
    return isStatsRecord(candidate) && candidate.candidateType === 'relay';
};

const pairUsesRelay = (report: ReadonlyMap<string, unknown>, pair: StatsRecord): boolean =>
    isRelayCandidate(report, pair.localCandidateId) || isRelayCandidate(report, pair.remoteCandidateId);

const detectRelay = (report: ReadonlyMap<string, unknown>): boolean => {
    const transportPairs: StatsRecord[] = [];
    const selectedPairs: StatsRecord[] = [];
    const nominatedPairs: StatsRecord[] = [];

    for (const entry of report.values()) {
        if (!isStatsRecord(entry)) {
            continue;
        }
        if (entry.type === 'transport' && typeof entry.selectedCandidatePairId === 'string') {
            const pair = report.get(entry.selectedCandidatePairId);
            if (isStatsRecord(pair) && pair.type === 'candidate-pair') {
                transportPairs.push(pair);
            }
        } else if (entry.type === 'candidate-pair') {
            if (entry.selected === true) {
                selectedPairs.push(entry);
            } else if (entry.nominated === true && entry.state === 'succeeded') {
                nominatedPairs.push(entry);
            }
        }
    }

    const activePairs =
        transportPairs.length > 0 ? transportPairs : selectedPairs.length > 0 ? selectedPairs : nominatedPairs;
    return activePairs.some((pair) => pairUsesRelay(report, pair));
};

export class CallPeerEngine {
    protected pc: PeerConnectionLike | null = null;
    protected audioTransceiver: PeerConnectionTransceiverLike | null = null;
    protected videoTransceiver: PeerConnectionTransceiverLike | null = null;
    protected callId: string | null = null;

    private readonly polite: boolean;
    private startAbort: AbortController | null = null;
    private state: CallState = { status: 'idle' };
    private presence = IDLE_PRESENCE;
    private remoteStream: MediaStream | null = null;
    private ownedRemoteStream: MediaStream | null = null;
    private relay = false;
    private makingOffer = false;
    private ignoreOffer = false;
    private isSettingRemoteAnswerPending = false;
    private pendingCandidates: (RTCIceCandidateInit | null)[] = [];
    private signalQueue: Promise<void> = Promise.resolve();
    private sendRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private sendRetryToken = 0;
    private recoveryGraceTimer: ReturnType<typeof setTimeout> | null = null;
    private recoveryDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
    private iceRestartedInEpisode = false;
    private localTracks: readonly MediaStreamTrack[] = [];
    private localAudioTrack: MediaStreamTrack | null = null;
    private localVideoTrack: MediaStreamTrack | null = null;
    private localEpoch = 0;
    private localStreamQueue: Promise<void> = Promise.resolve();
    private pendingLocalTracks = new Set<readonly MediaStreamTrack[]>();
    private releaseLocal = createRelease();
    private releasePeer = createRelease();
    private hungUp: { reason: HangupReason; callId: string | null } | null = null;
    private iceServers: RTCIceServer[] = [];
    private iceServersRelay = false;
    private iceRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private iceRefreshAbort: AbortController | null = null;

    constructor(private readonly options: CallPeerEngineOptions) {
        this.polite = options.role === 'student';
    }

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

    setMediaState({ muted, cameraOff }: CallMediaState): void {
        if (muted === this.presence.muted && cameraOff === this.presence.cameraOff) return;
        this.presence = { inCall: this.presence.inCall, muted, cameraOff };
        if (this.presence.inCall) this.options.channel.setPresence(this.presence);
    }

    setLocalStream(stream: MediaStream | null): Promise<void> {
        const tracks = stream?.getTracks() ?? [];
        const audio = stream?.getAudioTracks()[0] ?? null;
        const video = stream?.getVideoTracks()[0] ?? null;
        const epoch = this.localEpoch;
        this.pendingLocalTracks.add(tracks);
        const run = this.localStreamQueue
            .then(() => this.switchLocalTracks(epoch, tracks, audio, video))
            .finally(() => this.pendingLocalTracks.delete(tracks));
        this.localStreamQueue = run.catch(() => undefined);
        return run;
    }

    leave(): void {
        this.hangUp('left');
    }

    end(): void {
        if (this.options.role !== 'teacher') return;
        this.hangUp('ended');
    }

    handleMessage(msg: CallMessage): Promise<void> {
        const run = this.signalQueue.then(() => this.processMessage(msg));
        this.signalQueue = run.catch(() => undefined);
        return run;
    }

    private isTerminal(): boolean {
        return this.state.status === 'ended' || this.state.status === 'failed';
    }

    private isExpectedSender(from: string): boolean {
        if (from === this.options.selfId) {
            return false;
        }
        return this.options.role === 'teacher' ? from === this.options.studentId : from !== this.options.studentId;
    }

    private emitChange(): void {
        this.options.onChange?.(this.getSnapshot());
    }

    private transition(state: CallState): void {
        this.state = state;
        this.emitChange();
    }

    private attachPeerConnection(pc: PeerConnectionLike): void {
        pc.onnegotiationneeded = () => {
            void this.handleNegotiationNeeded(pc);
        };
        pc.onicecandidate = (event) => {
            if (this.pc !== pc || !this.callId || this.isTerminal()) {
                return;
            }
            const normalized = toWireIceCandidate(event.candidate);
            if (!normalized) {
                return;
            }
            void this.options.channel
                .send({
                    event: 'call:ice',
                    payload: { from: this.options.selfId, callId: this.callId, ...normalized },
                })
                .catch(() => undefined);
        };
        pc.oniceconnectionstatechange = () => {
            this.handleIceConnectionStateChange(pc);
        };
        pc.ontrack = (event) => {
            this.handleTrack(pc, event);
        };
    }

    private handleTrack(pc: PeerConnectionLike, event: PeerConnectionTrackEventLike): void {
        if (this.pc !== pc || this.isTerminal()) {
            return;
        }
        const incomingStream = event.streams[0];
        if (incomingStream) {
            if (this.remoteStream === incomingStream) {
                return;
            }
            this.remoteStream = incomingStream;
            this.emitChange();
            return;
        }
        if (!this.ownedRemoteStream) {
            const createMediaStream = this.options.createMediaStream ?? defaultCreateMediaStream;
            this.ownedRemoteStream = createMediaStream();
        }
        this.ownedRemoteStream.addTrack(event.track);
        this.remoteStream = this.ownedRemoteStream;
        this.emitChange();
    }

    private handleIceConnectionStateChange(pc: PeerConnectionLike): void {
        if (this.pc !== pc || this.isTerminal()) {
            return;
        }
        const { status } = this.state;
        const ice = pc.iceConnectionState;
        if (ice === 'connected' || ice === 'completed') {
            if (status === 'connecting' || status === 'reconnecting') {
                this.clearRecoveryState();
                this.transition({ status: 'connected' });
                void this.refreshRelay(pc);
            }
        } else if (ice === 'disconnected' || ice === 'failed') {
            if (status === 'connected' || status === 'reconnecting' || (status === 'connecting' && ice === 'failed')) {
                this.beginRecovery(pc, ice === 'failed');
            }
        }
    }

    private beginRecovery(pc: PeerConnectionLike, immediateRestart: boolean): void {
        if (this.recoveryDeadlineTimer === null) {
            this.recoveryDeadlineTimer = setTimeout(() => {
                if (this.state.status === 'reconnecting') {
                    this.failConnection(pc);
                }
            }, ICE_RECOVERY_TIMEOUT_MS);
            this.transition({ status: 'reconnecting' });
        }
        if (this.pc !== pc || this.state.status !== 'reconnecting' || this.iceRestartedInEpisode) {
            return;
        }
        if (immediateRestart) {
            this.triggerIceRestart(pc);
        } else if (this.recoveryGraceTimer === null) {
            this.recoveryGraceTimer = setTimeout(() => {
                if (this.pc === pc && this.state.status === 'reconnecting') {
                    this.triggerIceRestart(pc);
                }
            }, ICE_DISCONNECTED_RESTART_DELAY_MS);
        }
    }

    private triggerIceRestart(pc: PeerConnectionLike): void {
        this.clearRecoveryGrace();
        this.iceRestartedInEpisode = true;
        pc.restartIce();
    }

    private clearRecoveryGrace(): void {
        if (this.recoveryGraceTimer !== null) {
            clearTimeout(this.recoveryGraceTimer);
            this.recoveryGraceTimer = null;
        }
    }

    private clearRecoveryState(): void {
        this.clearRecoveryGrace();
        if (this.recoveryDeadlineTimer !== null) {
            clearTimeout(this.recoveryDeadlineTimer);
            this.recoveryDeadlineTimer = null;
        }
        this.iceRestartedInEpisode = false;
    }

    private async refreshRelay(pc: PeerConnectionLike): Promise<void> {
        if (this.relay || this.pc !== pc || this.state.status !== 'connected') {
            return;
        }
        let report: ReadonlyMap<string, unknown>;
        try {
            report = await pc.getStats();
        } catch {
            return;
        }
        if (this.relay || this.pc !== pc || this.state.status !== 'connected') {
            return;
        }
        if (detectRelay(report)) {
            this.relay = true;
            this.emitChange();
        }
    }

    private async handleNegotiationNeeded(pc: PeerConnectionLike): Promise<void> {
        const callId = this.callId;
        if (this.pc !== pc || !callId || this.isTerminal() || this.makingOffer) {
            return;
        }
        this.makingOffer = true;
        try {
            await pc.setLocalDescription();
            if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
                return;
            }
            const description = pc.localDescription;
            if (description?.type !== 'offer' || !hasText(description.sdp)) {
                if (!pc.remoteDescription) {
                    this.failConnection(pc);
                }
                return;
            }
            await this.sendDescription(pc, callId, 'call:offer');
        } catch {
            if (!pc.remoteDescription) {
                this.failConnection(pc);
            }
            return;
        } finally {
            if (this.pc === pc) {
                this.makingOffer = false;
            }
        }
    }

    private async processMessage(msg: CallMessage): Promise<void> {
        const pc = this.pc;
        if (!this.isExpectedSender(msg.payload.from)) {
            return;
        }
        if (!pc || this.isTerminal()) {
            this.repeatHangup(msg);
            return;
        }
        if (msg.event === 'call:state') {
            return;
        }

        if (this.callId === null) {
            if (this.options.role !== 'teacher' || this.state.status !== 'ringing' || msg.event !== 'call:offer') {
                return;
            }
            this.callId = msg.payload.callId;
            this.transition({ status: 'connecting' });
            if (this.pc !== pc || this.isTerminal()) {
                return;
            }
        } else if (msg.payload.callId !== this.callId) {
            return;
        }

        if (msg.event === 'call:hangup') {
            if (this.options.role === 'teacher' && msg.payload.reason !== 'ended') {
                this.rearm(pc);
            } else {
                this.closeCall(pc, { status: 'ended' });
                this.releaseLocalStream();
            }
            return;
        }

        if (msg.event === 'call:ice') {
            const candidate: RTCIceCandidateInit | null = 'end' in msg.payload ? null : msg.payload.candidate;
            if (!pc.remoteDescription) {
                if (!this.ignoreOffer) {
                    this.pendingCandidates.push(candidate);
                }
                return;
            }
            await this.applyIceCandidate(pc, candidate);
            return;
        }

        await this.handleDescription(pc, this.callId, msg.event === 'call:offer' ? 'offer' : 'answer', msg.payload.sdp);
    }

    private async handleDescription(
        pc: PeerConnectionLike,
        callId: string,
        type: 'offer' | 'answer',
        sdp: string,
    ): Promise<void> {
        const readyForOffer =
            !this.makingOffer && (pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
        const offerCollision = type === 'offer' && !readyForOffer;
        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) {
            return;
        }

        this.isSettingRemoteAnswerPending = type === 'answer';
        try {
            await pc.setRemoteDescription({ type, sdp });
        } finally {
            this.isSettingRemoteAnswerPending = false;
        }

        if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
            return;
        }

        this.clearSendRetry();

        const queued = this.pendingCandidates.splice(0);
        for (const candidate of queued) {
            if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
                return;
            }
            try {
                await this.applyIceCandidate(pc, candidate);
            } catch {
                continue;
            }
        }

        if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
            return;
        }

        if (type === 'offer') {
            await pc.setLocalDescription();
            if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
                return;
            }
            const description = pc.localDescription;
            if (description?.type === 'answer' && hasText(description.sdp)) {
                await this.sendDescription(pc, callId, 'call:answer');
            }
        }
    }

    private clearSendRetry(): void {
        this.sendRetryToken += 1;
        if (this.sendRetryTimer !== null) {
            clearTimeout(this.sendRetryTimer);
            this.sendRetryTimer = null;
        }
    }

    private buildPendingDescriptionMessage(
        pc: PeerConnectionLike,
        callId: string,
        event: DescriptionEvent,
    ): DescriptionMessage | null {
        if (this.pc !== pc || this.callId !== callId || this.isTerminal()) {
            return null;
        }
        const expectedType = event === 'call:offer' ? 'offer' : 'answer';
        const expectedSignalingState = event === 'call:offer' ? 'have-local-offer' : 'stable';
        if (pc.signalingState !== expectedSignalingState) {
            return null;
        }
        const description = pc.localDescription;
        if (description?.type !== expectedType || !hasText(description.sdp)) {
            return null;
        }
        return {
            event,
            payload: { from: this.options.selfId, callId, sdp: description.sdp },
        };
    }

    private resolvePendingDescription(
        pc: PeerConnectionLike,
        callId: string,
        event: DescriptionEvent,
        token: number,
    ): DescriptionMessage | null {
        if (token !== this.sendRetryToken) {
            return null;
        }
        const message = this.buildPendingDescriptionMessage(pc, callId, event);
        if (!message) {
            if (
                this.callId === callId &&
                event === 'call:offer' &&
                !pc.remoteDescription &&
                !this.isSettingRemoteAnswerPending
            ) {
                this.failConnection(pc);
            }
            return null;
        }
        return message;
    }

    private async trySend(message: CallMessage): Promise<boolean> {
        try {
            return await this.options.channel.send(message);
        } catch {
            return false;
        }
    }

    private async sendDescription(pc: PeerConnectionLike, callId: string, event: DescriptionEvent): Promise<void> {
        this.clearSendRetry();
        const token = this.sendRetryToken;
        const message = this.resolvePendingDescription(pc, callId, event, token);
        if (!message) {
            return;
        }
        if (await this.trySend(message)) {
            return;
        }
        if (!this.resolvePendingDescription(pc, callId, event, token)) {
            return;
        }
        this.scheduleDescriptionRetry(pc, callId, event, token, 0);
    }

    private scheduleDescriptionRetry(
        pc: PeerConnectionLike,
        callId: string,
        event: DescriptionEvent,
        token: number,
        attempt: number,
    ): void {
        const delay = DESCRIPTION_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
            this.failConnection(pc);
            return;
        }
        this.sendRetryTimer = setTimeout(() => {
            this.sendRetryTimer = null;
            void this.retryDescriptionSend(pc, callId, event, token, attempt);
        }, delay);
    }

    private async retryDescriptionSend(
        pc: PeerConnectionLike,
        callId: string,
        event: DescriptionEvent,
        token: number,
        attempt: number,
    ): Promise<void> {
        const message = this.resolvePendingDescription(pc, callId, event, token);
        if (!message) {
            return;
        }
        if (await this.trySend(message)) {
            return;
        }
        if (!this.resolvePendingDescription(pc, callId, event, token)) {
            return;
        }
        this.scheduleDescriptionRetry(pc, callId, event, token, attempt + 1);
    }

    private scheduleIceRefresh(delayMs: number): void {
        this.iceRefreshTimer = setTimeout(() => {
            this.iceRefreshTimer = null;
            void this.refreshIce();
        }, delayMs);
    }

    private async refreshIce(): Promise<void> {
        const controller = new AbortController();
        this.iceRefreshAbort = controller;
        const fetchIce = this.options.fetchIce ?? fetchCallIce;
        let ice: CallIceResult | null;
        try {
            ice = await fetchIce(
                { scoreId: this.options.scoreId, studentId: this.options.studentId },
                { signal: controller.signal },
            );
        } catch {
            ice = null;
        }
        const pc = this.pc;
        if (controller.signal.aborted || !pc || this.isTerminal()) {
            return;
        }
        this.iceRefreshAbort = null;
        if (ice && !ice.ok) {
            return;
        }
        const dropsTurn = ice !== null && this.iceServersRelay && !ice.relay;
        if (!ice || dropsTurn) {
            this.scheduleIceRefresh(ICE_REFRESH_RETRY_MS);
            return;
        }
        try {
            pc.setConfiguration({ iceServers: ice.iceServers });
        } catch {
            this.scheduleIceRefresh(ICE_REFRESH_RETRY_MS);
            return;
        }
        this.iceServers = ice.iceServers;
        this.iceServersRelay = ice.relay;
        this.scheduleIceRefresh(iceRefreshDelayMs(ice.ttlSeconds));
    }

    private clearIceRefresh(): void {
        if (this.iceRefreshTimer !== null) {
            clearTimeout(this.iceRefreshTimer);
            this.iceRefreshTimer = null;
        }
        this.iceRefreshAbort?.abort();
        this.iceRefreshAbort = null;
    }

    private resetPeerState(): void {
        this.clearPeerState();
        this.clearIceRefresh();
        this.iceServersRelay = false;
    }

    private clearPeerState(): void {
        this.clearSendRetry();
        this.clearRecoveryState();
        this.pc = null;
        this.audioTransceiver = null;
        this.videoTransceiver = null;
        this.remoteStream = null;
        this.ownedRemoteStream = null;
        this.relay = false;
        this.callId = null;
        this.makingOffer = false;
        this.ignoreOffer = false;
        this.isSettingRemoteAnswerPending = false;
        this.pendingCandidates = [];
    }

    private failConnection(pc: PeerConnectionLike): void {
        if (this.pc !== pc || this.isTerminal()) {
            return;
        }
        this.closeCall(pc, { status: 'failed', reason: 'connection' });
    }

    private closeCall(pc: PeerConnectionLike | null, state: CallState): void {
        this.resetPeerState();
        if (pc) {
            this.closePeer(pc);
        }
        this.presence = IDLE_PRESENCE;
        this.options.channel.setPresence(this.presence);
        this.transition(state);
    }

    private hangUp(reason: HangupReason): void {
        this.startAbort?.abort();
        this.startAbort = null;
        const { status } = this.state;
        if (status !== 'idle' && !this.isTerminal()) {
            this.hungUp = { reason, callId: this.callId };
            if (this.callId) {
                void this.options.channel
                    .send({
                        event: 'call:hangup',
                        payload: { from: this.options.selfId, callId: this.callId, reason },
                    })
                    .catch(() => undefined);
            }
            this.closeCall(this.pc, { status: 'ended' });
        } else {
            this.presence = IDLE_PRESENCE;
        }
        this.releaseLocalStream();
    }

    private repeatHangup(msg: CallMessage): void {
        const hungUp = this.hungUp;
        if (
            !hungUp ||
            this.state.status !== 'ended' ||
            msg.event === 'call:hangup' ||
            msg.payload.callId === hungUp.callId
        ) {
            return;
        }
        hungUp.callId = msg.payload.callId;
        void this.trySend({
            event: 'call:hangup',
            payload: { from: this.options.selfId, callId: msg.payload.callId, reason: hungUp.reason },
        });
    }

    private rearm(pc: PeerConnectionLike): void {
        this.clearPeerState();
        this.closePeer(pc);
        this.openPeerConnection();
        this.transition({ status: 'ringing' });
    }

    private closePeer(pc: PeerConnectionLike): void {
        closePeerConnection(pc);
        this.releasePeer.resolve();
        this.releasePeer = createRelease();
    }

    private openPeerConnection(): void {
        const createPeerConnection = this.options.createPeerConnection ?? defaultCreatePeerConnection;
        const pc = createPeerConnection({ iceServers: this.iceServers });
        this.callId = this.options.role === 'student' ? crypto.randomUUID() : null;
        this.pc = pc;
        this.attachPeerConnection(pc);
        this.audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
        this.videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
        if (this.localAudioTrack || this.localVideoTrack) {
            void this.applyLocalTracks().catch(() => undefined);
        }
    }

    private async applyLocalTracks(): Promise<void> {
        await Promise.all([
            this.audioTransceiver?.sender.replaceTrack(this.localAudioTrack),
            this.videoTransceiver?.sender.replaceTrack(this.localVideoTrack),
        ]);
    }

    private async switchLocalTracks(
        epoch: number,
        tracks: readonly MediaStreamTrack[],
        audio: MediaStreamTrack | null,
        video: MediaStreamTrack | null,
    ): Promise<void> {
        if (epoch !== this.localEpoch) {
            return;
        }
        const audioTransceiver = this.audioTransceiver;
        const videoTransceiver = this.videoTransceiver;
        const released = this.releaseLocal.promise;
        const peerClosed = this.releasePeer.promise.then(() => 'closed' as const);
        const results = await Promise.race([
            Promise.allSettled([
                audioTransceiver?.sender.replaceTrack(audio),
                videoTransceiver?.sender.replaceTrack(video),
            ]),
            released,
            peerClosed,
        ]);
        if (!results || epoch !== this.localEpoch) {
            return;
        }
        const failure = results === 'closed' ? undefined : results.find((result) => result.status === 'rejected');
        if (failure) {
            await Promise.race([
                Promise.allSettled([
                    audioTransceiver?.sender.replaceTrack(this.localAudioTrack),
                    videoTransceiver?.sender.replaceTrack(this.localVideoTrack),
                ]),
                released,
                peerClosed,
            ]);
            throw failure.reason;
        }
        const kept = new Set(tracks);
        const replaced = this.localTracks.filter((track) => !kept.has(track));
        this.localTracks = tracks;
        this.localAudioTrack = audio;
        this.localVideoTrack = video;
        stopTracks(replaced);
        if (this.audioTransceiver !== audioTransceiver || this.videoTransceiver !== videoTransceiver) {
            void this.applyLocalTracks().catch(() => undefined);
        }
    }

    private releaseLocalStream(): void {
        this.localEpoch += 1;
        this.releaseLocal.resolve();
        this.releaseLocal = createRelease();
        stopTracks(this.localTracks);
        for (const tracks of this.pendingLocalTracks) {
            stopTracks(tracks);
        }
        this.pendingLocalTracks.clear();
        this.localTracks = [];
        this.localAudioTrack = null;
        this.localVideoTrack = null;
    }

    private async applyIceCandidate(pc: PeerConnectionLike, candidate: RTCIceCandidateInit | null): Promise<void> {
        try {
            await pc.addIceCandidate(candidate);
        } catch (error) {
            if (!this.ignoreOffer) {
                throw error;
            }
        }
    }

    private async begin(externalSignal?: AbortSignal): Promise<void> {
        if (this.state.status !== 'idle' && this.state.status !== 'ended' && this.state.status !== 'failed') {
            return;
        }
        if (externalSignal?.aborted) {
            return;
        }

        this.resetPeerState();
        this.hungUp = null;
        this.signalQueue = Promise.resolve();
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

        this.iceServers = ice.iceServers;
        this.iceServersRelay = ice.relay;
        this.openPeerConnection();
        this.scheduleIceRefresh(iceRefreshDelayMs(ice.ttlSeconds));
        this.presence = { ...this.presence, inCall: true };
        this.options.channel.setPresence(this.presence);
        this.transition({ status: this.options.role === 'teacher' ? 'ringing' : 'connecting' });
    }
}
