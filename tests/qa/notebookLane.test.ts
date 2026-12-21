import { execFile } from 'node:child_process';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const PHYSICAL_ROOT = realpathSync(ROOT);
const DOCTOR = join(ROOT, 'scripts/qa/doctor.sh');
const SEED_SCRIPT = join(ROOT, 'scripts/qa/prepare-seeded-score.mjs');
const SETTINGS_DOC = join(ROOT, 'scripts/qa/required-settings.txt');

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
const UPLOAD_PATH = `/storage/v1/object/${OBJECT}`;
const READ_PATH = `/storage/v1/object/authenticated/${OBJECT}`;
const ANON_KEY = 'sb_publishable_offline';

const REQUIRED_SETTINGS = readFileSync(SETTINGS_DOC, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

const TURNSTILE_SECRET = '1x0000000000000000000000000000000AA';
const TURNSTILE_SITE = '1x00000000000000000000AA';

function json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
}

function listen(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') return reject(new Error('Missing loopback address'));
            resolve(addr.port);
        });
    });
}

function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

async function getClosedPort(): Promise<number> {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

function runCommand(
    file: string,
    args: string[],
    env: Record<string, string>,
): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(file, args, { cwd: ROOT, env, timeout: 30_000 }, (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') return reject(error);
            resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
        });
    });
}

async function resolveBinary(name: string): Promise<string> {
    const res = await runCommand('/bin/sh', ['-c', `command -v ${name}`], {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
    });
    const found = res.stdout.trim();
    if (res.status !== 0 || !found) throw new Error(`Could not locate ${name} on PATH`);
    return found;
}

async function makePdf(pages: number): Promise<Buffer> {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage();
    return Buffer.from(await pdf.save());
}

describe('scripts/qa/doctor.sh notebook mode', () => {
    let supabaseServer: Server;
    let appServer: Server;
    let functionsServer: Server;
    let apiUrl: string;
    let appPort: number;
    let functionsOrigin: string;
    let storedPdf: Buffer | null = null;
    let fixturePdf: Buffer;
    let unrelatedPdf: Buffer;
    let curlPath: string;
    let dir: string;
    let laneDir: string;

    beforeAll(async () => {
        curlPath = await resolveBinary('curl');

        supabaseServer = createServer(async (req, res) => {
            const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
            const body = await buffer(req);
            if (req.method === 'GET' && pathname === '/rest/v1/') {
                return json(res, {});
            }
            if (req.method === 'POST' && pathname === '/auth/v1/token') {
                return json(res, { user: USER, access_token: 'offline' });
            }
            if (req.method === 'POST' && pathname === UPLOAD_PATH) {
                storedPdf = body;
                return json(res, { Key: OBJECT });
            }
            if (req.method === 'GET' && pathname === '/rest/v1/documents') {
                return json(res, searchParams.has('id') ? [DOCUMENT] : [{ id: ID }]);
            }
            if (req.method === 'GET' && pathname === '/rest/v1/document_members') {
                return json(res, [{ role: 'owner' }]);
            }
            if (req.method === 'GET' && pathname === READ_PATH) {
                if (!storedPdf) return json(res, { statusCode: '404' }, 400);
                res.writeHead(200, { 'Content-Type': 'application/pdf' });
                res.end(storedPdf);
                return;
            }
            json(res, {}, 404);
        });

        appServer = createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
        });

        functionsServer = createServer((req, res) => {
            if (req.method === 'OPTIONS' && req.url === '/functions/v1/imslp-search') {
                res.writeHead(204);
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });

        const [supabasePort, listeningAppPort, functionsPort] = await Promise.all([
            listen(supabaseServer),
            listen(appServer),
            listen(functionsServer),
        ]);
        apiUrl = `http://127.0.0.1:${supabasePort}`;
        appPort = listeningAppPort;
        functionsOrigin = `http://127.0.0.1:${functionsPort}`;

        const prepared = await runCommand(process.execPath, [SEED_SCRIPT], {
            CLEFFY_LOCAL_SUPABASE_URL: apiUrl,
            CLEFFY_LOCAL_ANON_KEY: ANON_KEY,
        });
        expect(prepared.status, prepared.stderr).toBe(0);
        if (!storedPdf) throw new Error('Expected prepare-seeded-score.mjs to upload fixture bytes');
        fixturePdf = storedPdf;
        unrelatedPdf = await makePdf(3);
    }, 30_000);

    afterAll(async () => {
        await Promise.all([closeServer(supabaseServer), closeServer(appServer), closeServer(functionsServer)]);
    });

    beforeEach(() => {
        storedPdf = fixturePdf;
        dir = mkdtempSync(join(tmpdir(), 'notebook-lane-'));
        laneDir = join(dir, 'lane');
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    function buildPath({ include = ['supabase', 'deno'] }: { include?: string[] } = {}): string {
        const bin = join(dir, `bin-${Math.random().toString(36).slice(2, 8)}`);
        mkdirSync(bin, { recursive: true });
        symlinkSync(process.execPath, join(bin, 'node'));
        symlinkSync(curlPath, join(bin, 'curl'));
        for (const tool of include) {
            const stub = join(bin, tool);
            writeFileSync(stub, '#!/bin/sh\nexit 0\n');
            chmodSync(stub, 0o755);
        }
        return `${bin}:/usr/bin:/bin`;
    }

    async function assertAbsentOnPath(tool: string, pathEnv: string) {
        const check = await runCommand('/bin/sh', ['-c', `command -v ${tool}`], { PATH: pathEnv });
        expect(check.status, `expected ${tool} to be absent from constructed PATH ${pathEnv}`).not.toBe(0);
    }

    function stubLane({
        mode,
        root = PHYSICAL_ROOT,
        envFile = `APP_URL=http://127.0.0.1:${appPort}\n`,
        functionsUrl = functionsOrigin,
        includeStartJson = true,
    }: {
        mode?: string;
        root?: string;
        envFile?: string | null;
        functionsUrl?: string;
        includeStartJson?: boolean;
    } = {}) {
        mkdirSync(join(laneDir, 'supabase/functions'), { recursive: true });
        if (includeStartJson) {
            writeFileSync(join(laneDir, 'start.json'), `${JSON.stringify({ env: { API_URL: apiUrl, ANON_KEY } })}\n`);
        }
        writeFileSync(join(laneDir, 'functions.url'), `${functionsUrl}\n`);
        if (envFile !== null) {
            writeFileSync(join(laneDir, 'supabase/functions/.env'), envFile);
        }
        if (mode !== undefined) {
            writeFileSync(join(laneDir, 'lane.mode'), `mode=${mode}\nroot=${root}\n`);
        }
    }

    function runDoctor(extraEnv: Record<string, string> = {}, pathEnv = buildPath()) {
        return runCommand('bash', [DOCTOR], {
            PATH: pathEnv,
            CLEFFY_QA_LANE_DIR: laneDir,
            CLEFFY_QA_APP_PORT: String(appPort),
            CLEFFY_QA_SETTINGS_DOC: SETTINGS_DOC,
            ...extraEnv,
        });
    }

    const linesOf = (output: string) => output.split('\n').filter(Boolean);

    it('passes a recorded notebook lane with no provider settings and no stripe', { timeout: 30_000 }, async () => {
        stubLane({ mode: 'notebook' });
        const pathEnv = buildPath();
        await assertAbsentOnPath('stripe', pathEnv);

        const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' }, pathEnv);
        const lines = linesOf(result.stdout);

        expect(result.status, result.stderr).toBe(0);
        expect(lines).toEqual([
            'OK lane mode',
            'OK tools',
            'OK app',
            'OK api',
            'OK function',
            'OK functions env',
            'OK seeded score',
        ]);
        for (const line of lines) {
            expect(line).not.toMatch(/stripe|setting/i);
        }
    });

    it.each([
        [
            'notebook doctor on a mode=standard record',
            { mode: 'standard' },
            { CLEFFY_QA_MODE: 'notebook' },
            'FAIL lane mode: lane.mode records mode=standard, not notebook',
        ],
        [
            'standard doctor on a mode=notebook record',
            { mode: 'notebook' },
            {},
            'FAIL lane mode: lane.mode records mode=notebook, not standard',
        ],
        [
            'explicit standard doctor on a mode=notebook record',
            { mode: 'notebook' },
            { CLEFFY_QA_MODE: 'standard' },
            'FAIL lane mode: lane.mode records mode=notebook, not standard',
        ],
        [
            'notebook doctor on another worktree root',
            { mode: 'notebook', root: '/elsewhere' },
            { CLEFFY_QA_MODE: 'notebook' },
            'FAIL lane mode: lane.mode records another worktree',
        ],
        [
            'standard doctor on another worktree root',
            { mode: 'standard', root: '/elsewhere' },
            {},
            'FAIL lane mode: lane.mode records another worktree',
        ],
        ['notebook doctor with no lane.mode record', {}, { CLEFFY_QA_MODE: 'notebook' }, 'FAIL lane mode: no '],
    ])('fails lane mode for %s', { timeout: 30_000 }, async (_label, laneOpts, env, expectedLine) => {
        stubLane(laneOpts);
        const result = await runDoctor(env);
        const lines = linesOf(result.stdout);

        expect(result.status).toBe(1);
        if (expectedLine.endsWith('no ')) {
            expect(lines).toContain(`FAIL lane mode: no ${laneDir}/lane.mode`);
        } else {
            expect(lines).toContain(expectedLine);
        }
    });

    it(
        'standard doctor with no record prints no lane mode line and preserves standard checks',
        { timeout: 30_000 },
        async () => {
            stubLane({});
            const unsetResult = await runDoctor({});
            const explicitResult = await runDoctor({ CLEFFY_QA_MODE: 'standard' });
            const lines = linesOf(unsetResult.stdout);

            expect(unsetResult.status).toBe(1);
            expect(explicitResult.status).toBe(1);
            expect(explicitResult.stdout).toBe(unsetResult.stdout);
            for (const line of lines) {
                expect(line).not.toMatch(/^(?:OK|FAIL) lane mode/);
                expect(line).not.toMatch(/^(?:OK|FAIL) tools/);
                expect(line).not.toMatch(/^(?:OK|FAIL) seeded score/);
            }
            expect(lines[0]).toBe('OK app');
            expect(lines[1]).toBe('OK api');
            expect(lines[2]).toBe('OK function');
            expect(lines.some((line) => line.startsWith('FAIL stripe listener:'))).toBe(true);
            expect(lines.some((line) => line.startsWith('FAIL webhook secret:'))).toBe(true);
            expect(lines.some((line) => line.startsWith('FAIL functions env:'))).toBe(true);
            for (const name of REQUIRED_SETTINGS) {
                expect(lines).toContain(`FAIL setting ${name}: unset`);
            }
            expect(lines).toContain('FAIL stripe key: STRIPE_SECRET_KEY_TEST unset');
        },
    );

    it.each(['deno', 'supabase'])(
        'fails tools when %s is missing while app is OK',
        { timeout: 30_000 },
        async (missingTool) => {
            stubLane({ mode: 'notebook' });
            const include = ['supabase', 'deno'].filter((tool) => tool !== missingTool);
            const pathEnv = buildPath({ include });
            await assertAbsentOnPath(missingTool, pathEnv);

            const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' }, pathEnv);
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toContain(`FAIL tools: missing ${missingTool}`);
            expect(lines).toContain('OK app');
        },
    );

    it.each(['deno', 'supabase'])(
        'fails tools when %s is not executable while app is OK',
        { timeout: 30_000 },
        async (unexecutableTool) => {
            stubLane({ mode: 'notebook' });
            const include = ['supabase', 'deno'].filter((tool) => tool !== unexecutableTool);
            const pathEnv = buildPath({ include });
            await assertAbsentOnPath(unexecutableTool, pathEnv);
            const [binDir] = pathEnv.split(':');
            if (!binDir) throw new Error(`Missing bin directory in PATH ${pathEnv}`);
            const stub = join(binDir, unexecutableTool);
            writeFileSync(stub, '#!/bin/sh\nexit 0\n');
            chmodSync(stub, 0o644);

            const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' }, pathEnv);
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toContain(`FAIL tools: missing ${unexecutableTool}`);
            expect(lines).toContain('OK app');
        },
    );

    it('fails function when the functions URL is dead while app is OK', { timeout: 30_000 }, async () => {
        const closedPort = await getClosedPort();
        stubLane({ mode: 'notebook', functionsUrl: `http://127.0.0.1:${closedPort}` });

        const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' });
        const lines = linesOf(result.stdout);

        expect(result.status).toBe(1);
        expect(lines).toContain('OK lane mode');
        expect(lines).toContain('OK app');
        expect(lines).toContain('OK seeded score');
        expect(
            lines.some((line) =>
                line.startsWith(`FAIL function: OPTIONS http://127.0.0.1:${closedPort}/functions/v1/imslp-search`),
            ),
        ).toBe(true);
        for (const line of lines) {
            expect(line).not.toMatch(/stripe|setting/i);
        }
    });

    it.each([
        ['missing', () => null, 'FAIL seeded score: missing:'],
        ['unrelated', () => unrelatedPdf, 'FAIL seeded score: unrelated_existing_object:'],
    ])(
        'fails seeded score on a %s object while app is OK',
        { timeout: 30_000 },
        async (_label, getPdf, expectedPrefix) => {
            storedPdf = getPdf();
            stubLane({ mode: 'notebook' });

            const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' });
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toContain('OK app');
            expect(lines.some((line) => line.startsWith(expectedPrefix))).toBe(true);
        },
    );

    it.each(['bogus', 'Notebook', 'standard '])(
        'exits 1 before any other line when CLEFFY_QA_MODE=%j',
        { timeout: 30_000 },
        async (badMode) => {
            stubLane({ mode: 'notebook' });

            const result = await runDoctor({ CLEFFY_QA_MODE: badMode });

            expect(result.status).toBe(1);
            expect(result.stdout).toBe('FAIL lane mode: CLEFFY_QA_MODE must be standard or notebook\n');
        },
    );

    it(
        'standard doctor still reports FAIL setting ANTHROPIC_API_KEY: unset and the Stripe lines',
        { timeout: 30_000 },
        async () => {
            stubLane({});
            const settingsEnv: Record<string, string> = {};
            for (const name of REQUIRED_SETTINGS) {
                if (name === 'ANTHROPIC_API_KEY') continue;
                if (name === 'STRIPE_SECRET_KEY_TEST') settingsEnv[name] = 'sk_test_fixture';
                else if (name === 'TURNSTILE_SECRET_KEY') settingsEnv[name] = TURNSTILE_SECRET;
                else if (name === 'VITE_TURNSTILE_SITE_KEY') settingsEnv[name] = TURNSTILE_SITE;
                else settingsEnv[name] = 'qa-placeholder';
            }

            const result = await runDoctor(settingsEnv);
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toContain('FAIL setting ANTHROPIC_API_KEY: unset');
            expect(lines.some((line) => line.startsWith('FAIL stripe listener:'))).toBe(true);
            expect(lines.some((line) => line.startsWith('FAIL webhook secret:'))).toBe(true);
            expect(lines).toContain('OK stripe key');
        },
    );

    it.each([
        ['missing .env', null, 'FAIL functions env: no .env', null],
        [
            'ANTHROPIC_API_KEY',
            'APP_URL=http://127.0.0.1:5173\nANTHROPIC_API_KEY=sk-ant-secret\n',
            'ANTHROPIC_API_KEY',
            'sk-ant-secret',
        ],
        ['STRIPE_MODES', 'APP_URL=http://127.0.0.1:5173\nSTRIPE_MODES=test\n', 'STRIPE_MODES', null],
        [
            'exported STRIPE_WEBHOOK_SECRET_TEST',
            'export STRIPE_WEBHOOK_SECRET_TEST=whsec_secretval\n',
            'STRIPE_WEBHOOK_SECRET_TEST',
            'whsec_secretval',
        ],
        ['RESEND_API_KEY', 'RESEND_API_KEY=re_secretval\n', 'RESEND_API_KEY', 're_secretval'],
        [
            'TURNSTILE_SECRET_KEY',
            `TURNSTILE_SECRET_KEY=${TURNSTILE_SECRET}\n`,
            'TURNSTILE_SECRET_KEY',
            TURNSTILE_SECRET,
        ],
    ])(
        'notebook doctor fails functions env on %s without leaking values',
        { timeout: 30_000 },
        async (_label, envFile, expectedFragment, secretValue) => {
            stubLane({ mode: 'notebook', envFile });

            const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' });
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toContain('OK lane mode');
            expect(lines).toContain('OK app');
            expect(lines).toContain('OK seeded score');
            expect(
                lines.some((line) => line.startsWith('FAIL functions env:') && line.includes(expectedFragment)),
            ).toBe(true);
            if (secretValue) {
                expect(result.stdout + result.stderr).not.toContain(secretValue);
            }
        },
    );

    it(
        'notebook doctor fails api, function, functions env and seeded score when start.json is missing',
        { timeout: 30_000 },
        async () => {
            stubLane({ mode: 'notebook', includeStartJson: false });

            const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' });
            const lines = linesOf(result.stdout);

            expect(result.status).toBe(1);
            expect(lines).toEqual([
                'OK lane mode',
                'OK tools',
                'OK app',
                `FAIL api: no ${laneDir}/start.json`,
                `FAIL function: no ${laneDir}/start.json`,
                `FAIL functions env: no ${laneDir}/start.json`,
                `FAIL seeded score: no ${laneDir}/start.json`,
            ]);
            for (const line of lines) {
                expect(line).not.toMatch(/stripe|setting/i);
            }
        },
    );
});
