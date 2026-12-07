import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const QA = join(ROOT, 'scripts/qa');
const LIB = join(QA, 'lane-lib.sh');

const FIX =
    'Source scripts/qa/lane-lib.sh. Do not copy settings(), start_json(), or the sk_test_ key check into another lane script.';

const COPIED_HELPER = /^\s*(?:settings|start_json)\s*\(\s*\)/m;
const COPIED_KEY_CHECK = /!=\s*sk_test_\*/;
const COPIED_START_JSON = /\.env\??\.?\[process\.argv\[2\]\]/;

const laneScripts = (): string[] => readdirSync(QA).filter((name) => name.endsWith('.sh') && name !== 'lane-lib.sh');

const copiesIn = (pattern: RegExp): string[] =>
    laneScripts().flatMap((name) => (pattern.test(readFileSync(join(QA, name), 'utf8')) ? [`scripts/qa/${name}`] : []));

describe('QA lane helpers', () => {
    it('defines settings(), start_json(), and the sk_test_ check only in lane-lib.sh', () => {
        expect(
            [...copiesIn(COPIED_HELPER), ...copiesIn(COPIED_KEY_CHECK), ...copiesIn(COPIED_START_JSON)].sort(),
            FIX,
        ).toEqual([]);
    });

    it('reads a start.json with no env object as empty, which the copied start_json helpers did not agree on', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-lib-'));
        const start = join(dir, 'start.json');
        const bootSnippet =
            'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).env[process.argv[2]] ?? "")';
        const doctorSnippet =
            'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).env?.[process.argv[2]] ?? "")';
        const runNode = (snippet: string) =>
            spawnSync(process.execPath, ['-e', snippet, start, 'API_URL'], { encoding: 'utf8' });
        try {
            writeFileSync(start, '{}\n');
            const boot = runNode(bootSnippet);
            const doctor = runNode(doctorSnippet);
            expect(boot.status, 'the boot-lane.sh copy threw when start.json had no env object').not.toBe(0);
            expect(doctor.status, 'the doctor.sh copy returned empty when start.json had no env object').toBe(0);
            expect(doctor.stdout).toBe('');

            const shared = spawnSync(
                'bash',
                ['-c', 'source "$1"; LANE_DIR="$2"; start_json API_URL; printf "\\nKEY:%s\\n" "$?"', '_', LIB, dir],
                { encoding: 'utf8' },
            );
            expect(shared.status, shared.stderr).toBe(0);
            expect(shared.stdout).toBe('\nKEY:0\n');

            writeFileSync(start, '{"env":{"API_URL":"http://127.0.0.1:54321"}}\n');
            const present = spawnSync('bash', ['-c', 'source "$1"; LANE_DIR="$2"; start_json API_URL', '_', LIB, dir], {
                encoding: 'utf8',
            });
            expect(present.status, present.stderr).toBe(0);
            expect(present.stdout).toBe('http://127.0.0.1:54321');

            const missingKey = spawnSync(
                'bash',
                ['-c', 'source "$1"; LANE_DIR="$2"; start_json ANON_KEY', '_', LIB, dir],
                { encoding: 'utf8' },
            );
            expect(missingKey.status, missingKey.stderr).toBe(0);
            expect(missingKey.stdout).toBe('');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('accepts only an sk_test_ key and does not print the key', () => {
        const run = (key?: string) =>
            spawnSync(
                'bash',
                [
                    '-c',
                    'source "$1"; if [ -n "$2" ]; then STRIPE_SECRET_KEY_TEST="$2"; else unset STRIPE_SECRET_KEY_TEST; fi; stripe_test_key_problem',
                    '_',
                    LIB,
                    key ?? '',
                ],
                { encoding: 'utf8' },
            );
        const unset = run();
        expect(unset.status).toBe(0);
        expect(unset.stdout).toBe('STRIPE_SECRET_KEY_TEST unset\n');
        const live = run('sk_live_fixture');
        expect(live.stdout).toBe('STRIPE_SECRET_KEY_TEST does not start with sk_test_\n');
        expect(live.stdout).not.toContain('sk_live_fixture');
        const restricted = run('rk_test_fixture');
        expect(restricted.stdout).toBe('STRIPE_SECRET_KEY_TEST does not start with sk_test_\n');
        expect(restricted.stdout).not.toContain('rk_test_fixture');
        const ok = run('sk_test_fixture');
        expect(ok.stdout).toBe('');
    });
});
