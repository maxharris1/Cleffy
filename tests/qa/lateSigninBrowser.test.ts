import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const chrome = process.env.CLEFFY_UI_CHROMIUM ?? [chromium.executablePath(), '/usr/bin/google-chrome'].find(existsSync);

it.skipIf(!chrome && !process.env.CI)(
    'recovers a late email sign-in on a phone and never shows recovery for an early one',
    { timeout: 90_000 },
    () => {
        const evidence = mkdtempSync(join(tmpdir(), 'late-signin-'));
        try {
            const run = spawnSync(process.execPath, ['scripts/qa/check-late-signin.mjs'], {
                env: { ...process.env, CLEFFY_UI_CHROMIUM: chrome, CLEFFY_QA_EVIDENCE_DIR: evidence },
                encoding: 'utf8',
                timeout: 80_000,
            });
            expect(run.status, run.stdout + run.stderr).toBe(0);
            for (const [scenario, completionMs, recoveryMs] of [
                ['late', 8100, 8000],
                ['early', 7990, null],
            ] as const) {
                const dir = join(evidence, scenario);
                const result = readFileSync(join(dir, 'result.json'), 'utf8');
                expect(result + run.stdout + run.stderr).not.toMatch(
                    /@cleffy|access_token|refresh_token|\/auth\/callback[?#]/i,
                );
                const phone = { width: 390, height: 844, documentWidth: 390 };
                const report = JSON.parse(result);
                if (scenario === 'late') expect(report.backPath).toBe('/login');
                expect(report).toMatchObject({
                    pass: true,
                    recoveryMs,
                    before: {
                        ...phone,
                        path: '/auth/callback',
                        ms: recoveryMs ?? completionMs,
                        loading: scenario === 'early',
                    },
                    after: { ...phone, path: '/library', ms: completionMs, loading: false },
                    later: { ...phone, path: '/library', ms: completionMs + 15_000, loading: false },
                });
                for (const name of ['before.png', 'after.png', 'later.png']) {
                    const png = readFileSync(join(dir, name));
                    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([390, 844]);
                }
            }
        } finally {
            rmSync(evidence, { recursive: true, force: true });
        }
    },
);
