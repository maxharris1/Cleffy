import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScoreData } from './scoreData.js';

const { runAudiverisMock, cacheLookupMock, cacheStoreMock } = vi.hoisted(() => ({
    runAudiverisMock: vi.fn(),
    cacheLookupMock: vi.fn(),
    cacheStoreMock: vi.fn(),
}));

vi.mock('./audiveris.js', () => ({
    runAudiveris: runAudiverisMock,
    timeoutForPages: () => 60_000,
}));

vi.mock('./jobStore.js', () => ({
    cacheLookup: cacheLookupMock,
    cacheStore: cacheStoreMock,
    completeJob: vi.fn(),
    failJob: vi.fn(),
    heartbeatJob: vi.fn(),
    mintSignedUrl: vi.fn(),
    sha256Hex: () => 'synthetic-hash',
    stillOwnsJob: vi.fn(),
}));

import { runJob } from './job.js';

const makeMxl = (xml: string): Buffer => {
    const zip = new AdmZip();
    zip.addFile(
        'META-INF/container.xml',
        Buffer.from('<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>', 'utf8'),
    );
    zip.addFile('score.xml', Buffer.from(xml, 'utf8'));
    return zip.toBuffer();
};

const makeOmr = (pages: readonly number[]): Buffer => {
    const zip = new AdmZip();
    for (const page of pages) {
        const xml = `<sheet><picture width="1000" height="1000"/><page id="${page}"><system id="1"><stack id="0" left="100" right="900"/><part><staff><lines><line><point x="100" y="200"/><point x="900" y="200"/></line><line><point x="100" y="240"/><point x="900" y="240"/></line></lines></staff></part></system></page></sheet>`;
        zip.addFile(`sheet#${page}/sheet#${page}.xml`, Buffer.from(xml, 'utf8'));
    }
    return zip.toBuffer();
};

const FOUR_PAGE_PDF = Buffer.from('%PDF-1.4\n/Type /Page\n/Type /Page\n/Type /Page\n/Type /Page\n%%EOF\n', 'latin1');

const buildRangeXml = (from: number, to: number, damageOnPage: number | null): string => {
    const countsA = [4, 1, 1, 1];
    const countsB = [1, 1, 2, 2];
    const attrs =
        '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>';
    const note = (step: string, dur: number, damaged = false) =>
        `<note><pitch><step>${step}</step><octave>4</octave>${damaged ? '<octave>5</octave>' : ''}</pitch><duration>${dur}</duration><voice>1</voice><staff>1</staff></note>`;
    const measuresFor = (part: 'A' | 'B') => {
        const out: string[] = [];
        for (let page = from; page <= to; page++) {
            const count = (part === 'A' ? countsA : countsB)[page - 1]!;
            const dur = 4 / count;
            const step = part === 'A' ? 'C' : page === 2 ? 'F' : 'D';
            const notes = Array.from({ length: count }, (_, idx) =>
                note(step, dur, part === 'B' && damageOnPage === page && idx === 0),
            ).join('');
            out.push(`<measure number="${page}">${page === from ? attrs : ''}${notes}</measure>`);
        }
        return out.join('');
    };
    return `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano A</part-name></score-part><score-part id="P2"><part-name>Piano B</part-name></score-part></part-list><part id="P1">${measuresFor('A')}</part><part id="P2">${measuresFor('B')}</part></score-partwise>`;
};

const runFourPageJob = async (damageOnPage: number | null): Promise<ScoreData> => {
    cacheLookupMock.mockResolvedValue(null);
    cacheStoreMock.mockResolvedValue(undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(FOUR_PAGE_PDF, { status: 200, headers: { 'content-length': String(FOUR_PAGE_PDF.byteLength) } }),
    );
    runAudiverisMock.mockImplementation(
        async (_pdfPath: string, outDir: string, options: { sheets?: { from: number; to: number } }) => {
            const { from, to } = options.sheets ?? { from: 1, to: 4 };
            const mxlPath = join(outDir, 'score.mxl');
            const omrPath = join(outDir, 'score.omr');
            await writeFile(mxlPath, makeMxl(buildRangeXml(from, to, damageOnPage)));
            await writeFile(omrPath, makeOmr(Array.from({ length: to - from + 1 }, (_, i) => from + i)));
            return {
                mxlPaths: [mxlPath],
                omrPath,
                jvmStartToFirstSheetMs: 10,
                perSheetMs: [],
                audiverisTotalMs: 20,
                stepDurationsMs: {},
                stepCounts: {},
            };
        },
    );

    let readyScore: ScoreData | null = null;
    await runJob(
        { documentId: 'doc-1810-overlap', pageCount: 4, pdfSignedUrl: 'https://example.invalid/score.pdf' },
        {
            processing: async () => undefined,
            ready: async (_docId, score) => {
                readyScore = score;
            },
            failed: async (_docId, code) => {
                throw new Error(`runJob failed unexpectedly: ${code}`);
            },
        },
    );
    if (!readyScore) {
        throw new Error('runJob did not emit ready score');
    }
    return readyScore;
};

afterEach(() => {
    vi.restoreAllMocks();
    runAudiverisMock.mockReset();
    cacheLookupMock.mockReset();
    cacheStoreMock.mockReset();
});

describe('runJob parallel merge uncertain_timed_note scoping', () => {
    it('excludes uncertain_timed_note confined to a discarded overlap page while warning when moved to a retained page', async () => {
        const clean = await runFourPageJob(null);
        const damagedOnDroppedOverlap = await runFourPageJob(2);
        const damagedOnRetainedPage = await runFourPageJob(3);

        expect(clean.notes.map((n) => n.p)).toEqual([60, 60, 60, 60, 60, 62, 62, 62, 62]);
        expect(clean.warnings).not.toContain('uncertain_timed_note');

        expect(damagedOnDroppedOverlap).toStrictEqual(clean);
        expect(damagedOnDroppedOverlap.warnings).not.toContain('uncertain_timed_note');

        expect(damagedOnRetainedPage.notes).toStrictEqual(clean.notes);
        expect(damagedOnRetainedPage.warnings).toContain('uncertain_timed_note');
    });
});
