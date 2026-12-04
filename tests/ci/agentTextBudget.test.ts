// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

const walkFiles = (dir: string): string[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walkFiles(path) : [path];
    });
};

describe('agent-facing text budget (anti-prose-creep guard)', () => {
    it('keeps root CLAUDE.md concise (<= 1024 bytes) instead of accumulating prose', () => {
        const size = statSync(resolve(ROOT, 'CLAUDE.md')).size;
        expect(size).toBeGreaterThan(0);
        expect(size).toBeLessThanOrEqual(1024);
    });

    it('keeps factory.md prose body minimal (<= 256 bytes after YAML frontmatter)', () => {
        const raw = readFileSync(resolve(ROOT, 'factory.md'), 'utf8');
        const match = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(raw);
        expect(match).not.toBeNull();
        const proseBytes = Buffer.byteLength((match?.[1] ?? '').trim(), 'utf8');
        expect(proseBytes).toBeLessThanOrEqual(256);
    });

    it('prevents unmeasured agent rule/skill sprawl in AGENTS.md, .agents/, .claude/skills/, .claude/docs/, and .claude/vendor/', () => {
        expect(existsSync(resolve(ROOT, 'AGENTS.md'))).toBe(false);
        expect(walkFiles(resolve(ROOT, '.agents'))).toEqual([]);
        expect(walkFiles(resolve(ROOT, '.claude/skills'))).toEqual([]);
        expect(walkFiles(resolve(ROOT, '.claude/docs'))).toEqual([]);
        expect(walkFiles(resolve(ROOT, '.claude/vendor'))).toEqual([]);
    });
});
