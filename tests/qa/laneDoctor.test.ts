import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = process.cwd();

describe('scripts/qa/doctor.sh', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'lane-doctor-'));
        writeFileSync(join(dir, 'doc.md'), '```qa-lane-settings\n```\n');
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    const runDoctor = (script: string, cwd: string, env: Record<string, string>) =>
        spawnSync('bash', [script], {
            cwd,
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH ?? '',
                CLEFFY_QA_SETTINGS_DOC: join(dir, 'doc.md'),
                CLEFFY_QA_LANE_DIR: join(dir, 'lane'),
                ...env,
            },
        });

    it('sources lane-lib.sh with CDPATH set and fails a live Stripe key', { timeout: 30_000 }, () => {
        const result = runDoctor('scripts/qa/doctor.sh', ROOT, {
            CDPATH: '.',
            STRIPE_SECRET_KEY_TEST: 'sk_live_DANGER',
        });
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        expect(lines).toContain('FAIL stripe key: STRIPE_SECRET_KEY_TEST does not start with sk_test_');
        expect(lines).not.toContain('OK stripe key');
        expect(result.stderr).not.toContain('No such file');
        expect(result.stdout + result.stderr).not.toContain('sk_live_DANGER');
    });

    it('exits 1 before any check when lane-lib.sh is missing', { timeout: 30_000 }, () => {
        const qa = join(dir, 'scripts/qa');
        mkdirSync(qa, { recursive: true });
        copyFileSync(join(ROOT, 'scripts/qa/doctor.sh'), join(qa, 'doctor.sh'));

        const result = runDoctor(join(qa, 'doctor.sh'), dir, { STRIPE_SECRET_KEY_TEST: 'sk_live_DANGER' });

        expect(result.status).toBe(1);
        expect(result.stdout.split('\n').filter((line) => /^(?:OK|FAIL) /.test(line))).toEqual([]);
    });

    const WHSEC = 'STRIPE_WEBHOOK_SECRET_TEST=whsec_fixture';

    const runLaneDoctor = (envFile: string, env: Record<string, string> = {}) => {
        const lane = join(dir, 'lane');
        mkdirSync(join(lane, 'supabase/functions'), { recursive: true });
        writeFileSync(join(lane, 'start.json'), '{"env":{"API_URL":"http://127.0.0.1:9"}}\n');
        writeFileSync(join(lane, 'supabase/functions/.env'), envFile);
        const bin = join(dir, 'bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, 'curl'), '#!/bin/sh\nprintf 000\n');
        chmodSync(join(bin, 'curl'), 0o755);
        return runDoctor('scripts/qa/doctor.sh', ROOT, {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            STRIPE_SECRET_KEY_TEST: 'sk_test_fixture',
            ...env,
        });
    };

    it.each([
        [
            'STRIPE_MODES=live',
            `STRIPE_MODES=live\n${WHSEC}\n`,
            'STRIPE_MODES is not exactly one STRIPE_MODES=test line',
        ],
        ['no STRIPE_MODES line', `${WHSEC}\n`, 'STRIPE_MODES is not exactly one STRIPE_MODES=test line'],
        [
            'two STRIPE_MODES=test lines',
            `STRIPE_MODES=test\nSTRIPE_MODES=test\n${WHSEC}\n`,
            'STRIPE_MODES is not exactly one STRIPE_MODES=test line',
        ],
        [
            'STRIPE_MODES=test with a trailing CR',
            `STRIPE_MODES=test\r\n${WHSEC}\n`,
            'STRIPE_MODES is not exactly one STRIPE_MODES=test line',
        ],
        [
            'an exported STRIPE_MODES=live after STRIPE_MODES=test',
            `STRIPE_MODES=test\nexport STRIPE_MODES=live\n${WHSEC}\n`,
            'STRIPE_MODES is not exactly one STRIPE_MODES=test line',
        ],
        [
            'STRIPE_SECRET_KEY_LIVE',
            `STRIPE_MODES=test\nSTRIPE_SECRET_KEY_LIVE=sk_live_fixture\n${WHSEC}\n`,
            'has a STRIPE_*LIVE* name',
        ],
        [
            'STRIPE_LIVE_ORIGINS',
            `STRIPE_MODES=test\nSTRIPE_LIVE_ORIGINS=https://live.example\n${WHSEC}\n`,
            'has a STRIPE_*LIVE* name',
        ],
    ])('fails functions env on a .env with %s', { timeout: 30_000 }, (_label, envFile, problem) => {
        const result = runLaneDoctor(envFile);
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        expect(lines).toContain(`FAIL functions env: ${problem}`);
        expect(lines).not.toContain('OK functions env');
        expect(result.stdout + result.stderr).not.toMatch(/sk_live_fixture|live\.example|=live/);
    });

    it('passes functions env on a .env with one STRIPE_MODES=test line', { timeout: 30_000 }, () => {
        const result = runLaneDoctor(`APP_URL=http://127.0.0.1:5173\nSTRIPE_MODES=test\n${WHSEC}\n`);

        expect(result.stdout.split('\n')).toContain('OK functions env');
    });

    it('fails functions env when start.json is missing', { timeout: 30_000 }, () => {
        const result = runDoctor('scripts/qa/doctor.sh', ROOT, { STRIPE_SECRET_KEY_TEST: 'sk_test_fixture' });

        expect(result.stdout.split('\n')).toContain(`FAIL functions env: no ${join(dir, 'lane')}/start.json`);
    });

    it.each([
        ['an LF in STRIPE_SECRET_KEY_TEST', { STRIPE_SECRET_KEY_TEST: 'sk_test_x\nSTRIPE_SECRET_KEY_LIVE=sk_live_y' }],
        ['a CR in STRIPE_SECRET_KEY_TEST', { STRIPE_SECRET_KEY_TEST: 'sk_test_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y' }],
    ])('fails the setting and the stripe key on %s without printing it', { timeout: 30_000 }, (_label, env) => {
        writeFileSync(join(dir, 'doc.md'), 'STRIPE_SECRET_KEY_TEST\nRESEND_API_KEY\n');
        const result = runLaneDoctor(`STRIPE_MODES=test\n${WHSEC}\n`, { RESEND_API_KEY: 're_fixture', ...env });
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        expect(lines).toContain('FAIL setting STRIPE_SECRET_KEY_TEST: contains a line break');
        expect(lines).toContain('FAIL stripe key: STRIPE_SECRET_KEY_TEST contains a line break');
        expect(lines).toContain('OK setting RESEND_API_KEY');
        expect(lines).not.toContain('OK stripe key');
        expect(result.stdout + result.stderr).not.toContain('sk_live_y');
    });

    it('fails a setting with a CR in it without printing it', { timeout: 30_000 }, () => {
        writeFileSync(join(dir, 'doc.md'), 'STRIPE_SECRET_KEY_TEST\nRESEND_API_KEY\n');
        const result = runLaneDoctor(`STRIPE_MODES=test\n${WHSEC}\n`, {
            RESEND_API_KEY: 're_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y',
        });
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        expect(lines).toContain('FAIL setting RESEND_API_KEY: contains a line break');
        expect(lines).toContain('OK setting STRIPE_SECRET_KEY_TEST');
        expect(lines).toContain('OK stripe key');
        expect(result.stdout + result.stderr).not.toContain('sk_live_y');
    });

    const TURNSTILE_SECRET = '1x0000000000000000000000000000000AA';
    const TURNSTILE_SITE = '1x00000000000000000000AA';
    const TURNSTILE_FAILS = [
        "FAIL setting TURNSTILE_SECRET_KEY: is not Cloudflare's always-pass test key",
        "FAIL setting VITE_TURNSTILE_SITE_KEY: is not Cloudflare's always-pass test key",
    ];

    it.each([
        ['qa-placeholder', 'qa-placeholder', 'qa-placeholder'],
        ['the always-fail test keys', '2x0000000000000000000000000000000AA', '2x00000000000000000000AB'],
        ["each other's key", TURNSTILE_SITE, TURNSTILE_SECRET],
    ])('fails both Turnstile settings on %s without printing them', { timeout: 30_000 }, (_label, secret, site) => {
        writeFileSync(join(dir, 'doc.md'), 'TURNSTILE_SECRET_KEY\nVITE_TURNSTILE_SITE_KEY\n');
        const result = runLaneDoctor(`STRIPE_MODES=test\n${WHSEC}\n`, {
            TURNSTILE_SECRET_KEY: secret,
            VITE_TURNSTILE_SITE_KEY: site,
        });
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        for (const line of TURNSTILE_FAILS) expect(lines).toContain(line);
        expect(lines).not.toContain('OK setting TURNSTILE_SECRET_KEY');
        expect(lines).not.toContain('OK setting VITE_TURNSTILE_SITE_KEY');
        expect(result.stdout + result.stderr).not.toContain(secret);
        expect(result.stdout + result.stderr).not.toContain(site);
    });

    it('passes both Turnstile settings on the always-pass test keys', { timeout: 30_000 }, () => {
        writeFileSync(join(dir, 'doc.md'), 'TURNSTILE_SECRET_KEY\nVITE_TURNSTILE_SITE_KEY\n');
        const result = runLaneDoctor(`STRIPE_MODES=test\n${WHSEC}\n`, {
            TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
            VITE_TURNSTILE_SITE_KEY: TURNSTILE_SITE,
        });
        const lines = result.stdout.split('\n');

        expect(lines).toContain('OK setting TURNSTILE_SECRET_KEY');
        expect(lines).toContain('OK setting VITE_TURNSTILE_SITE_KEY');
    });

    it('enforces the Turnstile test keys with the default required-settings.txt', { timeout: 30_000 }, () => {
        const settings = readFileSync(join(ROOT, 'scripts/qa/required-settings.txt'), 'utf8')
            .split('\n')
            .filter((line) => line.trim() && !line.startsWith('#'));
        const env = Object.fromEntries(settings.map((name) => [name, 'qa-placeholder']));
        const result = runLaneDoctor(`STRIPE_MODES=test\n${WHSEC}\n`, {
            ...env,
            STRIPE_SECRET_KEY_TEST: 'sk_test_fixture',
            CLEFFY_QA_SETTINGS_DOC: join(ROOT, 'scripts/qa/required-settings.txt'),
        });
        const lines = result.stdout.split('\n');

        expect(result.status).not.toBe(0);
        for (const line of TURNSTILE_FAILS) expect(lines).toContain(line);
        expect(lines).toContain('OK setting RESEND_API_KEY');
    });
});
