// @vitest-environment node
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEMO_PDF_URL } from '@/features/demo/demoScore';

const ROOT = process.cwd();

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('marketing surface guards', () => {
    it('keeps /try demo free of play-along, fingering, AI-generated marks, and Founding offers', () => {
        const demoFiles = walk(resolve(ROOT, 'src/features/demo')).filter(
            (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
        );
        expect(demoFiles.length).toBeGreaterThan(0);
        const forbidden =
            /\b(play-along|playalong|fingering|founding|ai-generated|smart import|analyze-annotations)\b/i;
        const offenders = demoFiles
            .filter((file) => forbidden.test(stripComments(readFileSync(file, 'utf8'))))
            .map((file) => relative(ROOT, file));
        expect(offenders).toEqual([]);
    });

    it('serves the public-domain Wier edition of Für Elise (IMSLP #05929) at the demo score URL', () => {
        const score = readFileSync(join(ROOT, 'public', DEMO_PDF_URL));
        expect(createHash('sha256').update(score).digest('hex')).toBe(
            'cb72253e554c14ca102b6260c0e20c7c2245f3b4cdfe0773578a03001176cf0f',
        );
    });
});
