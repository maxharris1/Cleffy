import { readdirSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { submitContentReport } from '@/features/moderation/moderationApi';

import { readRepoFile, SKILL_DIR } from './qa/featureMapRows';

vi.mock('@/lib/supabase', () => ({
    requireSupabaseConfig: () => ({ url: 'http://127.0.0.1:9', anonKey: 'anon-key' }),
    getSupabase: () => ({
        auth: {
            getSession: () => Promise.resolve({ data: { session: null } }),
        },
    }),
}));

const FEATURES_DIR = `${SKILL_DIR}/features`;

const featureDocs = (): { file: string; text: string }[] =>
    readdirSync(FEATURES_DIR)
        .filter((name) => name.endsWith('.md'))
        .sort()
        .map((name) => {
            const file = `${FEATURES_DIR}/${name}`;
            return { file, text: readRepoFile(file) };
        });

const joinActions = (): { selector: string; button: string; route: string } => {
    const script = readRepoFile('live-e2e.mjs');
    const start = script.indexOf('await student.goto(');
    const waitAt = script.indexOf('await student.waitForURL(', start);
    const steps = script.slice(start, script.indexOf('\n', waitAt));
    const selector = /(?:waitForSelector|fill)\('([^']+)'/.exec(steps)?.[1] ?? '';
    const button = /name: '([^']+)'/.exec(steps)?.[1] ?? '';
    const rawRoute = /waitForURL\(\/([^,]+)\/,/.exec(steps)?.[1] ?? '';
    return { selector, button, route: rawRoute.replaceAll('\\/', '/') };
};

type Claim = { file: string; span: string };

const signedOutScore = /signed-out[\s\S]{0,600}?score renders/gi;

const shareUnits = (text: string): string[] => {
    const units: string[] = [];
    for (const paragraph of text.split(/\n\s*\n/)) {
        if (!paragraph.trim().startsWith('|')) {
            units.push(paragraph);
            continue;
        }
        for (const line of paragraph.split('\n')) {
            const cells = line
                .split('|')
                .slice(1, -1)
                .map((cell) => cell.trim());
            const head = cells[0] ?? '';
            const smoke = cells[cells.length - 1] ?? '';
            if (cells.length >= 3 && head !== 'Area' && !head.startsWith('-')) {
                units.push(smoke);
            }
        }
    }
    return units;
};

const signedOutScoreClaims = (docs: { file: string; text: string }[]): Claim[] =>
    docs.flatMap(({ file, text }) =>
        shareUnits(text).flatMap((unit) => {
            if (!/share|\/join\b|create link/i.test(unit)) {
                return [];
            }
            return [...unit.matchAll(signedOutScore)].map((match) => ({ file, span: match[0] }));
        }),
    );

type AreaRow = { area: string; smoke: string };

const areaRows = (text: string): AreaRow[] =>
    text.split('\n').flatMap((line) => {
        const cells = line
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim());
        const head = cells[0] ?? '';
        if (cells.length < 3 || head === 'Area' || head.startsWith('-')) {
            return [];
        }
        return [{ area: head.replaceAll('`', ''), smoke: cells[2] ?? '' }];
    });

const publicReportIsTheLaneCheck = (smoke: string): boolean =>
    /(\/report|report form)/i.test(smoke) &&
    /(accepted|submit|report a shared|fill and submit)/i.test(smoke) &&
    !smoke.startsWith('Needs a human check');

const sentences = (text: string): string[] => text.split(/\n|(?<=\.)\s+/);

const reportPosedAsModeration = (text: string): string[] =>
    sentences(text).filter(
        (sentence) =>
            sentence.includes('content-moderation') &&
            /\/report|report form|reported score|report is accepted|submit the report|Send report/i.test(sentence),
    );

const reportPayload = {
    kind: 'copyright' as const,
    contentUrl: 'http://127.0.0.1:5173/join/tok',
    explanation: 'A copied edition.',
    reporterName: 'Ada',
    reporterEmail: 'ada@example.com',
    goodFaith: true,
    perjuryStatement: true,
    signature: 'Ada',
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('a shipped QA journey includes the actions that reach its result', () => {
    it('tells a signed-out share visit to enter a name, join, and wait for the document', () => {
        const actions = joinActions();
        expect(actions).toEqual({ selector: 'input#name', button: 'Join', route: '/doc/' });

        const claims = signedOutScoreClaims(featureDocs());
        const files = [...new Set(claims.map((claim) => claim.file))].sort();
        expect(files).toEqual([`${FEATURES_DIR}/README.md`, `${FEATURES_DIR}/sharing-and-moderation.md`].sort());

        for (const claim of claims) {
            expect(claim.span, claim.file).toContain(actions.selector);
            expect(claim.span, claim.file).toContain(actions.button);
            expect(claim.span, claim.file).toContain(actions.route);
        }
    });
});

describe('an area-map smoke check exercises the area it names', () => {
    it('counts a public report as content-report, and moderator actions as a human check', async () => {
        const fetchMock = vi.fn(
            async (_input: RequestInfo | URL) =>
                new Response(JSON.stringify({ reference: 'TEST', acknowledged: false }), { status: 200 }),
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(submitContentReport(reportPayload, null)).resolves.toEqual({
            reference: 'TEST',
            acknowledged: false,
        });
        const called = fetchMock.mock.calls.map((call) => new URL(String(call[0])).pathname.split('/').pop() ?? '');
        expect(called).toEqual(['content-report']);

        const rows = featureDocs().flatMap(({ text }) => areaRows(text));
        const reportRows = rows
            .filter((row) => row.area.startsWith('supabase/functions/') && publicReportIsTheLaneCheck(row.smoke))
            .map((row) => row.area.split('/').pop());
        expect(reportRows.sort()).toEqual([...called].sort());

        const posed = featureDocs().flatMap(({ file, text }) =>
            reportPosedAsModeration(text).map((sentence) => `${file}: ${sentence}`),
        );
        expect(posed).toEqual([]);

        const guide = readRepoFile(`${FEATURES_DIR}/sharing-and-moderation.md`);
        const steps = guide.split('### Playwright steps')[1]?.split('###')[0] ?? '';
        const reportStep = steps.split(/\n(?=\d+\. )/).find((step) => step.includes('Send report')) ?? '';
        expect(reportStep).toContain('content-report');
        expect(reportStep).not.toContain('content-moderation');

        const gotchas = guide.split('## Gotchas')[1] ?? '';
        expect(gotchas).toContain('content-moderation');
        expect(gotchas).toMatch(/human check/);
        expect(gotchas).toMatch(/moderator/);
    });
});
