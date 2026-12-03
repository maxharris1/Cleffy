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

    it('keeps landing page free of AI-generated marks and Founding offer copy', () => {
        const landing = stripComments(readFileSync(resolve(ROOT, 'src/features/marketing/LandingPage.tsx'), 'utf8'));
        expect(landing).not.toMatch(/\b(founding|ai-generated)\b/i);
    });

    it('pins the demo score to public-domain Für Elise', () => {
        const demoScore = readFileSync(resolve(ROOT, 'src/features/demo/demoScore.ts'), 'utf8');
        expect(demoScore).toMatch(/Für Elise|Beethoven/i);
    });
});
