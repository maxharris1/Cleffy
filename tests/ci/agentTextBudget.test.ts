// @vitest-environment node
import { readFileSync, statSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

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
});
