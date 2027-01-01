import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildAudiverisArgs, discoverOutputs, parseExtraOpts, PLAY_ALONG_AUDIVERIS_OPTIONS } from './audiveris.js';

describe('parseExtraOpts', () => {
    it('splits on whitespace and keeps quoted tokens', () => {
        expect(parseExtraOpts(undefined)).toEqual([]);
        expect(parseExtraOpts('  ')).toEqual([]);
        expect(parseExtraOpts('-sheets 1-2')).toEqual(['-sheets', '1-2']);
        expect(parseExtraOpts('-option "Book.Lyrics=false"')).toEqual(['-option', 'Book.Lyrics=false']);
    });
});

describe('buildAudiverisArgs', () => {
    it('includes play-along defaults and sheets range as one token', () => {
        const prev = process.env.AUDIVERIS_EXTRA_OPTS;
        delete process.env.AUDIVERIS_EXTRA_OPTS;
        try {
            expect(buildAudiverisArgs('/in.pdf', '/out', { sheets: { from: 2, to: 5 } })).toEqual([
                '-batch',
                '-export',
                '-output',
                '/out',
                ...PLAY_ALONG_AUDIVERIS_OPTIONS,
                '-sheets',
                '2-5',
                '--',
                '/in.pdf',
            ]);
            expect(buildAudiverisArgs('/in.pdf', '/out', { sheets: { from: 3, to: 3 } })).toContain('3');
        } finally {
            if (prev === undefined) {
                delete process.env.AUDIVERIS_EXTRA_OPTS;
            } else {
                process.env.AUDIVERIS_EXTRA_OPTS = prev;
            }
        }
    });

    it('appends AUDIVERIS_EXTRA_OPTS before call-site extras', () => {
        const prev = process.env.AUDIVERIS_EXTRA_OPTS;
        process.env.AUDIVERIS_EXTRA_OPTS = '-force';
        try {
            const args = buildAudiverisArgs('/in.pdf', '/out', { extraArgs: ['-transcribe'] });
            const forceAt = args.indexOf('-force');
            const transcribeAt = args.indexOf('-transcribe');
            expect(forceAt).toBeGreaterThan(-1);
            expect(transcribeAt).toBeGreaterThan(forceAt);
        } finally {
            if (prev === undefined) {
                delete process.env.AUDIVERIS_EXTRA_OPTS;
            } else {
                process.env.AUDIVERIS_EXTRA_OPTS = prev;
            }
        }
    });
});

describe('discoverOutputs', () => {
    const tempDirs: string[] = [];

    const makeTempDir = async (): Promise<string> => {
        const dir = await mkdtemp(join(tmpdir(), 'cleffy-audiveris-'));
        tempDirs.push(dir);
        return dir;
    };

    const writeFixtures = async (dir: string, relPaths: string[]): Promise<void> => {
        for (const rel of relPaths) {
            const full = join(dir, rel);
            await mkdir(dirname(full), { recursive: true });
            await writeFile(full, Buffer.alloc(0));
        }
    };

    const shuffled = <T>(items: T[]): T[] => {
        const out = [...items];
        for (let i = out.length - 1; i > 0; i--) {
            const j = (i * 7 + 3) % (i + 1);
            [out[i], out[j]] = [out[j]!, out[i]!];
        }
        return out;
    };

    afterEach(async () => {
        while (tempDirs.length > 0) {
            await rm(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it.each([2, 9, 10, 12, 20])('orders %i numbered movements numerically regardless of write order', async (count) => {
        const dir = await makeTempDir();
        const expectedNames = Array.from({ length: count }, (_, i) => `original.mvt${i + 1}.mxl`);
        await writeFixtures(dir, shuffled(expectedNames));

        const { mxlPaths, omrPath } = await discoverOutputs(dir);
        expect(omrPath).toBeNull();
        expect(mxlPaths).toHaveLength(count);
        expect(mxlPaths).toEqual(expectedNames.map((name) => join(dir, name)));
    });

    it('orders numbered movements numerically when numbering has gaps', async () => {
        const dir = await makeTempDir();
        await writeFixtures(dir, [
            'book.mvt11.mxl',
            'book.mvt3.mxl',
            'book.mvt25.mxl',
            'book.mvt10.mxl',
            'book.mvt1.mxl',
        ]);

        const { mxlPaths } = await discoverOutputs(dir);
        expect(mxlPaths).toEqual(
            ['book.mvt1.mxl', 'book.mvt3.mxl', 'book.mvt10.mxl', 'book.mvt11.mxl', 'book.mvt25.mxl'].map((name) =>
                join(dir, name),
            ),
        );
    });

    it('discovers and orders case-insensitive .mxl extensions numerically', async () => {
        const dir = await makeTempDir();
        await writeFixtures(dir, ['book.mvt10.MXL', 'book.mvt2.Mxl', 'book.mvt11.mXl', 'book.mvt1.mxl']);

        const { mxlPaths } = await discoverOutputs(dir);
        expect(mxlPaths).toEqual(
            ['book.mvt1.mxl', 'book.mvt2.Mxl', 'book.mvt10.MXL', 'book.mvt11.mXl'].map((name) => join(dir, name)),
        );
    });

    it('retains equal numeric identifiers in deterministic prior lexical order', async () => {
        const dir = await makeTempDir();
        const files = ['book.mvt2.mxl', 'book.mvt02.mxl', 'book.mvt002.mxl', 'book.mvt10.mxl', 'book.mvt1.mxl'];
        await writeFixtures(dir, files);

        const { mxlPaths } = await discoverOutputs(dir);
        expect(mxlPaths).toHaveLength(files.length);
        expect(mxlPaths).toEqual(
            ['book.mvt1.mxl', 'book.mvt002.mxl', 'book.mvt02.mxl', 'book.mvt2.mxl', 'book.mvt10.mxl'].map((name) =>
                join(dir, name),
            ),
        );
    });

    it('compares arbitrarily large movement numbers without precision loss', async () => {
        const dir = await makeTempDir();
        const bigA = 'book.mvt99999999999999999999.mxl';
        const bigB = 'book.mvt100000000000000000000.mxl';
        await writeFixtures(dir, [bigB, bigA]);

        const { mxlPaths } = await discoverOutputs(dir);
        expect(mxlPaths).toEqual([join(dir, bigA), join(dir, bigB)]);
    });

    it('preserves single-export behavior', async () => {
        const dir = await makeTempDir();
        await writeFixtures(dir, ['book.mxl']);

        expect(await discoverOutputs(dir)).toEqual({
            mxlPaths: [join(dir, 'book.mxl')],
            omrPath: null,
        });
    });

    it('keeps unrelated names with digits and invalid suffixes in their prior lexical positions', async () => {
        const dir = await makeTempDir();
        const files = [
            'a.mvt.mxl',
            'a.mvt-1.mxl',
            'a.mvt1.mxl',
            'a.mvt10.mxl',
            'a.mvt1a.mxl',
            'a.mvt2.mxl',
            'a.mvtx.mxl',
            'book.mvt1.mxl',
            'book.mvt10.mxl',
            'book.mvt2.mxl',
            'book.mxl',
            'op10.mxl',
            'op2.mxl',
            'part12.mxl',
            'part2.mxl',
        ];
        await writeFixtures(dir, shuffled(files));

        const { mxlPaths } = await discoverOutputs(dir);
        const lexical = files.map((name) => join(dir, name)).sort();
        const unrelated = [
            'a.mvt.mxl',
            'a.mvt-1.mxl',
            'a.mvt1a.mxl',
            'a.mvtx.mxl',
            'book.mxl',
            'op10.mxl',
            'op2.mxl',
            'part12.mxl',
            'part2.mxl',
        ].map((name) => join(dir, name));

        for (const path of unrelated) {
            expect(mxlPaths.indexOf(path)).toBe(lexical.indexOf(path));
        }

        expect(mxlPaths).toEqual(
            [
                'a.mvt-1.mxl',
                'a.mvt.mxl',
                'a.mvt1.mxl',
                'a.mvt2.mxl',
                'a.mvt1a.mxl',
                'a.mvt10.mxl',
                'a.mvtx.mxl',
                'book.mvt1.mxl',
                'book.mvt2.mxl',
                'book.mvt10.mxl',
                'book.mxl',
                'op10.mxl',
                'op2.mxl',
                'part12.mxl',
                'part2.mxl',
            ].map((name) => join(dir, name)),
        );
    });

    it('keeps distinct book bases and directories in separate numerically ordered groups', async () => {
        const dir = await makeTempDir();
        const files = [
            'Book.mvt10.mxl',
            'Book.mvt2.mxl',
            'Book.mvt1.mxl',
            'book.mvt10.mxl',
            'book.mvt2.mxl',
            'book.mvt1.mxl',
            'dirA/book.mvt10.mxl',
            'dirA/book.mvt2.mxl',
            'dirA/book.mvt1.mxl',
            'dirB/book.mvt10.mxl',
            'dirB/book.mvt2.mxl',
            'dirB/book.mvt1.mxl',
        ];
        await writeFixtures(dir, shuffled(files));

        const { mxlPaths } = await discoverOutputs(dir);
        expect(mxlPaths).toEqual(
            [
                'Book.mvt1.mxl',
                'Book.mvt2.mxl',
                'Book.mvt10.mxl',
                'book.mvt1.mxl',
                'book.mvt2.mxl',
                'book.mvt10.mxl',
                'dirA/book.mvt1.mxl',
                'dirA/book.mvt2.mxl',
                'dirA/book.mvt10.mxl',
                'dirB/book.mvt1.mxl',
                'dirB/book.mvt2.mxl',
                'dirB/book.mvt10.mxl',
            ].map((name) => join(dir, name)),
        );
    });

    it('preserves nested discovery depth limits and OMR selection', async () => {
        const dir = await makeTempDir();
        await writeFixtures(dir, [
            'd1/d2/d3/book.mvt10.mxl',
            'd1/d2/d3/book.mvt2.mxl',
            'd1/d2/d3/book.mvt1.mxl',
            'd1/d2/d3/d4/too-deep.mxl',
            'book.OMR',
        ]);

        const { mxlPaths, omrPath } = await discoverOutputs(dir);
        expect(mxlPaths).toEqual(
            ['d1/d2/d3/book.mvt1.mxl', 'd1/d2/d3/book.mvt2.mxl', 'd1/d2/d3/book.mvt10.mxl'].map((name) =>
                join(dir, name),
            ),
        );
        expect(omrPath).toBe(join(dir, 'book.OMR'));

        const omrOnlyDir = await makeTempDir();
        await writeFixtures(omrOnlyDir, ['lone.omr']);
        expect(await discoverOutputs(omrOnlyDir)).toEqual({
            mxlPaths: [],
            omrPath: join(omrOnlyDir, 'lone.omr'),
        });
    });
});
