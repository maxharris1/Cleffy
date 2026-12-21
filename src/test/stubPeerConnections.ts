import { vi } from 'vitest';

import type {
    PeerConnectionIceEventLike,
    PeerConnectionLike,
    PeerConnectionTrackEventLike,
} from '@/features/call/peerConnection';

class StubPeerConnection implements PeerConnectionLike {
    signalingState: RTCSignalingState = 'stable';
    localDescription: RTCSessionDescriptionInit | null = null;
    remoteDescription: RTCSessionDescriptionInit | null = null;
    iceConnectionState: RTCIceConnectionState = 'new';
    onnegotiationneeded: (() => void) | null = null;
    onicecandidate: ((event: PeerConnectionIceEventLike) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    ontrack: ((event: PeerConnectionTrackEventLike) => void) | null = null;

    replaceTrack = vi.fn(async () => {});
    addTransceiver() {
        return { sender: this };
    }
    async setLocalDescription() {
        this.localDescription = { type: this.remoteDescription ? 'answer' : 'offer', sdp: 'v=0\r\n' };
        this.signalingState = this.remoteDescription ? 'stable' : 'have-local-offer';
    }
    async setRemoteDescription(description: RTCSessionDescriptionInit) {
        this.remoteDescription = description;
    }
    connect() {
        this.iceConnectionState = 'connected';
        this.oniceconnectionstatechange?.();
    }
    async addIceCandidate() {}
    restartIce() {}
    setConfiguration() {}
    async getStats() {
        return new Map<string, unknown>();
    }
    close = vi.fn();
}

export const stubPeerConnections = () => {
    const peers: StubPeerConnection[] = [];
    vi.stubGlobal(
        'RTCPeerConnection',
        class extends StubPeerConnection {
            constructor() {
                super();
                peers.push(this);
            }
        },
    );
    return peers;
};
