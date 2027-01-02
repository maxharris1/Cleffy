/**
 * The version of each legal document currently published — what a consent
 * record stores ("agreed to terms 2026-10-20"), what the purchase
 * confirmation email names, and what each page shows under its title.
 *
 * Tiny on purpose, and its one import (src/lib/features.ts) is import-free:
 * checkout and billing code read it without pulling any document text into
 * their bundles. The Edge Functions read the
 * same values from supabase/functions/_shared/legalVersions.ts, and
 * src/features/legal/legalVersions.test.ts fails CI when the two differ.
 *
 * Bump a document's version whenever its text changes in a way a reader would
 * care about, and its date in LEGAL_LAST_UPDATED with it.
 *
 * A build with VITE_FEATURE_SHARE_V2 on publishes the Share v2 text of the
 * Privacy Policy and the Children's Notice, so it shows their
 * SHARE_V2_LEGAL_VERSIONS stamps instead. Nothing asks anyone to agree again
 * when a stamp changes. The server records only terms and refunds, which the
 * flag never changes, so the Edge Function mirror keeps the base stamps.
 *
 * VITE_FEATURE_LESSON_CALL does the same with LESSON_CALL_LEGAL_VERSIONS, and
 * wins over Share v2 when both flags are on.
 */

import { features } from '@/lib/features';

export const LEGAL_DOCUMENT_IDS = ['privacy', 'children', 'terms', 'refunds', 'copyright'] as const;

export type LegalDocumentId = (typeof LEGAL_DOCUMENT_IDS)[number];

const BASE_LEGAL_VERSIONS: Readonly<Record<LegalDocumentId, string>> = {
    privacy: '2026-12-26',
    children: '2026-12-03',
    terms: '2026-12-26',
    refunds: '2026-12-15',
    copyright: '2026-10-20',
};

const BASE_LEGAL_LAST_UPDATED: Readonly<Record<LegalDocumentId, string>> = {
    privacy: '26 December 2026',
    children: '3 December 2026',
    terms: '26 December 2026',
    refunds: '15 December 2026',
    copyright: '20 October 2026',
};

export const SHARE_V2_LEGAL_VERSIONS = {
    privacy: '2026-12-26',
    children: '2026-12-03',
} as const satisfies Partial<Record<LegalDocumentId, string>>;

const SHARE_V2_LEGAL_LAST_UPDATED = {
    privacy: '26 December 2026',
    children: '3 December 2026',
} as const satisfies Record<keyof typeof SHARE_V2_LEGAL_VERSIONS, string>;

export const LESSON_CALL_LEGAL_VERSIONS = {
    privacy: '2026-12-26',
    children: '2026-12-21',
} as const satisfies Partial<Record<LegalDocumentId, string>>;

const LESSON_CALL_LEGAL_LAST_UPDATED = {
    privacy: '26 December 2026',
    children: '21 December 2026',
} as const satisfies Record<keyof typeof LESSON_CALL_LEGAL_VERSIONS, string>;

export const LEGAL_VERSIONS: Readonly<Record<LegalDocumentId, string>> = {
    ...BASE_LEGAL_VERSIONS,
    ...(features.shareV2 ? SHARE_V2_LEGAL_VERSIONS : {}),
    ...(features.lessonCall ? LESSON_CALL_LEGAL_VERSIONS : {}),
};

/** Shown at the top of each document as "Last updated …". */
export const LEGAL_LAST_UPDATED: Readonly<Record<LegalDocumentId, string>> = {
    ...BASE_LEGAL_LAST_UPDATED,
    ...(features.shareV2 ? SHARE_V2_LEGAL_LAST_UPDATED : {}),
    ...(features.lessonCall ? LESSON_CALL_LEGAL_LAST_UPDATED : {}),
};

/** Where each document is published. */
export const LEGAL_PATHS: Readonly<Record<LegalDocumentId, string>> = {
    privacy: '/privacy',
    children: '/children-privacy',
    terms: '/terms',
    refunds: '/refunds',
    copyright: '/copyright',
};

/**
 * Whether the pages show their draft markers: the banner under each title and
 * counsel's placeholder() notes as callouts. Off, the notes stay in the source
 * for counsel but readers do not see them.
 */
export const LEGAL_DOCUMENTS_ARE_DRAFTS = false;
