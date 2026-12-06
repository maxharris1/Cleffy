import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CHILDREN_NOTICE } from '@/features/legal/childrenNotice';
import { LEGAL_DOCUMENTS, legalText, type LegalDocument } from '@/features/legal/legalContent';
import { LEGAL_DOCUMENT_IDS } from '@/features/legal/legalVersions';
import type * as FeaturesModule from '@/lib/features';

/**
 * Cleffy must never claim COPPA compliance or certification, on any page or in
 * the internal drafts counsel reads. The notice and policies are drafts that
 * counsel has not signed off (docs/LEGAL_REVIEW.md §23).
 */
const COPPA_CLAIM = /COPPA[- ]?(compliant|certified)|compl(iant|y|ies) with COPPA/i;

/** A blanket statement that Cleffy keeps nothing about children, untrue once link guests can edit. */
const HOLDS_NOTHING_FROM_CHILDREN =
    /(does not|doesn’t|never) (hold|keep|store|collect) (their|any|children’s) (information|data)/i;

const ROOT = process.cwd();

/** The internal drafts that must not read as a statement of compliance either. */
const INTERNAL_DRAFTS = ['docs/CHILDREN_DATA_RETENTION.md', 'docs/INFORMATION_SECURITY_PROGRAM.md'];

/** Every reader-visible string of a document, title and summary included. */
const fullText = (doc: LegalDocument): string => [doc.title, doc.shortTitle, doc.summary, legalText(doc)].join('\n');

/** Every app source file a page can be built from — not the tests, which spell the claim out to search for it. */
const appSources = (): string[] =>
    readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
        .filter((file) => /\.(ts|tsx|html|css)$/.test(file) && !/\.test\.tsx?$/.test(file))
        .map((file) => join(ROOT, 'src', file))
        .concat(join(ROOT, 'index.html'));

/** The legal documents as a build with VITE_FEATURE_SHARE_V2 set to `shareV2` would publish them. */
const documentsWithShareV2 = async (shareV2: boolean) => {
    vi.resetModules();
    vi.doMock('@/lib/features', async (importOriginal) => {
        const actual = await importOriginal<typeof FeaturesModule>();
        return { features: { ...actual.features, shareV2 } };
    });
    const content = await import('@/features/legal/legalContent');
    return content.LEGAL_DOCUMENTS;
};

const documentsWithViewLinks = () => documentsWithShareV2(true);

afterEach(() => {
    vi.doUnmock('@/lib/features');
    vi.resetModules();
});

describe('the children’s privacy notice', () => {
    it('keeps its DRAFT note in source for counsel', () => {
        expect(legalText(CHILDREN_NOTICE)).toContain('DRAFT');
        expect(CHILDREN_NOTICE.sections[0]?.blocks[0]).toEqual({
            kind: 'placeholder',
            text: 'DRAFT — awaiting legal review. Not in effect.',
        });
    });

    it('carries the phone-number placeholder', () => {
        const whoWeAre = CHILDREN_NOTICE.sections.find((section) => section.id === 'who-we-are');
        expect(whoWeAre?.blocks).toContainEqual({ kind: 'placeholder', text: 'Phone number — Max to supply' });
    });

    it('leaves out view links while they are switched off', () => {
        expect(CHILDREN_NOTICE.sections.map((section) => section.id)).not.toContain('view-links');
        expect(CHILDREN_NOTICE.sections.map((section) => section.id)).not.toContain('opening-by-link');
        expect(fullText(CHILDREN_NOTICE)).not.toMatch(/view link/i);
    });

    it('describes opening a shared score by link, with a placeholder for counsel, once Share v2 is on', async () => {
        const docs = await documentsWithViewLinks();
        const ids = docs.children.sections.map((candidate) => candidate.id);
        expect(ids).not.toContain('view-links');
        const section = docs.children.sections.find((candidate) => candidate.id === 'opening-by-link');
        expect(section?.heading).toBe('Opening a shared score by link');
        const text = legalText({ sections: section ? [section] : [] });
        expect(text).toMatch(
            /collects nothing from the person viewing, sets nothing on their device and leaves no record/,
        );
        expect(text).toMatch(/Vercel and Supabase, process the viewer’s IP address/);
        expect(text).toMatch(/Vercel’s logs keep it for about 1 hour and Supabase’s for about 7 days/);
        expect(text).toMatch(/shows the score’s owner only an anonymous count/);
        expect(text).toMatch(/We suggest a first name or nickname, and it is optional\./);
        expect(text).toMatch(/between 7 and 90 days \(30 days by default\)/);
        expect(text).toMatch(/privacy@cleffy\.io/);
        expect(text).toMatch(/never used to contact anyone/);
        expect(section?.blocks.some((block) => block.kind === 'placeholder')).toBe(true);

        const noAccounts = docs.children.sections.find((candidate) => candidate.id === 'no-accounts');
        const ageCheck = legalText({ sections: noAccounts ? [noAccounts] : [] });
        expect(ageCheck).toMatch(
            /Anyone who creates an account themselves confirms they are 16 or older when they sign up\./,
        );
        expect(ageCheck).not.toMatch(/joins a shared score as a guest through a share link/);
        expect(legalText(docs.terms)).toMatch(/own screen or share a view link, when available\./);
    });

    it('never says, once Share v2 is on, that Cleffy holds no information about children under 13', async () => {
        const docs = await documentsWithViewLinks();
        for (const id of LEGAL_DOCUMENT_IDS) {
            expect(fullText(docs[id]), id).not.toMatch(HOLDS_NOTHING_FROM_CHILDREN);
        }
        const retention = docs.children.sections.find((candidate) => candidate.id === 'retention');
        const text = legalText({ sections: retention ? [retention] : [] });
        expect(text).toMatch(/guest profile/);
        expect(text).toMatch(/between 7 and 90 days/);
        expect(text).toMatch(/privacy@cleffy\.io/);
    });

    it('still says it holds no information about children under 13 while Share v2 is off', async () => {
        const docs = await documentsWithShareV2(false);
        expect(fullText(docs.children)).toMatch(HOLDS_NOTHING_FROM_CHILDREN);
    });
});

describe('no COPPA compliance claim', () => {
    it('makes sure the pattern catches the claims it is meant to', () => {
        for (const claim of [
            'COPPA compliant',
            'COPPA-compliant',
            'coppa certified',
            'fully compliant with COPPA',
            'Cleffy complies with COPPA',
            'we comply with COPPA',
        ]) {
            expect(claim).toMatch(COPPA_CLAIM);
        }
        expect('not a statement of compliance').not.toMatch(COPPA_CLAIM);
    });

    it('appears in no legal document, with view links off', () => {
        for (const id of LEGAL_DOCUMENT_IDS) {
            expect(fullText(LEGAL_DOCUMENTS[id]), id).not.toMatch(COPPA_CLAIM);
        }
    });

    it('appears in no legal document, with view links on', async () => {
        const docs = await documentsWithViewLinks();
        for (const id of LEGAL_DOCUMENT_IDS) {
            expect(fullText(docs[id]), id).not.toMatch(COPPA_CLAIM);
        }
    });

    it('appears in neither internal draft, and each says it is not a statement of compliance', () => {
        for (const file of INTERNAL_DRAFTS) {
            const text = readFileSync(join(ROOT, file), 'utf8');
            expect(text, file).not.toMatch(COPPA_CLAIM);
            expect(text.split('\n')[0], file).toBe('DRAFT — not reviewed by counsel; not a statement of compliance.');
        }
    });

    it('appears in no app source file', () => {
        const files = appSources();
        expect(files.length).toBeGreaterThan(50);
        for (const file of files) {
            expect(readFileSync(file, 'utf8'), relative(ROOT, file)).not.toMatch(COPPA_CLAIM);
        }
    });
});

const SIGNUP_AGE_SCREEN_COPY =
    /birth (month|year)|country you choose|ask your country|age question|neutral age screen/i;

describe.each([false, true])('16+ self-registration copy (Share v2 %s)', (shareV2) => {
    it('describes 16+ confirmation at sign-up without collecting country or birth date', async () => {
        const docs = await documentsWithShareV2(shareV2);
        for (const id of ['terms', 'privacy', 'children'] as const) {
            const text = fullText(docs[id]);
            expect(text, id).toMatch(/16 or older/);
            expect(text, id).toMatch(/confirm(s|ation)?[^.\n]*16 or older|16 or older[^.\n]*confirm/i);
            expect(text, id).not.toMatch(SIGNUP_AGE_SCREEN_COPY);
        }
    });

    it('keeps teacher minimum-age attestation across terms, privacy and children notice', async () => {
        const docs = await documentsWithShareV2(shareV2);
        expect(fullText(docs.terms)).toMatch(/confirm that each student meets the minimum age for their country/);
        expect(fullText(docs.privacy)).toMatch(/their country, your confirmation that they meet the minimum age there/);
        expect(fullText(docs.privacy)).toMatch(
            /A teacher who creates a student account confirms that the student meets the minimum age for the student’s country/,
        );
        expect(fullText(docs.children)).toMatch(
            /A teacher who creates a student account confirms that the student meets the minimum age for the student’s country\./,
        );
    });
});

const LEGACY_SELF_GATE = '`{ country, min_age, source: "self", v: 1 }`';

const CALENDAR_CUTOFF = /\b(before|after|until|since) (\d{1,2} \w+ \d{4}|\d{4}-\d{2}-\d{2})/i;

const readDoc = (file: string): string => readFileSync(join(ROOT, file), 'utf8').replace(/\s+/g, ' ');

const legalReviewSection = (number: number): string => {
    const text = readFileSync(join(ROOT, 'docs/LEGAL_REVIEW.md'), 'utf8');
    const section = text.split('\n## ').find((candidate) => candidate.startsWith(`${number}. `));
    expect(section, `§${number}`).toBeDefined();
    return (section ?? '').replace(/\s+/g, ' ');
};

describe.each([false, true])('age records kept from before the 16+ line (Share v2 %s)', (shareV2) => {
    it('lists the retained country and minimum age apart from the 16+ confirmation collected today', async () => {
        const docs = await documentsWithShareV2(shareV2);
        const section = docs.privacy.sections.find((candidate) => candidate.id === 'information-we-collect');
        const collected = legalText({ sections: section ? [section] : [] });
        expect(collected).toMatch(/your confirmation that you are 16 or older and when you gave it\./);
        expect(collected).toMatch(
            /If you passed our former age screen when you created your account or joined as a guest, we also keep the country you gave then and the minimum age there that you confirmed you met\. We no longer ask for either\./,
        );
        expect(collected).not.toMatch(CALENDAR_CUTOFF);
    });
});

describe('the counsel drafts on age records', () => {
    it('separate new 16+ confirmations from the legacy gates accounts and guests still carry', () => {
        const drafts = {
            '§9': legalReviewSection(9),
            '§23': legalReviewSection(23),
            'CHILDREN_DATA_RETENTION.md': readDoc('docs/CHILDREN_DATA_RETENTION.md'),
        };
        for (const [name, text] of Object.entries(drafts)) {
            expect(text, name).toContain(LEGACY_SELF_GATE);
            expect(text, name).toMatch(/guest upgrade keeps it and asks nothing/);
            expect(text, name).not.toMatch(/Only `user_metadata\.age_gate = \{ method: "attest_16"/);
            expect(text, name).not.toMatch(/created before \d{1,2} \w+ \d{4}/);
            expect(text, name).toMatch(/passed the former (age )?screen/);
        }
    });

    it('says an old refusal marker can stay on a device rather than implying it was removed', () => {
        const retention = readDoc('docs/CHILDREN_DATA_RETENTION.md');
        expect(retention).toContain('`cleffy.ageCheck.refusedAt`');
        expect(retention).toMatch(/sign-out does not remove it/);
        expect(retention).not.toMatch(/no age-check refusal marker is stored/i);
    });
});
