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

const COPIED_HELPER =
    /^\s*(?:function\s+(?:settings|start_json|setting_problem)\b|(?:settings|start_json|setting_problem)\s*\(\s*\))/m;
const COPIED_KEY_CHECK = /!=\s*sk_test_\*/;
const COPIED_START_JSON = /\.env\??\.?\[process\.argv\[2\]\]/;

const TURNSTILE_SECRET = '1x0000000000000000000000000000000AA';
const TURNSTILE_SITE = '1x00000000000000000000AA';

const laneScripts = (): string[] => readdirSync(QA).filter((name) => name.endsWith('.sh') && name !== 'lane-lib.sh');

const copiesIn = (pattern: RegExp): string[] =>
    laneScripts().flatMap((name) => (pattern.test(readFileSync(join(QA, name), 'utf8')) ? [`scripts/qa/${name}`] : []));

const NODE_STATUS_HARNESS =
    'source "$1"; LANE_DIR="$2"; exec 3>&2; node() { command node "$@"; local s=$?; printf "NODE:%s\\n" "$s" >&3; return "$s"; }; start_json "$3"';

const startJsonWithNodeStatus = (lib: string, laneDir: string, key: string) => {
    const result = spawnSync('bash', ['-c', NODE_STATUS_HARNESS, '_', lib, laneDir, key], { encoding: 'utf8' });
    return { ...result, nodeStatus: /^NODE:(\d+)$/m.exec(result.stderr)?.[1] };
};

describe('QA lane helpers', () => {
    it('defines settings(), start_json(), and the sk_test_ check only in lane-lib.sh', () => {
        expect(
            [...copiesIn(COPIED_HELPER), ...copiesIn(COPIED_KEY_CHECK), ...copiesIn(COPIED_START_JSON)].sort(),
            FIX,
        ).toEqual([]);
    });

    it('COPIED_HELPER matches every bash function definition form and no call site', () => {
        for (const definition of [
            'function settings {',
            'function start_json() {',
            'settings () {',
            'start_json() {',
            'setting_problem() {',
            'function setting_problem {',
            '    function start_json {',
        ]) {
            expect(COPIED_HELPER.test(definition), definition).toBe(true);
        }
        for (const call of [
            'for name in $(settings); do',
            'api_url="$(start_json API_URL)"',
            'problem="$(setting_problem "$name")"',
            'settings_doc=x',
        ]) {
            expect(COPIED_HELPER.test(call), call).toBe(false);
        }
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
            expect(startJsonWithNodeStatus(LIB, dir, 'API_URL').nodeStatus).toBe('0');
            expect(startJsonWithNodeStatus(LIB, dir, 'ANON_KEY').nodeStatus).toBe('0');

            writeFileSync(start, '{}\n');
            expect(startJsonWithNodeStatus(LIB, dir, 'API_URL').nodeStatus).toBe('0');

            const brokenLib = join(dir, 'lane-lib.sh');
            writeFileSync(brokenLib, readFileSync(LIB, 'utf8').replace('.env?.[', '.env['));
            const broken = startJsonWithNodeStatus(brokenLib, dir, 'API_URL');
            expect(broken.nodeStatus, 'a TypeError in start_json must show as a non-zero node exit').toMatch(
                /^[1-9]\d*$/,
            );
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
        for (const multiline of [
            'sk_test_x\nSTRIPE_SECRET_KEY_LIVE=sk_live_y',
            'sk_test_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y',
        ]) {
            const broken = run(multiline);
            expect(broken.stdout, JSON.stringify(multiline)).toBe('STRIPE_SECRET_KEY_TEST contains a line break\n');
        }
    });

    it('setting_problem names an unset or multiline setting and never prints the value', () => {
        const run = (value?: string) =>
            spawnSync(
                'bash',
                [
                    '-c',
                    'source "$1"; if [ "$#" -ge 2 ]; then QA_FIXTURE="$2"; else unset QA_FIXTURE; fi; setting_problem QA_FIXTURE',
                    '_',
                    LIB,
                    ...(value === undefined ? [] : [value]),
                ],
                { encoding: 'utf8' },
            );
        expect(run('re_fixture').stdout).toBe('');
        expect(run().stdout).toBe('unset\n');
        expect(run('').stdout).toBe('unset\n');
        for (const value of [
            're_x\nSTRIPE_SECRET_KEY_LIVE=sk_live_y',
            're_x\rSTRIPE_SECRET_KEY_LIVE=sk_live_y',
            're_x\n',
        ]) {
            const result = run(value);
            expect(result.status, JSON.stringify(value)).toBe(0);
            expect(result.stdout, JSON.stringify(value)).toBe('contains a line break\n');
            expect(result.stdout + result.stderr).not.toContain('sk_live_y');
        }
    });

    it('setting_problem accepts only the always-pass Turnstile test key for each Turnstile name', () => {
        const run = (name: string, value?: string) =>
            spawnSync(
                'bash',
                [
                    '-c',
                    'source "$1"; if [ "$#" -ge 3 ]; then export "$2=$3"; else unset "$2"; fi; setting_problem "$2"',
                    '_',
                    LIB,
                    name,
                    ...(value === undefined ? [] : [value]),
                ],
                { encoding: 'utf8' },
            );
        const cases = [
            { name: 'TURNSTILE_SECRET_KEY', good: TURNSTILE_SECRET, other: TURNSTILE_SITE },
            { name: 'VITE_TURNSTILE_SITE_KEY', good: TURNSTILE_SITE, other: TURNSTILE_SECRET },
        ];
        for (const { name, good, other } of cases) {
            expect(run(name, good).stdout, name).toBe('');
            for (const bad of [
                'qa-placeholder',
                '2x00000000000000000000AB',
                '2x0000000000000000000000000000000AA',
                other,
            ]) {
                const result = run(name, bad);
                expect(result.stdout, `${name}=${bad}`).toBe("is not Cloudflare's always-pass test key\n");
                expect(result.stdout + result.stderr).not.toContain(bad);
            }
            expect(run(name).stdout).toBe('unset\n');
            expect(run(name, `${good}\r`).stdout).toBe('contains a line break\n');
            expect(run(name, `${good}\nX=y`).stdout).toBe('contains a line break\n');
        }
    });

    it('keeps the Turnstile test keys in lane-lib.sh, docs/qa-lane.md and prove-root-boot.sh on one value', () => {
        const constants = spawnSync(
            'bash',
            [
                '-c',
                'source "$1"; printf "%s\\n%s\\n" "$TURNSTILE_TEST_SECRET_KEY" "$TURNSTILE_TEST_SITE_KEY"',
                '_',
                LIB,
            ],
            { encoding: 'utf8' },
        );
        expect(constants.status, constants.stderr).toBe(0);
        expect(constants.stdout).toBe(`${TURNSTILE_SECRET}\n${TURNSTILE_SITE}\n`);

        const docs = readFileSync(join(ROOT, 'docs/qa-lane.md'), 'utf8');
        expect(docs).toContain(`TURNSTILE_SECRET_KEY=${TURNSTILE_SECRET}`);
        expect(docs).toContain(`VITE_TURNSTILE_SITE_KEY=${TURNSTILE_SITE}`);

        expect(
            copiesIn(/1x0{10,}/),
            'Use $TURNSTILE_TEST_SECRET_KEY / $TURNSTILE_TEST_SITE_KEY from lane-lib.sh',
        ).toEqual([]);

        const prove = readFileSync(join(QA, 'prove-root-boot.sh'), 'utf8');
        expect(prove).toContain('export TURNSTILE_SECRET_KEY="${TURNSTILE_SECRET_KEY:-$TURNSTILE_TEST_SECRET_KEY}"');
        expect(prove).toContain(
            'export VITE_TURNSTILE_SITE_KEY="${VITE_TURNSTILE_SITE_KEY:-$TURNSTILE_TEST_SITE_KEY}"',
        );
    });
});

describe('docs/qa-lane.md lane-tools check', () => {
    const TOOLS = ['node', 'curl', 'supabase', 'deno', 'stripe'];

    const documentedScript = (): string => {
        const docs = readFileSync(join(ROOT, 'docs/qa-lane.md'), 'utf8');
        const match = /runuser -u cleffy-qa -- env "PATH=\$PATH" bash -c '([^']+)'/.exec(docs);
        expect(match, 'docs/qa-lane.md#lane-tools has no runuser check').not.toBeNull();
        return match?.[1] ?? '';
    };

    const runWith = (modes: Record<string, number>) => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-tools-doc-'));
        try {
            for (const [tool, mode] of Object.entries(modes)) {
                writeFileSync(join(dir, tool), '#!/bin/sh\n', { mode });
            }
            return spawnSync('/bin/bash', ['-c', documentedScript()], {
                encoding: 'utf8',
                env: { PATH: dir },
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    };

    it('fails like boot when a tool on PATH is not executable or is missing', () => {
        const modes = Object.fromEntries(TOOLS.map((tool) => [tool, 0o755]));
        modes.stripe = 0o644;
        const nonExecutable = runWith(modes);
        expect(nonExecutable.status).not.toBe(0);
        expect(nonExecutable.stdout + nonExecutable.stderr).toContain('stripe');

        delete modes.stripe;
        delete modes.deno;
        const missing = runWith(modes);
        expect(missing.status).not.toBe(0);
        expect(missing.stdout + missing.stderr).toMatch(/deno[\s\S]*stripe/);
    });

    it('passes when every tool is executable', () => {
        const ok = runWith(Object.fromEntries(TOOLS.map((tool) => [tool, 0o755])));
        expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    });
});
