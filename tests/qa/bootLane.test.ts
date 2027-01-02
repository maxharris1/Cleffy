import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const BOOT = join(ROOT, 'scripts/qa/boot-lane.sh');
const WHSEC = 'STRIPE_WEBHOOK_SECRET_TEST=whsec_fixture';

const CURL_STUB = `#!/bin/sh
case "$*" in
    *OPTIONS*) printf '\\n204' ;;
    *) printf 200 ;;
esac
`;

const MAIN_HARNESS = `
source "$1"
id() { echo 1000; }
run_step() {
    echo "STEP $1"
    if [ "$1" = env ]; then shift; "$@"; fi
}
main
`;

const WRITE_ENV_HARNESS = 'source "$1"; write_functions_env';

describe('scripts/qa/boot-lane.sh', () => {
    let dir: string;
    let lane: string;
    let envFile: string;
    let listener: ChildProcess | undefined;
    let appPort: number;

    beforeEach(async () => {
        const probe = createServer();
        await new Promise<void>((ready) => probe.listen(0, '127.0.0.1', ready));
        appPort = (probe.address() as AddressInfo).port;
        await new Promise<void>((done) => probe.close(() => done()));
        dir = mkdtempSync(join(tmpdir(), 'boot-lane-'));
        lane = join(dir, 'lane');
        envFile = join(lane, 'supabase/functions/.env');
        writeFileSync(join(dir, 'doc.md'), 'STRIPE_SECRET_KEY_TEST\nRESEND_API_KEY\n');
    });

    afterEach(() => {
        listener?.kill();
        listener = undefined;
        rmSync(dir, { recursive: true, force: true });
    });

    const laneEnv = (env: Record<string, string> = {}) => ({
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        CLEFFY_QA_LANE_DIR: lane,
        CLEFFY_QA_SETTINGS_DOC: join(dir, 'doc.md'),
        CLEFFY_QA_APP_PORT: String(appPort),
        STRIPE_SECRET_KEY_TEST: 'sk_test_fixture',
        RESEND_API_KEY: 're_fixture',
        ...env,
    });

    const bash = (args: string[], env: Record<string, string> = {}) =>
        spawnSync('bash', args, { cwd: ROOT, encoding: 'utf8', env: laneEnv(env), timeout: 60_000 });

    const makeDoctorPassableLane = (env: string) => {
        mkdirSync(join(lane, 'supabase/functions'), { recursive: true });
        mkdirSync(join(dir, 'bin'), { recursive: true });
        writeFileSync(join(dir, 'bin/curl'), CURL_STUB);
        chmodSync(join(dir, 'bin/curl'), 0o755);
        for (const tool of ['supabase', 'deno', 'stripe']) {
            writeFileSync(join(dir, 'bin', tool), '#!/bin/sh\nexit 1\n');
            chmodSync(join(dir, 'bin', tool), 0o755);
        }
        writeFileSync(join(lane, 'start.json'), '{"env":{"API_URL":"http://127.0.0.1:54321"}}\n');
        writeFileSync(join(lane, 'functions.url'), 'http://127.0.0.1:54400\n');
        listener = spawn('sleep', ['300'], { stdio: 'ignore' });
        writeFileSync(join(lane, 'stripe-listen.pid'), `${listener.pid}\n`);
        writeFileSync(envFile, env);
    };

    const envLines = () => readFileSync(envFile, 'utf8').split('\n');

    it('takes the fast path to READY when the lane .env is good', { timeout: 60_000 }, () => {
        makeDoctorPassableLane(`RESEND_API_KEY=re_fixture\nSTRIPE_MODES=test\n${WHSEC}\n`);

        const result = bash(['-c', MAIN_HARNESS, '_', BOOT]);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`READY http://127.0.0.1:${appPort} http://127.0.0.1:54321`);
        expect(result.stdout).not.toContain('STEP ');
    });

    it('takes the fast path while another process answers on the default app port', { timeout: 60_000 }, async () => {
        const occupant: Server = createServer();
        await new Promise<void>((ready) => occupant.once('error', () => ready()).listen(5173, '127.0.0.1', ready));
        try {
            makeDoctorPassableLane(`RESEND_API_KEY=re_fixture\nSTRIPE_MODES=test\n${WHSEC}\n`);

            const result = bash(['-c', MAIN_HARNESS, '_', BOOT]);

            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).not.toContain('STEP ');
        } finally {
            await new Promise<void>((done) => occupant.close(() => done()));
        }
    });

    it.each([
        ['STRIPE_MODES=live', `STRIPE_MODES=live\n${WHSEC}\n`],
        ['a STRIPE_SECRET_KEY_LIVE line', `STRIPE_MODES=test\nSTRIPE_SECRET_KEY_LIVE=sk_live_fixture\n${WHSEC}\n`],
    ])('rewrites a stale .env with %s before it prints READY', { timeout: 60_000 }, (_label, staleEnv) => {
        makeDoctorPassableLane(staleEnv);

        const result = bash(['-c', MAIN_HARNESS, '_', BOOT]);
        const out = result.stdout;

        expect(result.status, result.stderr).toBe(0);
        expect(out).toContain('STEP env');
        expect(out.indexOf('STEP env')).toBeLessThan(out.indexOf('READY '));
        expect(envLines().filter((line) => line.startsWith('STRIPE_MODES='))).toEqual(['STRIPE_MODES=test']);
        expect(envLines().filter((line) => /^STRIPE_\w*LIVE/.test(line))).toEqual([]);
    });

    it('never copies STRIPE_MODES or a STRIPE_*LIVE* setting into .env', { timeout: 60_000 }, () => {
        mkdirSync(join(lane, 'supabase/functions'), { recursive: true });
        writeFileSync(join(dir, 'doc.md'), 'STRIPE_SECRET_KEY_TEST\nSTRIPE_MODES\nSTRIPE_SECRET_KEY_LIVE\n');

        const result = bash(['-c', WRITE_ENV_HARNESS, '_', BOOT], {
            STRIPE_MODES: 'live',
            STRIPE_SECRET_KEY_LIVE: 'sk_live_fixture',
        });

        expect(result.status, result.stderr).toBe(0);
        expect(envLines().filter((line) => line.startsWith('STRIPE_MODES='))).toEqual(['STRIPE_MODES=test']);
        expect(readFileSync(envFile, 'utf8')).not.toContain('STRIPE_SECRET_KEY_LIVE');
    });

    const multilineCases = [
        [
            'an LF in STRIPE_SECRET_KEY_TEST',
            { STRIPE_SECRET_KEY_TEST: 'sk_test_x\nSTRIPE_SECRET_KEY_LIVE=sk_live_y' },
            'FAILED stripe-key: STRIPE_SECRET_KEY_TEST contains a line break',
        ],
        [
            'a CR in STRIPE_SECRET_KEY_TEST',
            { STRIPE_SECRET_KEY_TEST: 'sk_test_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y' },
            'FAILED stripe-key: STRIPE_SECRET_KEY_TEST contains a line break',
        ],
        [
            'a CR in RESEND_API_KEY',
            { RESEND_API_KEY: 're_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y' },
            'FAILED settings: RESEND_API_KEY contains a line break',
        ],
        [
            'an LF in RESEND_API_KEY',
            { RESEND_API_KEY: 're_x\nSTRIPE_SECRET_KEY_LIVE=sk_live_y' },
            'FAILED settings: RESEND_API_KEY contains a line break',
        ],
    ] as const;

    it.each(multilineCases)(
        'refuses to boot with %s before it creates the lane',
        { timeout: 60_000 },
        (_label, env, failure) => {
            const result = bash([BOOT], env);

            expect(result.status).not.toBe(0);
            expect(result.stderr.split('\n')).toContain(failure);
            expect(existsSync(lane)).toBe(false);
            expect(result.stdout + result.stderr).not.toContain('sk_live_y');
        },
    );

    it.each(multilineCases)(
        'write_functions_env refuses %s and leaves .env without a live key',
        { timeout: 60_000 },
        (_label, env, failure) => {
            mkdirSync(join(lane, 'supabase/functions'), { recursive: true });
            writeFileSync(envFile, `STRIPE_MODES=test\n${WHSEC}\n`);

            const result = bash(['-c', WRITE_ENV_HARNESS, '_', BOOT], env);

            expect(result.status).not.toBe(0);
            expect(result.stderr.split('\n')).toContain(failure);
            expect(readFileSync(envFile, 'utf8')).not.toContain('STRIPE_SECRET_KEY_LIVE');
            expect(result.stdout + result.stderr).not.toContain('sk_live_y');
        },
    );

    it.each([
        ['passes', { LESSON_CALL_ENABLED: '1' }, 'LESSON_CALL_ENABLED=1'],
        ['omits', {}, undefined],
    ])('the root re-exec %s the lesson call switch the caller set', (_case, env, expected) => {
        const reexec = [
            'source "$1"',
            'id() { echo 1000; }',
            'chown() { :; }',
            'blocked_parents() { :; }',
            'getent() { echo "lane:x:1000:1000::/home/lane:/bin/sh"; }',
            'runuser() { :; }',
            `exec() { printf '%s\\n' "$@"; }`,
            'reexec_as_lane_user',
        ].join('\n');

        const result = bash(['-c', reexec, '_', BOOT], env);

        expect(result.status, result.stderr).toBe(0);
        const args = result.stdout.split('\n');
        expect(args).toContain(`CLEFFY_QA_LANE_DIR=${lane}`);
        expect(args.find((arg) => arg.startsWith('LESSON_CALL_ENABLED='))).toBe(expected);
    });
});
