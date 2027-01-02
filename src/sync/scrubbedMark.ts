import { canonicalJson } from '@/sync/canonicalJson';

const SCRUBBED_TEXT = canonicalJson({ x: 0, y: 0, size: 0.01, text: '' });
const SCRUBBED_STROKE = canonicalJson({ pts: [0, 0, 0], w: 0.001 });

/**
 * Whether an erased mark was emptied by "Delete student"
 * (scrub_student_markings, 20261021120200), which replaces what the student
 * drew with the smallest payload the server admits. That is a deletion of
 * their data, not an erase: no copy left on a device may bring it back.
 */
export const isScrubbedPayload = (kind: string, payload: unknown): boolean =>
    canonicalJson(payload) === (kind === 'text' ? SCRUBBED_TEXT : SCRUBBED_STROKE);
