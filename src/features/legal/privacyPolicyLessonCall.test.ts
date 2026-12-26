import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as FeaturesModule from '@/lib/features';

const load = async (flags: { lessonCall: boolean; shareV2: boolean }) => {
    vi.resetModules();
    vi.doMock('@/lib/features', async (importOriginal) => {
        const actual = await importOriginal<typeof FeaturesModule>();
        return { features: { ...actual.features, ...flags } };
    });
    const { LEGAL_DOCUMENTS, legalText } = await import('@/features/legal/legalContent');
    const versions = await import('@/features/legal/legalVersions');
    const section = (docId: 'privacy' | 'children', id: string): string => {
        const found = LEGAL_DOCUMENTS[docId].sections.find((candidate) => candidate.id === id);
        expect(found, `${docId}#${id}`).toBeDefined();
        return legalText({ sections: found ? [found] : [] });
    };
    return {
        privacy: legalText(LEGAL_DOCUMENTS.privacy),
        children: legalText(LEGAL_DOCUMENTS.children),
        section,
        ...versions,
    };
};

afterEach(() => {
    vi.doUnmock('@/lib/features');
    vi.resetModules();
});

const CALL_ITEM_IN_CHILDREN =
    /A teacher can start a lesson call only with a signed-in student on their list, and calls are not recorded\./;
const CALL_PLACEHOLDER = /Counsel to confirm the lesson-call wording/;

describe('the Privacy Policy with lesson calls on', () => {
    it('describes lesson calls in the four sections', async () => {
        const { privacy, section } = await load({ lessonCall: true, shareV2: false });

        const collected = section('privacy', 'information-we-collect');
        expect(collected).toMatch(/^Lesson calls$/m);
        expect(collected).toMatch(/camera and microphone only during a call you start or join/);
        expect(collected).toMatch(/we do not store call audio or video/);
        expect(collected).toMatch(/including your IP address, passes through our servers .* and is not kept/);
        expect(collected).toMatch(/In a direct connection, the other person’s browser receives your IP address\./);
        expect(collected).toMatch(
            /During a call, the teacher’s app tells the student’s app which score the teacher has open, so the student can open their own copy\. This is not stored\./,
        );

        expect(section('privacy', 'who-can-see')).toMatch(
            /Only a teacher can start a lesson call, with one student on their list, and only that student can join it while the call runs\./,
        );
        expect(privacy).not.toMatch(/Only a score’s owner can start a lesson call/);

        const providers = section('privacy', 'service-providers');
        expect(providers).toMatch(/Cloudflare, Inc\. \(Realtime TURN\)/);
        expect(providers).toMatch(/cannot see their content/);
        expect(providers).toMatch(/Cloudflare, Inc\. \(Turnstile\)/);

        expect(section('privacy', 'retention')).toMatch(
            /Lesson call audio and video are not kept, and call setup messages are not stored\./,
        );

        expect(privacy).toMatch(/Calls are not recorded,/);
    });
});

describe('the Children’s Notice with lesson calls on', () => {
    it('adds the lesson-call item and a placeholder for counsel', async () => {
        const { section } = await load({ lessonCall: true, shareV2: false });
        const noAccounts = section('children', 'no-accounts');
        expect(noAccounts).toMatch(CALL_ITEM_IN_CHILDREN);
        expect(noAccounts).toMatch(/calls are not recorded/);
        expect(noAccounts).toMatch(CALL_PLACEHOLDER);
        expect(noAccounts).not.toMatch(/Lesson calls connect a teacher only with/);
    });
});

describe('legal stamps with lesson calls on', () => {
    it('shows the lesson-call stamps for privacy and children only', async () => {
        const { LEGAL_VERSIONS, LEGAL_LAST_UPDATED, LESSON_CALL_LEGAL_VERSIONS } = await load({
            lessonCall: true,
            shareV2: false,
        });
        expect(LESSON_CALL_LEGAL_VERSIONS).toEqual({ privacy: '2026-12-26', children: '2026-12-21' });
        expect(LEGAL_VERSIONS.privacy).toBe(LESSON_CALL_LEGAL_VERSIONS.privacy);
        expect(LEGAL_VERSIONS.children).toBe(LESSON_CALL_LEGAL_VERSIONS.children);
        expect(LEGAL_LAST_UPDATED.privacy).toBe('26 December 2026');
        expect(LEGAL_LAST_UPDATED.children).toBe('21 December 2026');
        expect(LEGAL_VERSIONS.terms).toBe('2026-12-26');
        expect(LEGAL_VERSIONS.refunds).toBe('2026-12-15');
        expect(LEGAL_VERSIONS.copyright).toBe('2026-10-20');
    });
});

describe('legal text with Share v2 and lesson calls on', () => {
    it('keeps the Share v2 text alongside the call text, and lesson calls wins the stamps', async () => {
        const { section, LEGAL_VERSIONS, LEGAL_LAST_UPDATED, LESSON_CALL_LEGAL_VERSIONS } = await load({
            lessonCall: true,
            shareV2: true,
        });
        const seen = section('privacy', 'who-can-see');
        expect(seen).toMatch(/renew a link/);
        expect(seen).toMatch(/only that student can join it/);
        expect(section('children', 'no-accounts')).toMatch(CALL_ITEM_IN_CHILDREN);
        expect(LEGAL_VERSIONS.privacy).toBe(LESSON_CALL_LEGAL_VERSIONS.privacy);
        expect(LEGAL_VERSIONS.children).toBe(LESSON_CALL_LEGAL_VERSIONS.children);
        expect(LEGAL_LAST_UPDATED.privacy).toBe('26 December 2026');
        expect(LEGAL_LAST_UPDATED.children).toBe('21 December 2026');
    });
});

describe('legal text with lesson calls off', () => {
    it('has no lesson-call text and keeps the base stamps', async () => {
        const { privacy, children, LEGAL_VERSIONS, LEGAL_LAST_UPDATED } = await load({
            lessonCall: false,
            shareV2: false,
        });
        expect(privacy).not.toMatch(/Lesson calls|lesson call|Realtime TURN|not recorded/);
        expect(children).not.toMatch(CALL_ITEM_IN_CHILDREN);
        expect(children).not.toMatch(CALL_PLACEHOLDER);
        expect(LEGAL_VERSIONS.privacy).toBe('2026-12-26');
        expect(LEGAL_VERSIONS.children).toBe('2026-12-03');
        expect(LEGAL_LAST_UPDATED.privacy).toBe('26 December 2026');
        expect(LEGAL_LAST_UPDATED.children).toBe('3 December 2026');
    });
});
