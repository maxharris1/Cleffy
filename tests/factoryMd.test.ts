import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const text = readFileSync(resolve(__dirname, '../factory.md'), 'utf8');
const [, frontMatter = ''] = text.split(/^---$/m);

const holdPaths = (): string[] => {
    const block = frontMatter.split(/^hold:$/m)[1]?.split(/^\S/m)[0] ?? '';
    const paths = block.split(/^ {4}paths:$/m)[1] ?? '';
    return [...paths.matchAll(/^ {8}- (\S+)$/gm)].map((match) => match[1] ?? '');
};

const globToRegExp = (glob: string): RegExp =>
    new RegExp(
        `^${glob
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*\*/g, '\0')
            .replace(/\*/g, '[^/]*')
            .replace(/\0/g, '.*')}$`,
    );

const held = (path: string) => holdPaths().some((glob) => globToRegExp(glob).test(path));

describe('factory.md hold.paths', () => {
    it.each([
        'src/features/auth/session.ts',
        'src/features/auth/LoginPage.tsx',
        'src/lib/supabase.ts',
        'src/features/student/StudentLoginPage.tsx',
        'src/features/student/StudentClaimPage.tsx',
        'src/features/student/studentApi.ts',
        'src/features/student/endedSignIn.ts',
        'src/features/share/linkSession.ts',
        'src/features/billing/billingApi.ts',
        'supabase/migrations/0001.sql',
        '.github/workflows/ci.yml',
        'factory.md',
    ])('holds the blast-radius path %s', (path) => {
        expect(held(path)).toBe(true);
    });

    it.each([
        'src/features/library/LibraryShell.tsx',
        'src/features/student/AssignmentsPage.tsx',
        'src/index.css',
        'public/favicon.svg',
        'index.html',
    ])('releases the routine UI path %s', (path) => {
        expect(held(path)).toBe(false);
    });
});

describe('factory.md front matter', () => {
    it('configures user-impact blocking and convergence stop rules', () => {
        expect(frontMatter).toMatch(/^ {4}block_on:\s*user-impact$/m);
        expect(frontMatter).toMatch(/^ {4}stop_on:\s*convergence$/m);
        expect(frontMatter).toMatch(/^ {4}pre_ready:$/m);
        expect(frontMatter).toMatch(
            /^ {8}command:\s*npm ci --no-audit --no-fund && npm run lint:check && npm run typecheck && npm run test$/m,
        );
    });

    it('prefers Cursor Cloud for QA and retains Claude Cloud as the backup', () => {
        const qa = frontMatter.split(/^qa:$/m)[1]?.split(/^\S/m)[0] ?? '';
        expect(qa).toMatch(/^ {4}runners: \[cursor-cloud, claude-cloud\]$/m);
        expect(qa).toMatch(/^ {4}gate: report$/m);
        expect(qa).toMatch(/^ {4}visual_hold: true$/m);
    });

    it('keeps ship: merge and empty skills list', () => {
        expect(frontMatter).toMatch(/^ship:\s*merge$/m);
        expect(frontMatter).toMatch(/^skills:\s*\[\]$/m);
    });
});
