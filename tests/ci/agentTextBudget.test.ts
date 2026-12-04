// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const filesUnder = (dir: string): string[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? filesUnder(path) : [path];
    });
};

describe('agent-facing text budget', () => {
    it('keeps the root CLAUDE.md within 1 KiB', () => {
        const size = statSync('CLAUDE.md').size;
        expect(size).toBeGreaterThan(0);
        expect(size).toBeLessThanOrEqual(1024);
    });

    it('keeps the factory.md brief notes within 1 KiB', () => {
        const raw = readFileSync('factory.md', 'utf8');
        const match = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(raw);
        expect(match).not.toBeNull();
        expect(Buffer.byteLength(match![1]!.trim(), 'utf8')).toBeLessThanOrEqual(1024);
    });

    it('keeps the retired instruction files out of the repo', () => {
        expect(existsSync('AGENTS.md')).toBe(false);
        for (const dir of ['.agents', '.claude/docs', '.claude/vendor']) {
            expect(filesUnder(dir)).toEqual([]);
        }
    });

    it('reserves the skill directory for verify-cleffy and its journeys', () => {
        expect(readdirSync('.claude/skills')).toEqual(['verify-cleffy']);
    });
});
