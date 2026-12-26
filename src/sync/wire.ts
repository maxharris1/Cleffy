import { z } from '@/lib/zod';
import type { AnnotationRow } from '@/types/database';

/**
 * Wire contracts for the per-document realtime channel (plan §realtime).
 * Everything arriving off the network is validated here before it touches
 * the stores — a malformed or malicious payload degrades to a warn, never
 * a crash.
 */

/**
 * Bounds on one live-ink message. A peer's websocket is not trusted: without
 * these a single broadcast could carry millions of points or a megabyte id.
 * The sender's largest batch is a pen-up flush of 1500 points
 * (PEN_UP_MAX_POINTS in realtimeChannel.ts), well inside `maxBatchPoints`.
 * remoteInkBuffers.ts bounds what accumulates across batches.
 */
export const INK_LIMITS = {
    /** Points (x, y, p triples) in one batch. */
    maxBatchPoints: 2048,
    /** Points one live stroke may accumulate across its batches. */
    maxStrokePoints: 10_000,
    /** strokeId / userId length; both are UUIDs (36 characters) in practice. */
    maxIdLength: 64,
    /** A CSS colour string. */
    maxColorLength: 64,
} as const;

/** Live in-progress ink: streamed point batches, never persisted. */
export const inkProgressSchema = z.object({
    strokeId: z.string().min(1).max(INK_LIMITS.maxIdLength),
    userId: z.string().min(1).max(INK_LIMITS.maxIdLength),
    page: z.number().int().nonnegative(),
    kind: z.enum(['stroke', 'highlight']),
    color: z.string().min(1).max(INK_LIMITS.maxColorLength),
    /** Base width / page width. */
    w: z.number().positive(),
    /** Flat [x,y,p,…] batch to APPEND to the stroke. */
    pts: z.array(z.number()).max(INK_LIMITS.maxBatchPoints * 3),
    /** Present on the final batch. */
    done: z.literal(true).optional(),
    /** Present when the stroke was abandoned (pointercancel). */
    cancel: z.literal(true).optional(),
    /** The lesson page the stroke is on; absent for score ink. */
    lessonPageId: z.string().uuid().optional(),
});

export type InkProgressMsg = z.infer<typeof inkProgressSchema>;

export const INK_PROGRESS_EVENT = 'ink:progress';

export const CALL_LIMITS = {
    maxIdLength: 64,
    maxSdpLength: 64 * 1024,
    maxCandidateLength: 1024,
    maxUsernameFragmentLength: 256,
    maxNameLength: 80,
} as const;

const callText = (maxLength: number) => z.string().max(maxLength).regex(/\S/);
const callIdSchema = callText(CALL_LIMITS.maxIdLength);
const callSender = { from: callIdSchema, callId: callIdSchema };
const callState = { muted: z.boolean(), cameraOff: z.boolean() };
const sessionDescriptionSchema = z.strictObject({
    ...callSender,
    sdp: callText(CALL_LIMITS.maxSdpLength),
});
const iceCandidateSchema = z
    .strictObject({
        candidate: callText(CALL_LIMITS.maxCandidateLength),
        sdpMid: callIdSchema.nullish(),
        sdpMLineIndex: z.number().int().min(0).max(65535).nullish(),
        usernameFragment: callText(CALL_LIMITS.maxUsernameFragmentLength).nullish(),
    })
    .refine(({ sdpMid, sdpMLineIndex }) => sdpMid != null || sdpMLineIndex != null);

export const callMessageSchema = z.discriminatedUnion('event', [
    z.object({ event: z.literal('call:offer'), payload: sessionDescriptionSchema }),
    z.object({ event: z.literal('call:answer'), payload: sessionDescriptionSchema }),
    z.object({
        event: z.literal('call:ice'),
        payload: z.union([
            z.strictObject({ ...callSender, candidate: iceCandidateSchema }),
            z.strictObject({ ...callSender, end: z.literal(true) }),
        ]),
    }),
    z.object({
        event: z.literal('call:hangup'),
        payload: z.strictObject({ ...callSender, reason: z.enum(['left', 'ended', 'error']) }),
    }),
    z.object({ event: z.literal('call:state'), payload: z.strictObject({ ...callSender, ...callState }) }),
]);

export type CallMessage = z.infer<typeof callMessageSchema>;

export const parseCallMessage = (
    event: string,
    payload: unknown,
    { ownerId, studentId }: { ownerId: string; studentId: string },
): CallMessage | null => {
    const parsed = callMessageSchema.safeParse({ event, payload });
    if (!parsed.success) {
        return null;
    }
    const { from } = parsed.data.payload;
    return from === ownerId || from === studentId ? parsed.data : null;
};

export const CALL_VIEWING_EVENT = 'call:viewing';

export const CALL_VIEWING_TITLE_MAX = 200;

/** What the teacher has open: ids and a title only, never marks or score content. */
const callViewingPayloadSchema = z.strictObject({
    from: callIdSchema,
    documentId: callIdSchema.nullable(),
    lessonPageId: callIdSchema.optional(),
    title: callText(CALL_VIEWING_TITLE_MAX).optional(),
});

export type CallViewing = z.infer<typeof callViewingPayloadSchema>;

export const parseViewingMessage = (
    event: string,
    payload: unknown,
    { ownerId }: { ownerId: string },
): CallViewing | null => {
    if (event !== CALL_VIEWING_EVENT) {
        return null;
    }
    const parsed = callViewingPayloadSchema.safeParse(payload);
    return parsed.success && parsed.data.from === ownerId ? parsed.data : null;
};

export const callPresenceSchema = z.object({
    userId: callIdSchema,
    role: z.enum(['teacher', 'student']),
    inCall: z.boolean(),
    ...callState,
    name: callText(CALL_LIMITS.maxNameLength).optional(),
});

export type CallPresencePeer = z.infer<typeof callPresenceSchema>;

/**
 * documents-row change fanned out by the documents_broadcast trigger
 * (fires only when content_rev changes — i.e. the PDF bytes were replaced).
 */
const documentChangeSchema = z.object({
    table: z.literal('documents'),
    record: z.object({ id: z.string().min(1), content_rev: z.number().int().nonnegative() }),
});

export const parseDocumentChange = (payload: unknown): { id: string; content_rev: number } | null => {
    const parsed = documentChangeSchema.safeParse(payload);
    return parsed.success ? parsed.data.record : null;
};

// Provenance flags (`src` smart-import, `sf` suggested fingering, `hw`
// converted handwriting) and prose style (`font`, `bold`, `italic`) MUST be
// declared here: zod strips unknown keys, so omitting one would silently
// diverge peer payloads from the writer's.
const strokePayloadSchema = z.object({
    pts: z.array(z.number()),
    w: z.number().positive(),
    sp: z.literal(1).optional(),
    src: z.literal(1).optional(),
});

const textPayloadSchema = z.object({
    x: z.number(),
    y: z.number(),
    text: z.string(),
    size: z.number().positive(),
    src: z.literal(1).optional(),
    sf: z.literal(1).optional(),
    hw: z.literal(1).optional(),
    font: z.enum(['sans', 'serif']).optional(),
    bold: z.literal(1).optional(),
    italic: z.union([z.literal(0), z.literal(1)]).optional(),
});

/** Envelope produced by realtime.broadcast_changes() for annotation writes. */
const annotationRowSchema = z.object({
    id: z.string().min(1),
    document_id: z.string().min(1),
    page: z.number().int().nonnegative(),
    kind: z.enum(['stroke', 'highlight', 'text']),
    color: z.string(),
    payload: z.union([strokePayloadSchema, textPayloadSchema]),
    // Null after the author deleted their account; the mark itself stays.
    created_by: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    deleted_at: z.string().nullable(),
    seq: z.number(),
    lesson_page_id: z.string().nullable().default(null),
});

export const dbChangeSchema = z.object({
    operation: z.enum(['INSERT', 'UPDATE', 'DELETE']),
    schema: z.string(),
    table: z.string(),
    record: annotationRowSchema,
    old_record: annotationRowSchema.nullable().optional(),
});

/** Parse a broadcast_changes payload; null (with a warning) on mismatch. */
export const parseDbChange = (payload: unknown): AnnotationRow | null => {
    const parsed = dbChangeSchema.safeParse(payload);
    if (!parsed.success) {
        console.warn('Ignoring malformed annotation broadcast', parsed.error.issues[0]?.message);
        return null;
    }
    return parsed.data.record;
};

export const parseInkProgress = (payload: unknown): InkProgressMsg | null => {
    const parsed = inkProgressSchema.safeParse(payload);
    if (!parsed.success) {
        console.warn('Ignoring malformed ink broadcast', parsed.error.issues[0]?.message);
        return null;
    }
    return parsed.data;
};

/** Trimmed score_analyses lifecycle fan-out (never includes score jsonb). */
export const SCORE_ANALYSIS_EVENT = 'score_analysis';

const scoreAnalysisBroadcastSchema = z.object({
    table: z.literal('score_analyses'),
    document_id: z.string().min(1),
    status: z.enum(['pending', 'processing', 'ready', 'failed']),
    error: z.string().nullable().optional(),
    progress: z.number().nullable().optional(),
    updated_at: z.string(),
});

export type ScoreAnalysisBroadcast = z.infer<typeof scoreAnalysisBroadcastSchema>;

export const parseScoreAnalysisBroadcast = (payload: unknown): ScoreAnalysisBroadcast | null => {
    const parsed = scoreAnalysisBroadcastSchema.safeParse(payload);
    if (!parsed.success) {
        console.warn('Ignoring malformed score_analysis broadcast', parsed.error.issues[0]?.message);
        return null;
    }
    return parsed.data;
};

/**
 * A member's role changed or their membership ended (document_members_broadcast
 * trigger). `role` null means removed. Treated as a hint only: the receiver
 * re-reads its own role over PostgREST rather than trusting the payload.
 */
export const MEMBERSHIP_EVENT = 'membership';

const membershipChangeSchema = z.object({
    table: z.literal('document_members'),
    document_id: z.string().min(1),
    user_id: z.string().min(1),
    role: z.enum(['owner', 'editor', 'viewer']).nullable(),
});

export type MembershipChange = z.infer<typeof membershipChangeSchema>;

export const parseMembershipChange = (payload: unknown): MembershipChange | null => {
    const parsed = membershipChangeSchema.safeParse(payload);
    if (!parsed.success) {
        console.warn('Ignoring malformed membership broadcast', parsed.error.issues[0]?.message);
        return null;
    }
    return parsed.data;
};

/**
 * The score moved to its next topic generation (a takedown,
 * 20261020150100_takedown_realtime_topics): sent on the old doc:{id} and
 * doc-db:{id}. A hint only, like the membership event — the receiver re-reads
 * the generation over PostgREST (realtime_topic_epoch) and never acts on the
 * payload beyond checking it names this score.
 */
export const TOPIC_ROTATED_EVENT = 'topic_rotated';

const topicRotatedSchema = z.object({ document_id: z.string().min(1) });

export const parseTopicRotated = (payload: unknown): { document_id: string } | null => {
    const parsed = topicRotatedSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
};

/** Presence payload tracked per user. */
export const presenceSchema = z.object({
    userId: z.string().min(1),
    name: z.string().min(1).max(80),
    color: z.string(),
    page: z.number().int().nonnegative(),
    lessonPageId: z.string().uuid().optional(),
    isAnonymous: z.boolean(),
    /** 'link': a signed-out visitor on a view link (the owner's "N viewing now"). */
    via: z.literal('link').optional(),
});

export type PresencePeer = z.infer<typeof presenceSchema>;

/**
 * One committed mark as a signed-out link viewer receives it on
 * doc-view:{id} and from link_view_snapshot (link_view_mark,
 * 20261113120100): only what the renderer draws. An erased mark is a bare
 * tombstone.
 */
export const LINK_VIEW_MARK_EVENT = 'mark';

const linkViewMarkSchema = z.union([
    z.object({
        id: z.string().min(1),
        seq: z.number().int().nonnegative(),
        deleted: z.literal(true),
    }),
    z.object({
        id: z.string().min(1),
        page: z.number().int().nonnegative(),
        kind: z.enum(['stroke', 'highlight', 'text']),
        color: z.string(),
        payload: z.record(z.string(), z.unknown()),
        seq: z.number().int().nonnegative(),
        deleted: z.literal(false),
    }),
]);

export type LinkViewMark = z.infer<typeof linkViewMarkSchema>;

export const parseLinkViewMark = (payload: unknown): LinkViewMark | null => {
    const parsed = linkViewMarkSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
};

/** The score's PDF was replaced (broadcast_document_changes on doc-view:{id}, 20261113120100). */
export const LINK_VIEW_DOC_EVENT = 'doc';

const linkViewDocSchema = z.object({ content_rev: z.number().int().nonnegative() });

export const parseLinkViewDoc = (payload: unknown): number | null => {
    const parsed = linkViewDocSchema.safeParse(payload);
    return parsed.success ? parsed.data.content_rev : null;
};
