import { chromiumPath } from '#qa/chromium';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';
import { assert, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { readRepoFile, SKILL_DIR } from './featureMapRows';
import { createTrialSession, resolveTrialStack, signIn, type TrialStack } from './trialBrowser/harness';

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

const SEED_ID = 'b0000000-0000-4000-8000-000000000011';
const SEED_EMAIL = 'qa-one-score@cleffy.test';
const CRITERION = 'req-d1e46c9b69b0';
const liveKey = process.env.CLEFFY_LOCAL_ANON_KEY;
const live = liveKey && process.env.CLEFFY_LOCAL_SUPABASE_URL && process.env.CLEFFY_E2E_BASE;
type Snapshot = z.infer<typeof snapshot>;
type Seen = { before?: Snapshot; after?: Snapshot; notePersisted?: boolean };
type HelperRun = { exit: number; result: { status: string; code?: string; writes: number } };

function runHelper(stack: TrialStack, verify = false) {
    assert.isOk(liveKey, 'CLEFFY_LOCAL_ANON_KEY is required');
    const env = { CLEFFY_LOCAL_SUPABASE_URL: stack.supabaseUrl.origin, CLEFFY_LOCAL_ANON_KEY: liveKey };
    const args = ['scripts/qa/prepare-seeded-score.mjs', ...(verify ? ['--verify'] : [])];
    return new Promise<HelperRun>((resolve, reject) => {
        execFile(process.execPath, args, { env }, (error, stdout, stderr) => {
            if (stderr || (error && !stdout)) return reject(error ?? new Error(stderr));
            resolve({ exit: error ? Number(error.code) : 0, result: JSON.parse(stdout) });
        });
    });
}

function observation({ result }: HelperRun, seen: Seen): Observation {
    const helper: Observation['helper'] =
        result.status === 'verified'
            ? { status: 'verified' }
            : result.status === 'setup_failure'
              ? { status: 'setup_failure', code: z.enum(setupCodes).parse(result.code) }
              : { status: 'refused', code: result.code ?? result.status };
    return {
        helper,
        before: seen.before ?? null,
        after: seen.after ?? null,
        notePersisted: seen.notePersisted ?? false,
    };
}

function liveSession(stack: TrialStack, video?: string) {
    return createTrialSession<Page, BrowserContext>({
        stack,
        launch: async () => {
            const browser = await chromium.launch({ executablePath: chromiumPath() });
            if (!video) return browser;
            return {
                newContext: (options) => browser.newContext({ ...options, recordVideo: { dir: video } }),
                close: () => browser.close(),
            };
        },
    });
}

async function openSeed(page: Page, stack: TrialStack) {
    await signIn(page, stack, SEED_EMAIL);
    await page.getByText('1 score', { exact: true }).waitFor();
    await page.getByRole('link', { name: title, exact: true }).click();
    await page.waitForURL(new URL(`/doc/${SEED_ID}`, stack.base).href);
}

async function uploadTestScore(page: Page) {
    await page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf');
}

async function observe(page: Page, stack: TrialStack): Promise<Snapshot> {
    await page.waitForURL(/\/doc\/[^/?#]+/, { timeout: 30_000 });
    await page.waitForFunction(() => performance.getEntriesByName('cleffy:pdf-page1-painted').length > 0, null, {
        timeout: 30_000,
    });
    const documentIsSeed = new URL(page.url()).pathname.split('/')[2] === SEED_ID;
    const shown = (await page.locator('header button[aria-expanded]').first().textContent()) ?? '';
    const pager =
        (await page
            .getByText(/^p\. \d+ \/ \d+$/)
            .first()
            .textContent()) ?? '';
    const library = await page.context().newPage();
    await library.goto(new URL('/library', stack.base).href);
    const menu = library.getByRole('button', { name: /^Account menu \(/ });
    const label = (await menu.getAttribute('aria-label')) ?? '';
    await library.close();
    return { account: label, title: shown, pager, documentIsSeed };
}

describe.skipIf(!live && process.env.CLEFFY_REQUIRE_LOCAL_DB !== '1')(
    'disposable local stack replays the seeded verdicts',
    { shuffle: false, timeout: 120_000 },
    () => {
        const stack = () => {
            const resolved = resolveTrialStack(process.env);
            assert.isNotNull(resolved);
            return resolved;
        };

        it('library row only → setup_failure (missing), not a product failure', async ({ task, onTestFinished }) => {
            const helper = await runHelper(stack(), true);
            expect(helper).toMatchObject({ exit: 1, result: { status: 'setup_failure', code: 'missing', writes: 0 } });
            const session = liveSession(stack());
            onTestFinished(() => session.close());
            await session.run({ file: task.file.name, name: 'row only' }, async ({ page }) => {
                await openSeed(page, stack());
                await page.getByText('Couldn’t open this score. Try again in a moment.').waitFor();
                expect(await page.getByRole('button', { name: 'Notes', exact: true }).count()).toBe(0);
            });
            expect(classifySeededRun(readContract(), observation(helper, {}))).toBe('setup_failure');
        });

        it('qa-new with test-score.pdf → no_credit', async ({ task, onTestFinished }) => {
            const helper = await runHelper(stack(), true);
            const session = liveSession(stack());
            onTestFinished(() => session.close());
            const seen: Seen = {};
            await session.run({ file: task.file.name, name: 'qa-new upload' }, async ({ page }) => {
                await signIn(page, stack(), 'qa-new@cleffy.test');
                await uploadTestScore(page);
                seen.before = await observe(page, stack());
            });
            expect(seen.before).toMatchObject({
                account: 'Account menu (qa-new@cleffy.test)',
                pager: 'p. 1 / 4',
                documentIsSeed: false,
            });
            expect(classifySeededRun(readContract(), observation(helper, seen))).toBe('no_credit');
        });

        it('seeded positive path keeps the same account and document across reload', async ({
            task,
            onTestFinished,
        }) => {
            expect(await runHelper(stack())).toMatchObject({ exit: 0, result: { status: 'provisioned', writes: 1 } });
            const helper = await runHelper(stack(), true);
            expect(helper).toMatchObject({ exit: 0, result: { status: 'verified', writes: 0 } });

            const root = process.env.CLEFFY_E2E_EVIDENCE_DIR;
            const dir = root
                ? path.join(root, 'viewer-seeded-positive')
                : await mkdtemp(path.join(tmpdir(), 'viewer-seeded-positive-'));
            await mkdir(dir, { recursive: true });
            const session = liveSession(stack(), path.join(dir, 'video'));
            onTestFinished(() => session.close());
            const phrase = `Rehearse bar eight take ${Date.now()}`;
            const seen: Seen = {};
            await session.run({ file: task.file.name, name: 'seeded positive' }, async ({ page }) => {
                await openSeed(page, stack());
                seen.before = await observe(page, stack());
                expect(seen.before).toEqual(seed);
                await page.getByRole('button', { name: 'Notes', exact: true }).click();
                const panel = page.getByRole('complementary', { name: 'Practice notes' });
                await panel.getByRole('button', { name: /^Type a note/ }).click();
                await panel.getByLabel('New note').fill(phrase);
                await panel.getByRole('button', { name: 'Save', exact: true }).click();
                await panel.getByText(phrase, { exact: true }).waitFor();
                await page.screenshot({ path: path.join(dir, 'before.png') });

                await page.reload();
                seen.after = await observe(page, stack());
                await page.getByRole('button', { name: 'Notes', exact: true }).click();
                await panel.getByText(phrase, { exact: true }).waitFor();
                seen.notePersisted = true;
                await page.screenshot({ path: path.join(dir, 'after.png') });
            });

            expect(seen).toEqual({ before: seed, after: seed, notePersisted: true });
            const run = observation(helper, seen);
            const report = validateSeededReport({
                criterion: CRITERION,
                fixture: 'seeded',
                precondition: { helper: helper.result.status },
                before: run.before,
                after: run.after && { ...run.after, note: run.notePersisted ? phrase : null },
                verdict: classifySeededRun(readContract(), run),
            });
            expect(report.verdict).toBe('credit');
            await writeFile(path.join(dir, 'result.json'), `${JSON.stringify(report, null, 4)}\n`);

            const files = await readdir(dir);
            expect(files).toEqual(expect.arrayContaining(['before.png', 'after.png', 'result.json', 'video']));
            expect((await readdir(path.join(dir, 'video'))).some((name) => name.endsWith('.webm'))).toBe(true);
            const text = await readFile(path.join(dir, 'result.json'), 'utf8');
            expect(validateSeededReport(JSON.parse(text))).toMatchObject({
                criterion: CRITERION,
                after: { note: phrase },
            });
            expect(text).not.toMatch(/:\/\/|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|eyJ/i);
        });

        it('prepared seed with the Storage read aborted → product_failure', async ({ task, onTestFinished }) => {
            const helper = await runHelper(stack(), true);
            expect(helper).toMatchObject({ exit: 0, result: { status: 'verified' } });
            const session = liveSession(stack());
            onTestFinished(() => session.close());
            let aborted = 0;
            await session.run({ file: task.file.name, name: 'storage aborted' }, async ({ page }) => {
                await page.route(
                    (url) =>
                        url.pathname.startsWith('/storage/v1/object/') &&
                        url.pathname.endsWith(`scores/${SEED_ID}/original.pdf`),
                    async (route) => {
                        aborted += 1;
                        await route.abort('failed');
                    },
                );
                await openSeed(page, stack());
                await page
                    .getByText('Couldn’t reach Cleffy to open this score. Check your connection — we’ll keep trying.')
                    .waitFor();
            });
            expect(aborted).toBeGreaterThan(0);
            expect(classifySeededRun(readContract(), observation(helper, {}))).toBe('product_failure');
        });

        it('qa-one-score substitute upload → no_credit and --verify refuses wrong_identity', async ({
            task,
            onTestFinished,
        }) => {
            const session = liveSession(stack());
            onTestFinished(() => session.close());
            const seen: Seen = {};
            await session.run({ file: task.file.name, name: 'substitute upload' }, async ({ page }) => {
                await signIn(page, stack(), SEED_EMAIL);
                await uploadTestScore(page);
                seen.before = await observe(page, stack());
            });
            expect(seen.before).toMatchObject({ account, pager: 'p. 1 / 4', documentIsSeed: false });
            const helper = await runHelper(stack(), true);
            expect(helper).toMatchObject({ exit: 2, result: { status: 'refused', code: 'wrong_identity' } });
            expect(classifySeededRun(readContract(), observation(helper, seen))).toBe('no_credit');
        });
    },
);
