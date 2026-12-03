// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const testFiles = [...walk(resolve(ROOT, 'src')), ...walk(resolve(ROOT, 'tests'))].filter((file) =>
    /\.test\.tsx?$/.test(file),
);

describe('test isolation invariants', () => {
    it('restores real timers in every test file that enables fake timers', () => {
        const offenders: string[] = [];
        for (const file of testFiles) {
            const source = readFileSync(file, 'utf8');
            if (!/\bvi\.useFakeTimers\s*\(/.test(source)) {
                continue;
            }
            if (!/\bvi\.useRealTimers\s*\(/.test(source)) {
                offenders.push(`${relative(ROOT, file)} calls vi.useFakeTimers() without vi.useRealTimers()`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('uses no Vitest retry option to hide flaky or order-dependent tests', () => {
        const offenders: string[] = [];
        for (const file of testFiles) {
            const source = readFileSync(file, 'utf8');
            if (/\b(?:it|test|describe)\s*\([^)]*\{[^}]*\bretry\s*:/.test(source)) {
                offenders.push(relative(ROOT, file));
            }
        }
        expect(offenders).toEqual([]);
    });

    it('restores vi.stubGlobal and vi.stubEnv whenever a test file stubs them inside hooks or tests', () => {
        const offenders: string[] = [];
        for (const file of testFiles) {
            const source = readFileSync(file, 'utf8');
            // Indented vi.stubGlobal indicates per-test/hook stubbing (top-level module stubs are undone by setup.ts afterAll).
            if (/^[ \t]+vi\.stubGlobal\s*\(/m.test(source) && !/\bvi\.unstubAllGlobals\s*\(/.test(source)) {
                offenders.push(`${relative(ROOT, file)} calls vi.stubGlobal() without vi.unstubAllGlobals()`);
            }
            if (/\bvi\.stubEnv\s*\(/.test(source) && !/\bvi\.unstubAllEnvs\s*\(/.test(source)) {
                offenders.push(`${relative(ROOT, file)} calls vi.stubEnv() without vi.unstubAllEnvs()`);
            }
        }
        expect(offenders).toEqual([]);
    });
});
