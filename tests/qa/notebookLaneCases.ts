import { execFile, execFileSync, spawn } from 'node:child_process';
import {
    chmodSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

export const ROOT = process.cwd();
const PHYSICAL_ROOT = realpathSync(ROOT);
const DOCTOR = join(ROOT, 'scripts/qa/doctor.sh');
const SEED_SCRIPT = join(ROOT, 'scripts/qa/prepare-seeded-score.mjs');
export const SETTINGS_DOC = join(ROOT, 'scripts/qa/required-settings.txt');

const OWNER = 'a0000000-0000-4000-8000-000000000012';
export const ID = 'b0000000-0000-4000-8000-000000000011';
export const USER = { id: OWNER, email: 'qa-one-score@cleffy.test' };
export const DOCUMENT = {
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

export const REQUIRED_SETTINGS = readFileSync(SETTINGS_DOC, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

export const NOTEBOOK_DOC = 'docs/qa-notebook-lane.md';
export const SKILL_DIR = '.claude/skills/verify-cleffy';

export const NOTEBOOK_BOOT = 'CLEFFY_QA_MODE=notebook npm run qa:boot';
export const NOTEBOOK_DOCTOR = 'CLEFFY_QA_MODE=notebook npm run qa:doctor';
export const NOTEBOOK_RECOVER = 'CLEFFY_QA_MODE=notebook npm run qa:recover';
export const NOTEBOOK_OK = [
    'OK lane mode',
    'OK tools',
    'OK app',
    'OK api',
    'OK function',
    'OK functions env',
    'OK seeded score',
];

export const readRepo = (path: string) => readFileSync(join(ROOT, path), 'utf8');
export const section = (markdown: string, title: string, level = 2) => {
    const mark = '#'.repeat(level);
    const [, body = ''] = `\n${markdown}`.split(`\n${mark} ${title}\n`);
    return body.split(new RegExp(`^#{2,${level}} `, 'm'))[0] ?? '';
};
export const fenced = (markdown: string, language: string) =>
    [...markdown.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)]
        .filter(([, tag]) => tag === language)
        .flatMap(([, , body = '']) => body.split('\n').filter(Boolean));
export const skillCommands = (title: string) => {
    const body = section(readRepo(`${SKILL_DIR}/SKILL.md`), title);
    return {
        standard: fenced(body.split(/^### /m)[0] ?? '', 'bash'),
        notebook: fenced(section(body, 'Notebook-only mode', 3), 'bash'),
    };
};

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

export async function getClosedPort(): Promise<number> {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

export function runCommand(
    file: string,
    args: string[],
    env: Record<string, string | undefined>,
    cwd = ROOT,
    timeout = 30_000,
): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(file, args, { cwd, env, timeout }, (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') return reject(error);
            resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
        });
    });
}

export async function resolveBinary(name: string): Promise<string> {
    const res = await runCommand('/bin/sh', ['-c', `command -v ${name}`], {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
    });
    const found = res.stdout.trim();
    if (res.status !== 0 || !found) throw new Error(`Could not locate ${name} on PATH`);
    return found;
}

const VITE_STUB = `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.FIXTURE_VITE_ENV, Object.keys(process.env).join('\\n') + '\\n');
const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
require('node:http')
    .createServer((_req, res) => res.end('ok'))
    .on('error', () => process.exit(1))
    .listen(Number(flag('--port')), flag('--host'));
`;

const FUNCTIONS_STUB = `
const fs = require('node:fs');
const urlFile = process.argv[2];
const server = require('node:http').createServer((req, res) => {
    res.writeHead(req.method === 'OPTIONS' && req.url === '/functions/v1/imslp-search' ? 204 : 404);
    res.end();
});
server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(urlFile + '.tmp', 'http://127.0.0.1:' + server.address().port + '\\n');
    fs.renameSync(urlFile + '.tmp', urlFile);
});
`;

const PROVIDER_NAME = /^(ANTHROPIC|STRIPE|RESEND)_/;
const isProviderName = (name: string) => PROVIDER_NAME.test(name) || REQUIRED_SETTINGS.includes(name);
const BAD_MODE = 'FAILED lane-mode: CLEFFY_QA_MODE must be standard, non-ai or notebook';

function isLive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function kill(pid: number) {
    for (const target of [-pid, pid]) {
        try {
            process.kill(target, 'SIGKILL');
        } catch {
            continue;
        }
    }
}

async function makePdf(pages: number): Promise<Buffer> {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage();
    return Buffer.from(await pdf.save());
}

/**
 * The lane cases take about two minutes run one after another, and Vitest shards
 * whole files, so each part is its own test file: `lane` in notebookLane.test.ts,
 * `restart` in notebookLaneRestart.test.ts, `controls` in notebookLaneControls.test.ts.
 */
export function describeNotebookLane(part: 'lane' | 'restart' | 'controls') {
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
                writeFileSync(
                    join(laneDir, 'start.json'),
                    `${JSON.stringify({ env: { API_URL: apiUrl, ANON_KEY } })}\n`,
                );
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

        if (part === 'lane') {
            it(
                'passes a recorded notebook lane with no provider settings and no stripe',
                { timeout: 30_000 },
                async () => {
                    stubLane({ mode: 'notebook' });
                    const pathEnv = buildPath();
                    await assertAbsentOnPath('stripe', pathEnv);

                    const result = await runDoctor({ CLEFFY_QA_MODE: 'notebook' }, pathEnv);
                    const lines = linesOf(result.stdout);

                    expect(result.status, result.stderr).toBe(0);
                    expect(lines).toEqual(NOTEBOOK_OK);
                    for (const line of lines) {
                        expect(line).not.toMatch(/stripe|setting/i);
                    }
                },
            );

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
                        line.startsWith(
                            `FAIL function: OPTIONS http://127.0.0.1:${closedPort}/functions/v1/imslp-search`,
                        ),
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
                    expect(result.stdout).toBe('FAIL lane mode: CLEFFY_QA_MODE must be standard, non-ai or notebook\n');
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
        }

        describe('notebook boot and recovery', () => {
            let tree: string;
            let calls: string;
            let denoEnv: string;
            let viteEnv: string;
            let port: number;
            let env: Record<string, string>;

            const writeExecutable = (file: string, content: string) => {
                writeFileSync(file, content);
                chmodSync(file, 0o755);
            };

            const lanePid = (name: string) => Number(readFileSync(join(laneDir, `${name}.pid`), 'utf8').trim());

            const runInTree = (file: string, args: string[], extraEnv: Record<string, string | undefined>) => {
                const log = join(dir, 'launch.log');
                const fd = openSync(log, 'w');
                const child = spawn(file, args, {
                    cwd: tree,
                    env: { ...env, ...extraEnv },
                    stdio: ['ignore', fd, fd],
                });
                closeSync(fd);
                return new Promise<{ status: number | null; output: string }>((resolve) =>
                    child.on('exit', (status) => resolve({ status, output: readFileSync(log, 'utf8') })),
                );
            };

            const launch = (script: 'qa:boot' | 'qa:recover', extraEnv: Record<string, string | undefined> = {}) =>
                runInTree('npm', ['run', '-s', script], extraEnv);

            const runTreeDoctor = (extraEnv: Record<string, string | undefined> = {}) =>
                runCommand('bash', ['scripts/qa/doctor.sh'], { ...env, ...extraEnv }, tree);

            const readyLine = () => `READY http://127.0.0.1:${port} ${apiUrl}\n`;

            const expectNotebookLane = async () => {
                expect(readFileSync(join(laneDir, 'supabase/functions/.env'), 'utf8')).toBe(
                    `APP_URL=http://127.0.0.1:${port}\n`,
                );
                expect(readFileSync(join(laneDir, 'lane.mode'), 'utf8')).toBe(
                    `mode=notebook\nroot=${realpathSync(tree)}\n`,
                );
                expect(storedPdf?.equals(fixturePdf)).toBe(true);
                const doctor = await runTreeDoctor();
                expect(doctor.status, doctor.stdout).toBe(0);
                expect(linesOf(doctor.stdout)).toEqual(NOTEBOOK_OK);
            };

            beforeEach(async () => {
                storedPdf = null;
                tree = join(dir, 'tree');
                calls = join(dir, 'calls.log');
                denoEnv = join(dir, 'deno-env.txt');
                viteEnv = join(dir, 'vite-env.txt');
                port = await getClosedPort();

                mkdirSync(join(tree, 'scripts/qa'), { recursive: true });
                mkdirSync(join(tree, 'supabase/functions'), { recursive: true });
                for (const file of [
                    'boot-lane.sh',
                    'lane-lib.sh',
                    'doctor.sh',
                    'recover.sh',
                    'prepare-worktree.sh',
                    'prepare-seeded-score.mjs',
                    'required-settings.txt',
                ]) {
                    copyFileSync(join(ROOT, 'scripts/qa', file), join(tree, 'scripts/qa', file));
                }
                const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
                    scripts: Record<string, string>;
                };
                writeFileSync(
                    join(tree, 'package.json'),
                    JSON.stringify({
                        name: 'fixture',
                        scripts: {
                            'qa:boot': scripts['qa:boot'],
                            'qa:doctor': scripts['qa:doctor'],
                            'qa:recover': scripts['qa:recover'],
                        },
                    }),
                );
                writeFileSync(join(tree, 'package-lock.json'), '{}\n');
                writeFileSync(join(tree, 'supabase/config.toml'), '[api]\nport = 54321\n');
                writeFileSync(join(tree, 'supabase/functions/deno.json'), '{}\n');
                mkdirSync(join(tree, 'node_modules/vite/dist/node'), { recursive: true });
                mkdirSync(join(tree, 'node_modules/.bin'), { recursive: true });
                writeFileSync(join(tree, 'node_modules/vite/dist/node/index.js'), '');
                writeExecutable(join(tree, 'node_modules/.bin/vite'), VITE_STUB);
                symlinkSync(join(ROOT, 'node_modules/pdf-lib'), join(tree, 'node_modules/pdf-lib'));

                const bin = join(dir, 'bin');
                mkdirSync(bin);
                symlinkSync(process.execPath, join(bin, 'node'));
                symlinkSync(curlPath, join(bin, 'curl'));
                symlinkSync(await resolveBinary('npm'), join(bin, 'npm'));
                const stub = (name: string, body: string) =>
                    writeExecutable(
                        join(bin, name),
                        `#!/usr/bin/env bash\necho "${name} $1" >>"$FIXTURE_CALLS"\n${body}\n`,
                    );
                stub(
                    'supabase',
                    `[ "\${FIXTURE_FAIL:-}" = supabase ] && exit 1\n[ "$1" = start ] && echo '${JSON.stringify({ env: { API_URL: apiUrl, ANON_KEY } })}'\nexit 0`,
                );
                const functionsStub = join(dir, 'functions-stub.cjs');
                writeFileSync(functionsStub, FUNCTIONS_STUB);
                stub(
                    'deno',
                    `[ "$FIXTURE_FAIL" = deno ] && exit 1
compgen -e >"$FIXTURE_DENO_ENV"
exec node '${functionsStub}' "\${@: -1}"`,
                );
                writeExecutable(join(bin, 'id'), '#!/bin/sh\necho 1000\n');

                const pathEnv = `${bin}:/usr/bin:/bin`;
                env = {
                    PATH: pathEnv,
                    HOME: dir,
                    npm_config_update_notifier: 'false',
                    CLEFFY_QA_MODE: 'notebook',
                    CLEFFY_QA_LANE_DIR: laneDir,
                    CLEFFY_QA_APP_PORT: String(port),
                    FIXTURE_CALLS: calls,
                    FIXTURE_DENO_ENV: denoEnv,
                    FIXTURE_VITE_ENV: viteEnv,
                };
                await assertAbsentOnPath('stripe', pathEnv);
            });

            afterEach(() => {
                for (const name of ['functions', 'vite', 'stripe-listen']) {
                    if (existsSync(join(laneDir, `${name}.pid`))) kill(lanePid(name));
                }
            });

            if (part === 'lane') {
                it(
                    'notebook cold start reaches READY with no stripe and no provider settings',
                    { timeout: 120_000 },
                    async () => {
                        const boot = await launch('qa:boot');

                        expect(boot.status, boot.output).toBe(0);
                        expect(boot.output).toContain('[boot-lane] seeded-score\n');
                        expect(boot.output.endsWith(readyLine())).toBe(true);
                        expect(readFileSync(calls, 'utf8')).not.toMatch(/^stripe/m);
                        await expectNotebookLane();
                    },
                );

                it(
                    'replays the verify-cleffy notebook commands without credentials',
                    { timeout: 180_000 },
                    async () => {
                        const replay = (command: string, inherited?: string) =>
                            runInTree('bash', ['-c', command], { CLEFFY_QA_MODE: inherited });
                        const checks = (output: string) => linesOf(output).filter((line) => /^(OK|FAIL) /.test(line));
                        const lane = () => ({
                            record: readFileSync(join(laneDir, 'lane.mode'), 'utf8'),
                            pids: ['vite', 'functions'].map(lanePid),
                        });
                        const expectReady = ({ status, output }: { status: number | null; output: string }) => {
                            expect(status, output).toBe(0);
                            expect(output).toContain('[boot-lane] seeded-score\n');
                            expect(output.endsWith(readyLine())).toBe(true);
                            expect(lane().record).toBe(`mode=notebook\nroot=${realpathSync(tree)}\n`);
                            expect(lane().pids.every(isLive)).toBe(true);
                            for (const dump of [denoEnv, viteEnv]) {
                                const names = linesOf(readFileSync(dump, 'utf8'));
                                expect(names).toContain('PATH');
                                expect(names.filter(isProviderName)).toEqual([]);
                            }
                        };
                        const expectHealthy = ({ status, output }: { status: number | null; output: string }) => {
                            expect(status, output).toBe(0);
                            expect(checks(output)).toEqual(NOTEBOOK_OK);
                        };
                        const launchSection = skillCommands('Launch');
                        const doctorSection = skillCommands('Doctor');
                        const [boot = '', doctor = '', recover = '', doctorAgain = ''] = [
                            ...launchSection.notebook,
                            ...doctorSection.notebook,
                        ];
                        const [standardBoot = ''] = launchSection.standard;
                        const [standardDoctor = '', standardRecover = ''] = doctorSection.standard;
                        expect(Object.keys(env).filter(isProviderName)).toEqual([]);

                        expectReady(await replay(boot));
                        expectHealthy(await replay(doctor));
                        const beforeRecovery = lane();
                        expectReady(await replay(recover));
                        expect(beforeRecovery.pids.some(isLive)).toBe(false);
                        expectHealthy(await replay(doctorAgain));

                        const recovered = lane();
                        const expectRefused = ({ status, output }: { status: number | null; output: string }) => {
                            expect(status, output).toBe(1);
                            expect(output).toContain('FAILED stripe-key: STRIPE_SECRET_KEY_TEST unset\n');
                            expect(output).not.toMatch(/READY|\[boot-lane\]/);
                        };
                        for (const inherited of [undefined, 'notebook']) {
                            expectRefused(await replay(standardBoot, inherited));
                            const failedDoctor = await replay(standardDoctor, inherited);
                            expect(failedDoctor.status, failedDoctor.output).toBe(1);
                            expect(checks(failedDoctor.output)).toEqual(
                                expect.arrayContaining([
                                    'FAIL lane mode: lane.mode records mode=notebook, not standard',
                                    'FAIL setting ANTHROPIC_API_KEY: unset',
                                ]),
                            );
                        }
                        expect(lane()).toEqual(recovered);
                        expectHealthy(await replay(doctorAgain));
                        expectRefused(await replay(standardRecover, 'notebook'));
                        expect(existsSync(join(laneDir, 'lane.mode'))).toBe(false);
                        expect(readFileSync(calls, 'utf8')).not.toMatch(/^stripe/m);
                    },
                );

                it(
                    'prepares an install that has only Vite, then fails the step that needs more',
                    { timeout: 60_000 },
                    async () => {
                        unlinkSync(join(tree, 'node_modules/pdf-lib'));
                        const [prepare = ''] = fenced(section(readRepo(NOTEBOOK_DOC), 'Preparation'), 'bash');

                        const prepared = await runInTree('bash', ['-c', prepare], {});
                        expect(prepared.status, prepared.output).toBe(0);
                        const boot = await launch('qa:boot');
                        expect(boot.status, boot.output).toBe(1);
                        expect(boot.output).toContain('FAILED seeded-score');
                        expect(boot.output).toContain("Cannot find package 'pdf-lib'");
                        expect(boot.output).not.toContain('READY');
                    },
                );

                it(
                    'notebook cold start with provider settings set passes no provider name',
                    { timeout: 120_000 },
                    async () => {
                        const providerEnv: Record<string, string> = {
                            ANTHROPIC_BASE_URL: 'provider-value-ANTHROPIC_BASE_URL',
                            STRIPE_API_KEY: 'provider-value-STRIPE_API_KEY',
                            RESEND_FROM: 'provider-value-RESEND_FROM',
                        };
                        for (const name of REQUIRED_SETTINGS) providerEnv[name] = `provider-value-${name}`;
                        providerEnv.STRIPE_SECRET_KEY_TEST = 'sk_test_fixture';
                        providerEnv.TURNSTILE_SECRET_KEY = TURNSTILE_SECRET;
                        providerEnv.VITE_TURNSTILE_SITE_KEY = TURNSTILE_SITE;

                        const boot = await launch('qa:boot', providerEnv);

                        expect(boot.status, boot.output).toBe(0);
                        expect(boot.output.endsWith(readyLine())).toBe(true);
                        expect(readFileSync(join(laneDir, 'supabase/functions/.env'), 'utf8')).toBe(
                            `APP_URL=http://127.0.0.1:${port}\n`,
                        );
                        for (const dump of [denoEnv, viteEnv]) {
                            const names = readFileSync(dump, 'utf8').split('\n').filter(Boolean);
                            expect(names).toContain('PATH');
                            expect(names.filter((name) => PROVIDER_NAME.test(name) || name in providerEnv)).toEqual([]);
                        }
                        const logs = readdirSync(join(laneDir, 'logs')).map((file) =>
                            readFileSync(join(laneDir, 'logs', file), 'utf8'),
                        );
                        for (const text of [boot.output, ...logs]) {
                            expect(text).not.toContain('provider-value-');
                            expect(text).not.toContain('sk_test_fixture');
                        }
                    },
                );

                it(
                    'notebook cold start drops required-settings.txt names when CLEFFY_QA_SETTINGS_DOC lists others',
                    { timeout: 120_000 },
                    async () => {
                        const doc = join(dir, 'short-settings.txt');
                        writeFileSync(doc, 'ANTHROPIC_API_KEY\n');

                        const boot = await launch('qa:boot', {
                            CLEFFY_QA_SETTINGS_DOC: doc,
                            TURNSTILE_SECRET_KEY: 'dummy',
                            VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY: 'dummy',
                            VITE_TURNSTILE_SITE_KEY: 'dummy',
                        });

                        expect(boot.status, boot.output).toBe(0);
                        expect(boot.output.endsWith(readyLine())).toBe(true);
                        for (const dump of [denoEnv, viteEnv]) {
                            const names = readFileSync(dump, 'utf8').split('\n').filter(Boolean);
                            expect(names).toContain('PATH');
                            expect(names.filter((name) => REQUIRED_SETTINGS.includes(name))).toEqual([]);
                        }
                    },
                );

                it(
                    'notebook boot and recovery stop only a stripe listener this lane owns',
                    { timeout: 180_000 },
                    async () => {
                        const spawnDetached = (args: string[]) => {
                            const child = spawn('bash', args, { detached: true, stdio: 'ignore' });
                            child.unref();
                            return child.pid as number;
                        };
                        mkdirSync(laneDir, { recursive: true });
                        const strangers: number[] = [];
                        try {
                            for (const script of ['qa:boot', 'qa:recover'] as const) {
                                const stranger = spawnDetached(['-c', 'sleep 60; :']);
                                strangers.push(stranger);
                                writeFileSync(join(laneDir, 'stripe-listen.pid'), `${stranger}\n`);

                                const result = await launch(script);

                                expect(result.status, result.output).toBe(0);
                                expect(result.output.endsWith(readyLine())).toBe(true);
                                expect(isLive(stranger), `${script} stopped an unowned process`).toBe(true);
                                expect(existsSync(join(laneDir, 'stripe-listen.pid'))).toBe(false);
                            }

                            const owned = spawnDetached([
                                '-c',
                                'sleep 60; :',
                                join(laneDir, 'stripe-listen'),
                                'listen',
                                '--all-snapshot',
                                '--forward-to',
                                'http://127.0.0.1:9/functions/v1/stripe-webhook',
                            ]);
                            strangers.push(owned);
                            writeFileSync(join(laneDir, 'stripe-listen.pid'), `${owned}\n`);

                            const recover = await launch('qa:recover');

                            expect(recover.status, recover.output).toBe(0);
                            expect(isLive(owned)).toBe(false);
                        } finally {
                            strangers.forEach(kill);
                        }
                    },
                );

                it(
                    'unknown CLEFFY_QA_MODE fails boot and recover before any lane step',
                    { timeout: 180_000 },
                    async () => {
                        const boot = await launch('qa:boot');
                        expect(boot.status, boot.output).toBe(0);
                        const pids = [lanePid('vite'), lanePid('functions')];
                        const callsBefore = readFileSync(calls, 'utf8');
                        const record = readFileSync(join(laneDir, 'lane.mode'), 'utf8');

                        for (const mode of ['', 'bogus', 'Notebook']) {
                            for (const script of ['qa:boot', 'qa:recover'] as const) {
                                const result = await launch(script, { CLEFFY_QA_MODE: mode });
                                expect(result.status, `${script} ${mode}`).not.toBe(0);
                                expect(result.output).toBe(`${BAD_MODE}\n`);
                            }
                        }

                        expect(readFileSync(calls, 'utf8')).toBe(callsBefore);
                        expect(pids.every(isLive)).toBe(true);
                        expect(readFileSync(join(laneDir, 'lane.mode'), 'utf8')).toBe(record);
                        await expectNotebookLane();
                    },
                );
            }

            if (part !== 'lane') {
                describe('restart matrix', { timeout: 120_000 }, () => {
                    const git = (...args: string[]) => execFileSync('git', args, { cwd: tree, env, encoding: 'utf8' });
                    const treeStatus = () => git('status', '--porcelain', '--untracked-files=all');
                    const settings = Object.fromEntries(REQUIRED_SETTINGS.map((name) => [name, 'qa-placeholder']));
                    const servedPage = async () => (await fetch(`http://127.0.0.1:${port}/`)).text();

                    const standardEnv = () => {
                        const standardBin = join(dir, 'standard-bin');
                        mkdirSync(standardBin, { recursive: true });
                        writeExecutable(
                            join(standardBin, 'stripe'),
                            `#!/bin/sh
echo "stripe $1" >>"$FIXTURE_CALLS"
if [ "$2" = --print-secret ]; then
    echo whsec_fixture
    exit 0
fi
echo 'Ready!'
exec sleep 300
`,
                        );
                        return {
                            ...settings,
                            CLEFFY_QA_MODE: 'standard',
                            PATH: `${standardBin}:${env.PATH}`,
                            STRIPE_SECRET_KEY_TEST: 'sk_test_fixture',
                            TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
                            VITE_TURNSTILE_SITE_KEY: TURNSTILE_SITE,
                        };
                    };

                    beforeEach(() => {
                        git('init', '-q');
                        git('add', '-f', '.');
                        git('-c', 'user.name=QA', '-c', 'user.email=qa@cleffy.test', 'commit', '-qm', 'Fixture');
                    });

                    afterEach(() => {
                        expect(treeStatus()).toBe('');
                    });

                    const coldBoot = async (
                        mode: 'notebook' | 'standard' | 'non-ai' = 'notebook',
                        bootEnv: Record<string, string | undefined> = mode === 'standard' ? standardEnv() : {},
                    ) => {
                        writeFileSync(calls, '');
                        const boot = await launch('qa:boot', bootEnv);
                        expect(boot.status, boot.output).toBe(0);
                        expect(boot.output.match(/^READY .*$/gm)).toEqual([readyLine().trim()]);
                        expect(treeStatus()).toBe('');
                        const log = linesOf(readFileSync(calls, 'utf8'));
                        expect(log).toContain('supabase start');
                        expect(readFileSync(join(laneDir, 'lane.mode'), 'utf8')).toBe(
                            `mode=${mode}\nroot=${realpathSync(tree)}\n`,
                        );
                        if (mode !== 'notebook') {
                            expect(log).toContain('stripe listen');
                            expect(isLive(lanePid('stripe-listen'))).toBe(true);
                        } else {
                            expect(log.some((line) => line.startsWith('stripe'))).toBe(false);
                        }
                        const vite = lanePid('vite');
                        const functions = lanePid('functions');
                        expect(isLive(vite)).toBe(true);
                        expect(isLive(functions)).toBe(true);
                        return { vite, functions };
                    };

                    if (part === 'restart') {
                        it('reuses a healthy notebook without restarting Vite or functions', async () => {
                            const { vite, functions } = await coldBoot();
                            writeFileSync(calls, '');

                            const reuse = await launch('qa:boot');

                            expect(reuse.status, reuse.output).toBe(0);
                            expect(reuse.output).toBe(readyLine());
                            expect(readFileSync(calls, 'utf8')).toBe('');
                            expect(lanePid('vite')).toBe(vite);
                            expect(lanePid('functions')).toBe(functions);
                            expect(isLive(vite)).toBe(true);
                            expect(isLive(functions)).toBe(true);
                            expect(await servedPage()).toBe('ok');
                        });

                        it('recovers in notebook mode within 30 seconds and stops both owned processes', async () => {
                            const { vite, functions } = await coldBoot();
                            writeFileSync(calls, '');

                            const start = performance.now();
                            const recover = await launch('qa:recover');
                            expect(performance.now() - start).toBeLessThan(30_000);

                            expect(recover.status, recover.output).toBe(0);
                            expect(recover.output).toContain('[boot-lane] seeded-score\n');
                            expect(recover.output.endsWith(readyLine())).toBe(true);
                            expect(isLive(vite)).toBe(false);
                            expect(isLive(functions)).toBe(false);
                            expect(lanePid('vite')).not.toBe(vite);
                            expect(lanePid('functions')).not.toBe(functions);
                            expect(isLive(lanePid('vite'))).toBe(true);
                            expect(isLive(lanePid('functions'))).toBe(true);
                            expect(readFileSync(calls, 'utf8')).toMatch(/^supabase stop\nsupabase start\n/);
                            await expectNotebookLane();
                        });

                        it('cold starts from standard to notebook and stops the owned Stripe listener', async () => {
                            const { vite } = await coldBoot('standard');
                            const stripe = lanePid('stripe-listen');

                            const next = await coldBoot();

                            expect(next.vite).not.toBe(vite);
                            expect(isLive(vite)).toBe(false);
                            expect(isLive(stripe)).toBe(false);
                            expect(existsSync(join(laneDir, 'stripe-listen.pid'))).toBe(false);
                            await expectNotebookLane();
                        });

                        it('cold starts from notebook to standard with a Stripe listener', async () => {
                            const { vite } = await coldBoot();

                            const next = await coldBoot('standard');

                            expect(next.vite).not.toBe(vite);
                            expect(isLive(vite)).toBe(false);
                        });

                        it.each(['another root', 'a stale start.json'])('cold starts with %s', async (state) => {
                            const { vite } = await coldBoot();
                            if (state === 'another root') {
                                writeFileSync(join(laneDir, 'lane.mode'), 'mode=notebook\nroot=/elsewhere\n');
                            } else {
                                const API_URL = `http://127.0.0.1:${await getClosedPort()}`;
                                writeFileSync(
                                    join(laneDir, 'start.json'),
                                    JSON.stringify({ env: { API_URL, ANON_KEY } }),
                                );
                            }

                            await coldBoot();

                            expect(isLive(vite)).toBe(false);
                            await expectNotebookLane();
                        });

                        it.each([
                            ['supabase', 'supabase'],
                            ['deno', 'functions-start'],
                        ])('a failed cold boot at %s leaves no lane.mode', async (tool, step) => {
                            mkdirSync(laneDir, { recursive: true });
                            writeFileSync(join(laneDir, 'lane.mode'), 'mode=notebook\nroot=/elsewhere\n');
                            if (tool === 'deno')
                                writeExecutable(join(dir, 'bin/sleep'), '#!/bin/sh\nexec /bin/sleep 0.05\n');

                            const boot = await launch('qa:boot', { FIXTURE_FAIL: tool });

                            expect(boot.status, boot.output).toBe(1);
                            expect(boot.output).toContain(`FAILED ${step}`);
                            expect(readFileSync(calls, 'utf8')).toContain(`${tool} `);
                            expect(boot.output).not.toContain('READY');
                            expect(existsSync(join(laneDir, 'lane.mode'))).toBe(false);
                        });

                        it('refuses a foreign listener on boot and recover without signalling it', async () => {
                            const { vite } = await coldBoot();
                            kill(vite);
                            await expect.poll(() => isLive(vite), { timeout: 4_000 }).toBe(false);
                            const signals = join(dir, 'signals.log');
                            const server = `
const fs = require('node:fs');
for (const signal of ['SIGTERM', 'SIGHUP']) {
    process.on(signal, () => fs.appendFileSync(process.argv[1], signal));
}
require('node:http').createServer((_req, res) => res.end('stranger'))
    .listen(Number(process.argv[2]), '127.0.0.1');
`;
                            const stranger = spawn(process.execPath, ['-e', server, signals, String(port)], {
                                detached: true,
                                stdio: 'ignore',
                                env,
                            });
                            if (!stranger.pid) throw new Error('Failed to start foreign listener');
                            try {
                                await expect.poll(servedPage, { timeout: 4_000 }).toBe('stranger');
                                for (const script of ['qa:boot', 'qa:recover'] as const) {
                                    writeFileSync(join(laneDir, 'vite.pid'), `${stranger.pid}\n`);
                                    const result = await launch(script);

                                    expect(result.status, result.output).toBe(1);
                                    expect(result.output).toContain(
                                        `FAILED vite-start: something this lane did not start answers at http://127.0.0.1:${port}`,
                                    );
                                    expect(result.output).not.toContain('READY');
                                    expect(existsSync(join(laneDir, 'lane.mode'))).toBe(false);
                                    expect(isLive(stranger.pid)).toBe(true);
                                    expect(await servedPage()).toBe('stranger');
                                    expect(existsSync(signals)).toBe(false);
                                }
                            } finally {
                                kill(stranger.pid);
                            }
                        });

                        it('qa:boot refuses symlinked node_modules before starting services', async () => {
                            const modules = join(tree, 'node_modules');
                            const outside = join(dir, 'modules');
                            renameSync(modules, outside);
                            symlinkSync(outside, modules);
                            const before = treeStatus();

                            const boot = await launch('qa:boot');

                            expect(boot.status, boot.output).toBe(1);
                            expect(boot.output).toContain(
                                'FAILED worktree-prepare: node_modules is a symlink; refusing to use or replace it',
                            );
                            expect(existsSync(calls)).toBe(false);
                            expect(treeStatus()).toBe(before);
                            expect(realpathSync(modules)).toBe(realpathSync(outside));
                            unlinkSync(modules);
                            renameSync(outside, modules);
                        });

                        it('forwards notebook mode and no provider settings through root re-exec', async () => {
                            const stub = (name: string, body: string) =>
                                writeExecutable(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
                            stub('id', 'case "$HOME" in */lane-home) echo 1000 ;; *) echo 0 ;; esac');
                            stub('getent', 'echo "$2:x:1000:1000::$HOME/lane-home:/bin/sh"');
                            stub('useradd', 'echo useradd >>"$FIXTURE_CALLS"');
                            stub('chown', 'echo chown >>"$FIXTURE_CALLS"');
                            stub('chmod', '[ "$1" = o+x ] || exec /bin/chmod "$@"');
                            stub(
                                'runuser',
                                `
echo "runuser $*" >>"$FIXTURE_CALLS"
shift 3
if [ "$1" = test ]; then exec "$@"; fi
[ "$1" = env ] && [ "$2" = -i ] || exit 1
shift 2
exec env -i FIXTURE_CALLS="$FIXTURE_CALLS" FIXTURE_DENO_ENV="$FIXTURE_DENO_ENV" \\
    FIXTURE_VITE_ENV="$FIXTURE_VITE_ENV" "$@"
`,
                            );

                            const boot = await runCommand(
                                'bash',
                                ['scripts/qa/boot-lane.sh'],
                                { ...env, ...settings },
                                tree,
                            );

                            expect(boot.status, boot.stderr).toBe(0);
                            expect(boot.stdout.endsWith(readyLine())).toBe(true);
                            const execs = linesOf(readFileSync(calls, 'utf8')).filter((line) =>
                                line.includes(' -- env -i '),
                            );
                            expect(execs).toHaveLength(1);
                            expect(execs[0]).toContain('CLEFFY_QA_MODE=notebook');
                            for (const name of REQUIRED_SETTINGS) expect(execs[0]).not.toContain(`${name}=`);
                            await expectNotebookLane();
                        });
                    }

                    if (part === 'controls') {
                        describe('negative controls', () => {
                            const defaultEnv = () => ({ ...standardEnv(), CLEFFY_QA_MODE: undefined });

                            const pathWithout = async (tool: string) => {
                                const bin = join(dir, 'bin');
                                const filtered = join(dir, `bin-without-${tool}`);
                                mkdirSync(filtered);
                                for (const name of readdirSync(bin)) {
                                    if (name !== tool) symlinkSync(join(bin, name), join(filtered, name));
                                }
                                const pathEnv = `${filtered}:/usr/bin:/bin`;
                                await assertAbsentOnPath(tool, pathEnv);
                                return pathEnv;
                            };

                            const expectOnlyDoctorFailure = async (
                                failure: RegExp,
                                extraEnv: Record<string, string> = {},
                            ) => {
                                expect(await servedPage()).toBe('ok');
                                const doctor = await runTreeDoctor(extraEnv);
                                const lines = linesOf(doctor.stdout);
                                expect(doctor.status).toBe(1);
                                expect(lines).toContain('OK app');
                                expect(lines.filter((line) => !line.startsWith('OK '))).toEqual([
                                    expect.stringMatching(failure),
                                ]);
                            };

                            it.each(['deno', 'supabase'])(
                                'fails boot and doctor without %s while the app answers',
                                async (tool) => {
                                    const { vite, functions } = await coldBoot();
                                    writeFileSync(calls, '');
                                    const PATH = await pathWithout(tool);

                                    const boot = await launch('qa:boot', { PATH });

                                    expect(boot.status, boot.output).toBe(1);
                                    expect(boot.output).toMatch(
                                        new RegExp(`^FAILED lane-tools: .* cannot run ${tool} from PATH`),
                                    );
                                    expect(boot.output).not.toContain('READY');
                                    expect(readFileSync(calls, 'utf8')).toBe('');
                                    expect([vite, functions].every(isLive)).toBe(true);
                                    await expectOnlyDoctorFailure(new RegExp(`^FAIL tools: missing ${tool}$`), {
                                        PATH,
                                    });
                                },
                            );

                            it('fails doctor after the functions server dies, then boot starts a new one', async () => {
                                const { functions } = await coldBoot();
                                kill(functions);
                                await expect.poll(() => isLive(functions), { timeout: 4_000 }).toBe(false);

                                await expectOnlyDoctorFailure(/^FAIL function: OPTIONS .* returned 000$/);

                                const next = await coldBoot();

                                expect(readFileSync(calls, 'utf8')).toContain('deno run\n');
                                expect(next.functions).not.toBe(functions);
                                await expectNotebookLane();
                            });

                            it('fails doctor when the score object is removed while the app answers', async () => {
                                await coldBoot();
                                storedPdf = null;

                                await expectOnlyDoctorFailure(/^FAIL seeded score: missing:/);
                            });

                            it('fails doctor and boot on an unrelated score object without replacing it', async () => {
                                await coldBoot();
                                storedPdf = unrelatedPdf;

                                await expectOnlyDoctorFailure(/^FAIL seeded score: unrelated_existing_object:/);
                                const boot = await launch('qa:boot');

                                expect(boot.status, boot.output).toBe(1);
                                expect(boot.output).toContain('FAILED seeded-score');
                                expect(boot.output).not.toContain('READY');
                                expect(existsSync(join(laneDir, 'lane.mode'))).toBe(false);
                                expect(storedPdf.equals(unrelatedPdf)).toBe(true);
                                expect(await servedPage()).toBe('ok');
                            });

                            it.each([
                                [
                                    'the stripe CLI',
                                    () => ({ PATH: env.PATH }),
                                    /^FAILED lane-tools: .* cannot run stripe from PATH/,
                                ],
                                [
                                    'STRIPE_SECRET_KEY_TEST',
                                    () => ({ STRIPE_SECRET_KEY_TEST: undefined }),
                                    /^FAILED stripe-key: STRIPE_SECRET_KEY_TEST unset$/m,
                                ],
                            ])(
                                'default boot fails without %s before any lane step',
                                async (_label, without, failure) => {
                                    const boot = await launch('qa:boot', { ...defaultEnv(), ...without() });

                                    expect(boot.status, boot.output).toBe(1);
                                    expect(boot.output).toMatch(failure);
                                    expect(boot.output).not.toContain('READY');
                                    expect(existsSync(calls)).toBe(false);
                                    expect(existsSync(laneDir)).toBe(false);
                                },
                            );

                            it('non-ai drops only the Anthropic key across boot and recovery', async () => {
                                const nonAi = {
                                    ...standardEnv(),
                                    CLEFFY_QA_MODE: 'non-ai',
                                    ANTHROPIC_API_KEY: undefined,
                                };
                                const check = async () => {
                                    const doctor = await runTreeDoctor(nonAi);
                                    expect(doctor.status, doctor.stdout).toBe(0);
                                    expect(doctor.stdout).not.toContain('ANTHROPIC_API_KEY');
                                    for (const name of REQUIRED_SETTINGS) {
                                        if (name !== 'ANTHROPIC_API_KEY')
                                            expect(doctor.stdout).toContain(`OK setting ${name}`);
                                    }
                                    expect(doctor.stdout).toContain('OK stripe listener');
                                    for (const file of [denoEnv, viteEnv, join(laneDir, 'supabase/functions/.env')]) {
                                        expect(readFileSync(file, 'utf8')).not.toContain('ANTHROPIC_API_KEY=');
                                    }
                                };
                                await coldBoot('non-ai', nonAi);
                                await check();
                                const recover = await launch('qa:recover', { ...nonAi, ANTHROPIC_API_KEY: 'fixture' });
                                expect(recover.status, recover.output).toBe(0);
                                await check();

                                const missing = await runTreeDoctor({ ...nonAi, RESEND_API_KEY: undefined });
                                expect(missing.status).toBe(1);
                                expect(missing.stdout).toContain('FAIL setting RESEND_API_KEY: unset');
                                const mismatch = await runTreeDoctor(standardEnv());
                                expect(mismatch.status).toBe(1);
                                expect(mismatch.stdout).toContain(
                                    'FAIL lane mode: lane.mode records mode=non-ai, not standard',
                                );
                                rmSync(join(laneDir, 'lane.mode'));
                                const unbound = await runTreeDoctor(nonAi);
                                expect(unbound.status).toBe(1);
                                expect(unbound.stdout).toContain('FAIL lane mode: no ');
                            });

                            it('default doctor fails only on an unset ANTHROPIC_API_KEY after boot and after recovery', async () => {
                                const withoutAiKey = { ...defaultEnv(), ANTHROPIC_API_KEY: undefined };
                                const expectOnlyAiKeyFails = async () => {
                                    const doctor = await runTreeDoctor(withoutAiKey);
                                    expect(doctor.status).toBe(1);
                                    expect(linesOf(doctor.stdout)).toEqual([
                                        'OK lane mode',
                                        'OK app',
                                        'OK api',
                                        'OK function',
                                        'OK stripe listener',
                                        'OK webhook secret',
                                        'OK functions env',
                                        ...REQUIRED_SETTINGS.map((name) =>
                                            name === 'ANTHROPIC_API_KEY'
                                                ? `FAIL setting ${name}: unset`
                                                : `OK setting ${name}`,
                                        ),
                                        'OK stripe key',
                                    ]);
                                };
                                const services = ['vite', 'functions', 'stripe-listen'];

                                await coldBoot('standard', withoutAiKey);
                                await expectOnlyAiKeyFails();
                                const stopped = services.map(lanePid);

                                const recover = await launch('qa:recover', withoutAiKey);

                                expect(recover.status, recover.output).toBe(0);
                                expect(recover.output.endsWith(readyLine())).toBe(true);
                                expect(stopped.some(isLive)).toBe(false);
                                expect(services.map(lanePid).every(isLive)).toBe(true);
                                await expectOnlyAiKeyFails();
                            });
                        });
                    }
                });
            }
        });
    });
}
