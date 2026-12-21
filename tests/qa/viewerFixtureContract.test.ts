import { expect, it } from 'vitest';
import { z } from 'zod';

import { readRepoFile, SKILL_DIR } from './featureMapRows';

const guide = readRepoFile(`${SKILL_DIR}/features/viewer-and-markup.md`);
const section = (heading: string) => guide.split(`### ${heading}\n`)[1]?.split(/^##+ /m)[0] ?? '';
const paths = (heading: string) => {
    const [seeded, generic] = section(heading).split('**Generic upload path**');
    return { seeded: seeded?.split('**Seeded score path**')[1] ?? '', generic: generic ?? '' };
};
const setup = paths('Preconditions');
const steps = paths('Playwright steps');
const title = 'Satie — Gymnopédie No. 1 (seed)';
const account = 'Account menu (qa-one-score@cleffy.test)';

it('documents a seeded path and keeps the generic upload path', () => {
    expect(setup.seeded).toMatch(/criterion.*qa-one-score/);
    expect(setup.seeded).toContain(title);
    expect(setup.seeded).toContain(account);
    expect(steps.seeded).toContain(title);
    expect(steps.seeded).toContain('cleffy:pdf-page1-painted');
    expect(steps.seeded).toContain('FIXTURE.documentId');
    expect(steps.seeded).toContain('p. 1 / 3');
    expect(steps.seeded).toMatch(/Practice notes[\s\S]+Save[\s\S]+Reload[\s\S]+Notes[\s\S]+exact phrase/);
    expect(steps.seeded).not.toContain('setInputFiles');
    expect(guide.split('## Gotchas')[1]).toContain('Never substitute');

    expect(setup.generic).toContain('qa-new@cleffy.test');
    expect(setup.generic).toContain('/library');
    for (const check of [
        'e2e-fixtures/test-score.pdf',
        'Test Score - Page 1',
        'p. 1 / 4',
        'Page layout',
        'Single page',
        'Two pages',
        'Notes',
        'New page',
        'Create page',
        'Practice page',
        'Keep writing',
        "waitForEvent('download')",
        'Export whole score as PDF',
        '.pdf',
        'download.failure()',
    ]) {
        expect(steps.generic).toContain(check);
    }
});

const proof = paths('Proof');
const verdict = z.enum(['credit', 'setup_failure', 'product_failure', 'no_credit']);
const snapshot = z.object({
    account: z.string().min(1),
    title: z.string().min(1),
    pager: z.string().min(1),
    documentIsSeed: z.boolean(),
});
const reportSchema = z.object({
    criterion: z.string().min(1),
    fixture: z.literal('seeded'),
    precondition: z.object({ helper: z.string().min(1) }),
    before: snapshot.nullable(),
    after: snapshot.extend({ note: z.string().nullable() }).nullable(),
    verdict,
});

function validateSeededReport(report: unknown) {
    const sensitive =
        /(?:https?|wss?):\/\/|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|eyJ[\w-]+\.[\w-]+\.[\w-]+|sb_(?:publishable|secret)_/i;
    if (sensitive.test(JSON.stringify(report))) throw new Error('Sensitive seeded evidence');
    return reportSchema.parse(report);
}

function exampleReport() {
    const json = proof.seeded.match(/```json\n([\s\S]*?)\n```/)?.[1] ?? '';
    return validateSeededReport(JSON.parse(json));
}

it('requires local preparation then verification before driving and retains the evidence list', () => {
    expect(setup.seeded).toContain('CLEFFY_LOCAL_SUPABASE_URL');
    expect(setup.seeded).toContain('CLEFFY_LOCAL_ANON_KEY');
    expect(setup.seeded).toMatch(
        /node scripts\/qa\/prepare-seeded-score\.mjs &&\s+node scripts\/qa\/prepare-seeded-score\.mjs --verify/,
    );
    expect(setup.seeded).toContain('"status":"verified"');
    for (const item of ['before.png', 'after.png', 'video']) {
        expect(section('Proof')).toContain(item);
    }
    for (const item of ['result.json', 'URLs', 'UUIDs', 'JWTs', 'Supabase keys']) {
        expect(proof.seeded).toContain(item);
    }
    for (const field of [
        'document URL',
        'pager text',
        'layout options',
        'note text after reload',
        'lessonPage',
        'download filename',
    ]) {
        expect(proof.generic).toContain(field);
    }
});

const seed = { account, title, pager: 'p. 1 / 3', documentIsSeed: true };

it('shows a clean seeded report with matching observations before and after reload', () => {
    expect(exampleReport()).toMatchObject({
        precondition: { helper: 'verified' },
        before: seed,
        after: { ...seed, note: expect.stringMatching(/\S/) },
        verdict: 'credit',
    });
});

it.each([
    'http://localhost/doc',
    'https://example.test',
    'ws://localhost',
    'wss://example.test',
    'b0000000-0000-4000-8000-000000000011',
    'eyJhbGciOiJIUzI1NiJ9.e30.signature',
    'sb_publishable_example',
    'sb_secret_example',
])('rejects sensitive seeded evidence anywhere in the report (%s)', (value) => {
    const report = exampleReport();
    expect(() => validateSeededReport({ ...report, after: { ...report.after, note: `saved ${value}` } })).toThrow(
        'Sensitive seeded evidence',
    );
    expect(() => validateSeededReport({ ...report, debug: { value } })).toThrow('Sensitive seeded evidence');
});

function readContract() {
    const rows = [...proof.seeded.matchAll(/^\|\s*`(\w+)`\s*\|\s*`(\w+)`\s*\|/gm)];
    const cases = z.enum([
        'prepared_seed_pass',
        'library_row_only',
        'verified_seed_product_error',
        'substitute_upload',
        'different_account',
        'reload_drift',
    ]);
    expect(rows).toHaveLength(cases.options.length);
    const table = z.record(cases, verdict).parse(Object.fromEntries(rows.map(([, key, value]) => [key, value])));
    return { table, expected: snapshot.parse(exampleReport().before) };
}

const setupCodes = ['missing', 'inaccessible', 'corrupt', 'wrong_page_count'] as const;
type Observation = {
    helper:
        | { status: 'verified' }
        | { status: 'setup_failure'; code: (typeof setupCodes)[number] }
        | { status: 'refused'; code: string };
    before: z.infer<typeof snapshot> | null;
    after: z.infer<typeof snapshot> | null;
    notePersisted: boolean;
};

function classifySeededRun({ table, expected }: ReturnType<typeof readContract>, run: Observation) {
    const { helper, before, after } = run;
    if (before && before.account !== expected.account) return table.different_account;
    if (before?.documentIsSeed === false || helper.status === 'refused') return table.substitute_upload;
    for (const view of [before, after]) {
        if (!view) continue;
        if (view.account !== expected.account || !view.documentIsSeed) return table.reload_drift;
        if (view.title !== expected.title || view.pager !== expected.pager) return table.reload_drift;
    }
    if (helper.status === 'setup_failure') return table.library_row_only;
    if (!before || !after || !run.notePersisted) return table.verified_seed_product_error;
    return table.prepared_seed_pass;
}

const upload = { ...seed, documentIsSeed: false };
const otherAccount = { ...seed, account: 'Account menu (qa-new@cleffy.test)' };
const missing = { status: 'setup_failure', code: 'missing' } as const;
const prepared: Observation = { helper: { status: 'verified' }, before: seed, after: seed, notePersisted: true };

it.each<[string, z.infer<typeof verdict>, Partial<Observation>]>([
    ['prepared seed', 'credit', {}],
    ['viewer failed', 'product_failure', { before: null, after: null, notePersisted: false }],
    ['note lost', 'product_failure', { notePersisted: false }],
    ['substitute upload', 'no_credit', { before: upload, after: upload }],
    ['upload after missing PDF', 'no_credit', { helper: missing, before: upload }],
    ['refused upload', 'no_credit', { helper: { status: 'refused', code: 'wrong_identity' }, before: upload }],
    ['unrelated object', 'no_credit', { helper: { status: 'refused', code: 'unrelated_existing_object' } }],
    ['different account', 'no_credit', { before: otherAccount, after: otherAccount }],
    ['different account after missing PDF', 'no_credit', { helper: missing, before: otherAccount }],
    ['account changed on reload', 'no_credit', { after: otherAccount }],
    ['document changed on reload', 'no_credit', { after: upload }],
    ['title changed on reload', 'no_credit', { after: { ...seed, title: 'Other' } }],
    ['pager changed on reload', 'no_credit', { after: { ...seed, pager: 'p. 1 / 4' } }],
])('%s → %s', (_, expected, changes) => {
    expect(classifySeededRun(readContract(), { ...prepared, ...changes })).toBe(expected);
});

it.each(setupCodes)('library row only (%s) → setup_failure', (code) => {
    const run: Observation = {
        helper: { status: 'setup_failure', code },
        before: null,
        after: null,
        notePersisted: false,
    };
    expect(classifySeededRun(readContract(), run)).toBe('setup_failure');
    expect(proof.seeded.split('\n').find((line) => line.includes('`library_row_only`'))).toContain(code);
});
