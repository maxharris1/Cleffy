import { describe, expect, it } from 'vitest';

import { CALL_LIMITS, callPresenceSchema, parseCallMessage } from '@/sync/wire';

const participants = { ownerId: 'owner', studentId: 'student' };
const sender = { from: participants.ownerId, callId: 'lesson-1' };
const candidate = {
    candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
    usernameFragment: null,
};

describe('parseCallMessage', () => {
    describe.each([
        { event: 'call:offer', valid: { sdp: 'v=0\r\n' }, malformed: { sdp: 123 } },
        { event: 'call:answer', valid: { sdp: 'v=0\r\n' }, malformed: { sdp: '' } },
        { event: 'call:ice', valid: { candidate }, malformed: { candidate: [candidate] } },
        { event: 'call:hangup', valid: { reason: 'left' }, malformed: { reason: 'timeout' } },
        { event: 'call:state', valid: { muted: true, cameraOff: false }, malformed: { muted: 1, cameraOff: false } },
    ])('$event', ({ event, valid, malformed }) => {
        const payload = { ...sender, ...valid };
        const parse = (fields: object) => parseCallMessage(event, fields, participants);

        it('accepts either participant', () => {
            for (const from of [participants.ownerId, participants.studentId]) {
                const message = { ...payload, from };
                expect(parse(message)).toEqual({ event, payload: message });
            }
        });

        it('rejects malformed or extra fields', () => {
            expect(parse({ ...sender, ...malformed })).toBeNull();
            expect(parse({ ...payload, extra: true })).toBeNull();
        });

        it('rejects missing, blank and oversized call IDs', () => {
            expect(parse({ from: sender.from, ...valid })).toBeNull();
            for (const callId of ['', '   ', 'x'.repeat(CALL_LIMITS.maxIdLength + 1)]) {
                expect(parse({ ...payload, callId })).toBeNull();
            }
        });

        it('rejects missing, unexpected and oversized senders', () => {
            expect(parse({ callId: sender.callId, ...valid })).toBeNull();
            expect(parse({ ...payload, from: 'other' })).toBeNull();
            const ownerId = 'x'.repeat(CALL_LIMITS.maxIdLength + 1);
            expect(parseCallMessage(event, { ...payload, from: ownerId }, { ...participants, ownerId })).toBeNull();
        });
    });

    it.each(['ended', 'error'])('accepts a hangup with reason %s', (reason) => {
        expect(parseCallMessage('call:hangup', { ...sender, reason }, participants)).not.toBeNull();
    });

    it.each(['call:offer', 'call:answer'])('bounds the SDP in %s', (event) => {
        const sdp = 'x'.repeat(CALL_LIMITS.maxSdpLength);
        expect(parseCallMessage(event, { ...sender, sdp }, participants)).not.toBeNull();
        expect(parseCallMessage(event, { ...sender, sdp: sdp + 'x' }, participants)).toBeNull();
    });

    it('accepts one bounded ICE candidate or the end marker, never both', () => {
        const line = 'x'.repeat(CALL_LIMITS.maxCandidateLength);
        const parse = (fields: object) => parseCallMessage('call:ice', { ...sender, ...fields }, participants);
        expect(parse({ candidate: { ...candidate, candidate: line } })).not.toBeNull();
        expect(parse({ end: true })).toEqual({ event: 'call:ice', payload: { ...sender, end: true } });
        expect(parse({ end: false })).toBeNull();
        expect(parse({ candidate, end: true })).toBeNull();
        for (const invalid of [
            { candidate: line + 'x' },
            { candidate: '' },
            { sdpMLineIndex: -1 },
            { sdpMid: null, sdpMLineIndex: null },
            { sdpMid: line + 'x' },
            { usernameFragment: line + 'x' },
        ]) {
            expect(parse({ candidate: { ...candidate, ...invalid } })).toBeNull();
        }
    });

    it('rejects unknown events and non-object payloads', () => {
        expect(parseCallMessage('call:other', { ...sender, reason: 'left' }, participants)).toBeNull();
        expect(parseCallMessage('call:state', null, participants)).toBeNull();
    });
});

describe('callPresenceSchema', () => {
    it.each(['teacher', 'student'])('reads %s presence without transport metadata', (role) => {
        const peer = { userId: 'peer', role, inCall: true, muted: false, cameraOff: true };
        expect(callPresenceSchema.parse({ ...peer, presence_ref: 'ref' })).toEqual(peer);
        expect(callPresenceSchema.safeParse({ ...peer, role: 'viewer' }).success).toBe(false);
        expect(callPresenceSchema.safeParse({ ...peer, inCall: 'true' }).success).toBe(false);
    });
});
