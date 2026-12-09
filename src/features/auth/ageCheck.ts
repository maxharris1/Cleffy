export interface Attest16Gate {
    method: 'attest_16';
    at: string;
    v: 1;
}

export const attest16Gate = (now: Date = new Date()): Attest16Gate => ({
    method: 'attest_16',
    at: now.toISOString(),
    v: 1,
});

/** The server accepts this gate only for anonymous editor-link guests. */
export interface LinkGuestGate {
    source: 'link_guest';
    v: 2;
}

export const LINK_GUEST_GATE: LinkGuestGate = { source: 'link_guest', v: 2 };
