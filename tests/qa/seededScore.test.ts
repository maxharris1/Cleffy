import { chromiumPath } from '#qa/chromium';
import { execFile } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { buffer } from 'node:stream/consumers';

import { createClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTrialSession, LOCAL_PASSWORD, resolveTrialStack, signIn, type TrialStack } from './trialBrowser/harness';

const SCRIPT = 'scripts/qa/prepare-seeded-score.mjs';
const OWNER = 'a0000000-0000-4000-8000-000000000012';
const ID = 'b0000000-0000-4000-8000-000000000011';
const USER = { id: OWNER, email: 'qa-one-score@cleffy.test' };
const DOCUMENT = {
    id: ID,
    owner_id: OWNER,
    title: 'Satie — Gymnopédie No. 1 (seed)',
    storage_path: `${ID}/original.pdf`,
    page_count: 3,
    archived_at: null,
};
const OBJECT = `scores/${DOCUMENT.storage_path}`;
const UPLOAD = `/storage/v1/object/${OBJECT}`;
const READ = `/storage/v1/object/authenticated/${OBJECT}`;
const ANON = 'sb_publishable_offline';

async function run(url: string, { verify = false, key = ANON, forbidFetch = false } = {}) {
    const env = { CLEFFY_LOCAL_SUPABASE_URL: url, CLEFFY_LOCAL_ANON_KEY: key };
    const args = forbidFetch ? ['--import=data:text/javascript,globalThis.fetch=()=>process.exit(99)'] : [];
    args.push(SCRIPT);
    if (verify) args.push('--verify');
    const { exit, stdout } = await new Promise<{ exit: number; stdout: string }>((resolve, reject) => {
        execFile(process.execPath, args, { env }, (error, stdout, stderr) => {
            if (error && !stdout) return reject(error);
            if (stderr) return reject(new Error(stderr));
            resolve({ exit: error ? Number(error.code) : 0, stdout });
        });
    });
    return { exit, result: JSON.parse(stdout) };
}

async function verifyBeforeNotebook(origin: string, evaluateNotebook: () => void) {
    const outcome = await run(origin, { verify: true });
    if (outcome.exit === 0) evaluateNotebook();
    return outcome;
}

async function makePdf(pages: number) {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage();
    return Buffer.from(await pdf.save());
}

const refused = (code: string) => ({ exit: 2, result: { mode: 'prepare', status: 'refused', code, writes: 0 } });

const local = 'http://127.0.0.1';
const serviceRole = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');

it.each([
    ['invalid', ANON, 'nonlocal_target'],
    ['http://project.invalid', ANON, 'nonlocal_target'],
    ['http://localhost.example.invalid', ANON, 'nonlocal_target'],
    ['https://localhost', ANON, 'nonlocal_target'],
    ['http://user@localhost', ANON, 'nonlocal_target'],
    [local, 'sb_secret_offline', 'service_role_key'],
    [local, `e30.${serviceRole}.sig`, 'service_role_key'],
    [local, 'unknown', 'unrecognized_key'],
])('refuses %s with %s before any request', async (url, key, code) => {
    expect(await run(url, { key, forbidFetch: true })).toMatchObject(refused(code));
});

function json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
}

type Seed = {
    user: typeof USER | null;
    documents: (Omit<typeof DOCUMENT, 'archived_at'> & { archived_at: string | null })[];
    members: { role: string }[];
    active: { id: string }[];
    stored: Buffer | null;
    denied: boolean;
    competingUpload: Buffer | 'matching' | null;
    writes: string[];
};

describe(SCRIPT, () => {
    let state: Seed;
    let origin: string;

    beforeEach(async () => {
        state = {
            user: USER,
            documents: [DOCUMENT],
            members: [{ role: 'owner' }],
            active: [{ id: ID }],
            stored: null,
            denied: false,
            competingUpload: null,
            writes: [],
        };
        const server = createServer(async (req, res) => {
            const { pathname, searchParams } = new URL(req.url ?? '/', local);
            const body = await buffer(req);
            if (req.method === 'POST' && pathname === '/auth/v1/token') {
                if (!state.user) return json(res, {}, 401);
                return json(res, { user: state.user, access_token: 'offline' });
            }
            if (req.method !== 'GET') {
                state.writes.push(`${req.method} ${pathname}`);
                if (req.method !== 'POST' || pathname !== UPLOAD || req.headers['x-upsert'] !== 'false') {
                    return json(res, {}, 400);
                }
                if (state.competingUpload) {
                    state.stored = state.competingUpload === 'matching' ? body : state.competingUpload;
                    return json(res, { statusCode: '409' }, 400);
                }
                state.stored = body;
                return json(res, { Key: OBJECT });
            }
            if (pathname === '/rest/v1/documents') {
                return json(res, searchParams.has('id') ? state.documents : state.active);
            }
            if (pathname === '/rest/v1/document_members') return json(res, state.members);
            if (pathname === READ) {
                if (state.denied) return json(res, { statusCode: '403' }, 400);
                if (!state.stored) return json(res, { statusCode: '404' }, 400);
                res.writeHead(200, { 'Content-Type': 'application/pdf' });
                res.end(state.stored);
                return;
            }
            json(res, {}, 500);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing loopback address');
        origin = `${local}:${address.port}`;
        return () => new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('uploads only once and allows notebook evaluation after verification', { timeout: 30_000 }, async () => {
        expect(await run(origin)).toMatchObject({ exit: 0, result: { status: 'provisioned', writes: 1 } });
        const original = state.stored;
        assert.isNotNull(original);
        expect((await PDFDocument.load(original)).getPageCount()).toBe(3);
        expect(await run(origin)).toMatchObject({ exit: 0, result: { status: 'already_prepared', writes: 0 } });

        const notebook = vi.fn();
        expect(await verifyBeforeNotebook(origin, notebook)).toMatchObject({
            exit: 0,
            result: { mode: 'verify', status: 'verified', writes: 0 },
        });
        expect(notebook).toHaveBeenCalledOnce();
        expect(state.writes).toEqual([`POST ${UPLOAD}`]);
        expect(state.stored).toEqual(original);
    });

    it.each<[string, Partial<Seed>]>([
        ['failed sign-in', { user: null }],
        ['session account', { user: { ...USER, id: 'other' } }],
        ['session email', { user: { ...USER, email: 'other@cleffy.test' } }],
        ['missing document', { documents: [] }],
        ['document id', { documents: [{ ...DOCUMENT, id: 'other' }] }],
        ['owner', { documents: [{ ...DOCUMENT, owner_id: 'other' }] }],
        ['title', { documents: [{ ...DOCUMENT, title: 'Other' }] }],
        ['storage path', { documents: [{ ...DOCUMENT, storage_path: 'other.pdf' }] }],
        ['page count', { documents: [{ ...DOCUMENT, page_count: 2 }] }],
        ['archived document', { documents: [{ ...DOCUMENT, archived_at: '2026-01-01' }] }],
        ['missing membership', { members: [] }],
        ['membership role', { members: [{ role: 'viewer' }] }],
        ['no active scores', { active: [] }],
        ['different active score', { active: [{ id: 'other' }] }],
        ['extra active score', { active: [{ id: ID }, { id: 'other' }] }],
    ])('refuses a wrong identity (%s) without a write', async (_, mismatch) => {
        state = { ...state, ...mismatch };
        expect(await run(origin)).toMatchObject(refused('wrong_identity'));
        expect(state.writes).toEqual([]);
        expect(state.stored).toBeNull();
    });

    it('leaves an unrelated three-page PDF untouched', async () => {
        const other = await makePdf(3);
        state.stored = other;
        expect(await run(origin)).toMatchObject(refused('unrelated_existing_object'));
        expect(state.writes).toEqual([]);
        expect(state.stored).toEqual(other);
    });

    it('refuses a competing upload after a conflict without retrying or overwriting it', async () => {
        const other = await makePdf(3);
        state.competingUpload = other;
        expect(await run(origin)).toMatchObject(refused('unrelated_existing_object'));
        expect(state.writes).toEqual([`POST ${UPLOAD}`]);
        expect(state.stored).toEqual(other);
    });

    it('accepts a matching concurrent upload without retrying', async () => {
        state.competingUpload = 'matching';
        expect(await run(origin)).toMatchObject({ exit: 0, result: { status: 'already_prepared', writes: 0 } });
        expect(state.writes).toEqual([`POST ${UPLOAD}`]);
    });

    it.each(['missing', 'inaccessible', 'corrupt', 'wrong_page_count'])(
        'reports %s as a setup failure before notebook evaluation',
        async (code) => {
            if (code === 'inaccessible') state.denied = true;
            if (code === 'corrupt') state.stored = Buffer.from('not a PDF');
            if (code === 'wrong_page_count') state.stored = await makePdf(2);

            const notebook = vi.fn();
            expect(await verifyBeforeNotebook(origin, notebook)).toMatchObject({
                exit: 1,
                result: { mode: 'verify', status: 'setup_failure', code, writes: 0 },
            });
            expect(notebook).not.toHaveBeenCalled();
            expect(state.writes).toEqual([]);
        },
    );
});

async function openSeed(page: Page, stack: TrialStack) {
    await signIn(page, stack, USER.email);
    await page.getByText('1 score', { exact: true }).waitFor();
    await page.getByRole('link', { name: DOCUMENT.title, exact: true }).click();
    await page.waitForURL(new URL(`/doc/${ID}`, stack.base).href);
    return page.getByRole('button', { name: 'Notes', exact: true });
}

function hasPaintedStaff(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx || !canvas.width || !canvas.height) return false;
    const column = ctx.getImageData(Math.floor(canvas.width / 2), 0, 1, canvas.height).data;
    const reds = column.filter((_, i) => i % 4 === 0 && column[i + 3] === 255);
    return reds.some((value) => value < 200) && reds.some((value) => value > 245);
}

async function readPageThree(page: Page) {
    for (const number of [2, 3]) {
        await page.getByRole('button', { name: 'Next page' }).click();
        await page.getByText(`p. ${number} / 3`, { exact: true }).waitFor();
    }
    const canvas = page.locator('canvas[data-page-index="2"]');
    await canvas.waitFor();
    await expect
        .poll(() => canvas.evaluate(hasPaintedStaff), {
            timeout: 15_000,
            message: 'page three must show painted staves on paper',
        })
        .toBe(true);
}

const key = process.env.CLEFFY_LOCAL_ANON_KEY;
const configured = key && process.env.CLEFFY_LOCAL_SUPABASE_URL && process.env.CLEFFY_E2E_BASE;

it.skipIf(!configured && process.env.CLEFFY_REQUIRE_LOCAL_DB !== '1')(
    'disposable local seed: missing PDF blocks Notes, one upload preserves the sole score and renders page three and Practice notes',
    { timeout: 120_000 },
    async ({ task, onTestFinished }) => {
        const stack = resolveTrialStack(process.env);
        assert.isNotNull(stack);
        assert.isOk(key, 'CLEFFY_LOCAL_ANON_KEY is required');
        const origin = stack.supabaseUrl.origin;
        expect(await run(origin, { key, verify: true })).toMatchObject({
            exit: 1,
            result: { mode: 'verify', status: 'setup_failure', code: 'missing', writes: 0 },
        });

        const session = createTrialSession<Page, BrowserContext>({
            stack,
            launch: () => chromium.launch({ executablePath: chromiumPath() }),
        });
        onTestFinished(() => session.close());
        await session.run({ file: task.file.name, name: 'unprepared' }, async ({ page }) => {
            const notes = await openSeed(page, stack);
            await page.getByText('Couldn’t open this score. Try again in a moment.').waitFor();
            expect(await notes.count()).toBe(0);
        });

        const reader = createClient(origin, key, {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) },
        });
        const { data, error } = await reader.auth.signInWithPassword({ email: USER.email, password: LOCAL_PASSWORD });
        expect(error).toBeNull();
        expect(data.user?.id).toBe(OWNER);
        const snapshot = async () => {
            const documents = await reader.from('documents').select().eq('owner_id', OWNER).throwOnError();
            const members = await reader.from('document_members').select().eq('document_id', ID).throwOnError();
            return { documents: documents.data, members: members.data };
        };
        const before = await snapshot();
        expect(before).toMatchObject({
            documents: [{ ...DOCUMENT, content_rev: 0 }],
            members: [{ user_id: OWNER, role: 'owner' }],
        });
        expect(await run(origin, { key })).toMatchObject({ exit: 0, result: { status: 'provisioned', writes: 1 } });
        expect(await snapshot()).toEqual(before);
        expect(await run(origin, { key })).toMatchObject({
            exit: 0,
            result: { status: 'already_prepared', writes: 0 },
        });
        expect(await snapshot()).toEqual(before);
        expect(await run(origin, { key, verify: true })).toEqual({
            exit: 0,
            result: { mode: 'verify', status: 'verified', writes: 0 },
        });

        const stored = await reader.storage.from('scores').download(DOCUMENT.storage_path);
        expect(stored.error).toBeNull();
        assert.isNotNull(stored.data);
        const pdf = await PDFDocument.load(await stored.data.arrayBuffer());
        expect(pdf.getPageCount()).toBe(DOCUMENT.page_count);
        expect(pdf.getSubject()).toBe('LOCAL QA FIXTURE - NOT AN ENGRAVING OF SATIE');

        await session.run({ file: task.file.name, name: 'prepared' }, async ({ page }) => {
            const notes = await openSeed(page, stack);
            await readPageThree(page);
            await notes.click();
            const panel = page.getByRole('complementary', { name: 'Practice notes' });
            await panel.getByText('Only you can see these. They stay with this score.').waitFor();
        });
    },
);
