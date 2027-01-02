import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

const SCRIPT_NAMES = [
    'lint:check',
    'typecheck',
    'test',
    'test:changed',
    'build',
    'cloud:up',
    'local:up',
    'dev:local',
    'functions:serve',
] as const;

const RESET_CALLS = ['vi.useRealTimers()', 'vi.unstubAllGlobals()', 'vi.unstubAllEnvs()', 'vi.resetModules()'] as const;

const PAGE_ENTRIES = [
    'tests/ui/fixtures/libraryToast.tsx',
    'tests/ui/fixtures/pageCorrection.tsx',
    'tests/ui/fixtures/toolbarFirstTouch.tsx',
] as const;

const JOB_INDENT = ' '.repeat(4);

const SKIP = /\b(?:it|test|describe)\.skip\b/;
const PROCESS_ENV_ASSIGN = /process\.env\.[A-Za-z_$][\w$]*\s*=(?!=)/;
const WINDOW_ASSIGN = /window\.[A-Za-z_$][\w$]*\s*=(?!=)/;

const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? filesUnder(path) : [path];
    });

const tracked = ['src', 'tests'].flatMap((dir) => filesUnder(join(ROOT, dir)));

const matchingLines = (pattern: RegExp): string[] =>
    tracked.flatMap((file) => {
        const bytes = readFileSync(file);
        if (bytes.includes(0)) return [];
        return bytes
            .toString('utf8')
            .split('\n')
            .flatMap((line, index) => (pattern.test(line) ? [`${relative(ROOT, file)}:${index + 1}`] : []));
    });

const filesMatching = (pattern: RegExp): string[] =>
    [...new Set(matchingLines(pattern).map((hit) => hit.replace(/:\d+$/, '')))].sort();

const dbProofsJob = (): string => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    const match = new RegExp(`^${JOB_INDENT}db-proofs:\\n([\\s\\S]*?)(?=^${JOB_INDENT}[a-z0-9-]+:\\s*$)`, 'm').exec(ci);
    return match ? `${JOB_INDENT}db-proofs:\n${match[1]}` : '';
};

const startsLocalStack = (job: string): boolean =>
    job.split('\n').some((line) => {
        const trimmed = line.trim();
        const commentAt = trimmed.search(/(?:^|\s)#/);
        const code = (commentAt >= 0 ? trimmed.slice(0, commentAt) : trimmed).trim();
        return /^supabase start(?:\s|$)/.test(code);
    });

describe('agent docs', () => {
    it('keeps the package scripts the agent commands name', () => {
        const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(SCRIPT_NAMES.filter((name) => typeof scripts[name] !== 'string')).toEqual([]);
    });

    it('keeps Vitest isolate and shuffle on', () => {
        const config = readFileSync(join(ROOT, 'vite.config.ts'), 'utf8');
        expect(config).toContain('isolate: true');
        expect(config).toContain('shuffle: true');
    });

    it('keeps the four worker resets in src/test/setup.ts', () => {
        const setup = readFileSync(join(ROOT, 'src/test/setup.ts'), 'utf8');
        expect(RESET_CALLS.filter((call) => !setup.includes(call))).toEqual([]);
    });

    it('starts a local stack in the db-proofs job and keeps the hosted ref out of that job', () => {
        const job = dbProofsJob();
        const commentOnly = [
            "    # holds one of the stack's ports when `supabase start` publishes it.",
            '    run: true',
        ].join('\n');
        const shellComment = ['    run: |', '        # supabase start', '        true'].join('\n');
        const stepName = ['    - name: supabase start', '    - run: true'].join('\n');
        const echoed = ['    run: |', '        echo supabase start'].join('\n');
        const blockCommand = ['    - run: |', '        supabase start -x studio'].join('\n');
        expect(job.startsWith(`${JOB_INDENT}db-proofs:`)).toBe(true);
        expect(startsLocalStack(commentOnly)).toBe(false);
        expect(startsLocalStack(shellComment)).toBe(false);
        expect(startsLocalStack(stepName)).toBe(false);
        expect(startsLocalStack(echoed)).toBe(false);
        expect(startsLocalStack(blockCommand)).toBe(true);
        expect(startsLocalStack('supabase start # local only')).toBe(true);
        expect(startsLocalStack(job)).toBe(true);
        expect(startsLocalStack(job.replace(/^\s*supabase start\b.*$/m, 'true'))).toBe(false);
        expect(job).not.toContain('jibgwgosihadbjgxdsfe');
    });

    it('rejects skipped tests under src and tests', () => {
        expect(SKIP.test(['it', '.skip('].join(''))).toBe(true);
        expect(SKIP.test('describe.skipIf(!ready)')).toBe(false);
        expect(matchingLines(SKIP)).toEqual([]);
    });

    it('keeps process.env assignments out of src and tests', () => {
        expect(PROCESS_ENV_ASSIGN.test(['process.env.FOO', ' = 1'].join(''))).toBe(true);
        expect(PROCESS_ENV_ASSIGN.test("const key = process.env.FOO ?? ''")).toBe(false);
        expect(PROCESS_ENV_ASSIGN.test('process.env.FOO === "1"')).toBe(false);
        expect(matchingLines(PROCESS_ENV_ASSIGN)).toEqual([]);
    });

    it('keeps window assignments to the Playwright page entries', () => {
        expect(WINDOW_ASSIGN.test(['window.invoked', ' = []'].join(''))).toBe(true);
        expect(WINDOW_ASSIGN.test('window.scrollY === 0')).toBe(false);
        expect(filesMatching(WINDOW_ASSIGN)).toEqual([...PAGE_ENTRIES]);
    });
});
