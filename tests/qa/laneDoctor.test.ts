import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
});
