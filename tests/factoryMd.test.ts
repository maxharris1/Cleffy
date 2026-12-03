import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const text = readFileSync(resolve(__dirname, '../factory.md'), 'utf8');
const [, frontMatter = '', body = ''] = text.split(/^---$/m);

const holdPaths = (): string[] => {
    const block = frontMatter.split(/^hold:$/m)[1]?.split(/^\S/m)[0] ?? '';
    const paths = block.split(/^ {2}paths:$/m)[1] ?? '';
    return [...paths.matchAll(/^ {4}- (\S+)$/gm)].map((match) => match[1] ?? '');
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

const section = (name: string) => body.split(new RegExp(`^## ${name}$`, 'm'))[1]?.split(/^## /m)[0] ?? '';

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

describe('factory.md prose', () => {
    it('names every category of the user-impact blocking bar', () => {
        const review = section('Review');
        for (const category of [
            'unmet acceptance criterion',
            'failed gate',
            'normal operation',
            'shipped doc this PR made wrong',
        ]) {
            expect(review).toContain(category);
        }
    });

    it('stops convergence on a carried blocker only in a flat round', () => {
        const review = section('Review');
        expect(review).toContain('a flat round that carries a blocking finding from the round before');
        expect(review).not.toMatch(/A round that repeats a blocking finding/);
    });

    it('holds factory.md only when its trust sections change', () => {
        const ship = section('Ship');
        expect(ship).toContain('trust sections');
        expect(ship).toContain('`review`');
    });
});
