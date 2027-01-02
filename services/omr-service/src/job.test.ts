import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NoteWarningCode } from './mergeScoreData.js';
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

interface Damage {
    kind: NoteWarningCode;
    pages: readonly number[];
}

const DAMAGED_PITCH: Record<NoteWarningCode, (step: string) => string> = {
    uncertain_timed_note: (step) => `<step>${step}</step><octave>4</octave><octave>5</octave>`,
    dropped_pitch: () => '<octave>4</octave>',
};

const buildRangeXml = (from: number, to: number, damage: Damage | null): string => {
    const countsA = [4, 1, 1, 1];
    const countsB = [1, 1, 2, 2];
    const attrs =
        '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>';
    const note = (step: string, dur: number, kind?: NoteWarningCode) =>
        `<note><pitch>${kind ? DAMAGED_PITCH[kind](step) : `<step>${step}</step><octave>4</octave>`}</pitch><duration>${dur}</duration><voice>1</voice><staff>1</staff></note>`;
    const measuresFor = (part: 'A' | 'B') => {
        const out: string[] = [];
        for (let page = from; page <= to; page++) {
            const count = (part === 'A' ? countsA : countsB)[page - 1]!;
            const dur = 4 / count;
            const step = part === 'A' ? 'C' : page === 2 ? 'F' : 'D';
            const notes = Array.from({ length: count }, (_, idx) =>
                note(step, dur, part === 'B' && idx === 0 && damage?.pages.includes(page) ? damage.kind : undefined),
            ).join('');
            out.push(`<measure number="${page}">${page === from ? attrs : ''}${notes}</measure>`);
        }
        return out.join('');
    };
    return `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano A</part-name></score-part><score-part id="P2"><part-name>Piano B</part-name></score-part></part-list><part id="P1">${measuresFor('A')}</part><part id="P2">${measuresFor('B')}</part></score-partwise>`;
};

const runFourPageJob = async (damage: Damage | null): Promise<ScoreData> => {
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
            await writeFile(mxlPath, makeMxl(buildRangeXml(from, to, damage)));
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

describe('runJob parallel merge note warning scoping', () => {
    it.each<NoteWarningCode>(['uncertain_timed_note', 'dropped_pitch'])(
        'scopes %s to the retained pages of a four-page merge',
        async (kind) => {
            const clean = await runFourPageJob(null);
            const damagedOnDroppedOverlap = await runFourPageJob({ kind, pages: [2] });
            const damagedOnRetainedPage = await runFourPageJob({ kind, pages: [3] });
            const damagedOnBothPages = await runFourPageJob({ kind, pages: [2, 3] });

            expect(clean.notes.map((n) => n.p)).toEqual([60, 60, 60, 60, 60, 62, 62, 62, 62]);
            expect(clean.warnings).not.toContain(kind);

            expect(damagedOnDroppedOverlap).toStrictEqual(clean);

            const damagedNoteTick = 3840;
            expect(clean.notes.filter((n) => n.t === damagedNoteTick)).toHaveLength(1);
            expect(damagedOnRetainedPage.notes).toStrictEqual(
                kind === 'dropped_pitch' ? clean.notes.filter((n) => n.t !== damagedNoteTick) : clean.notes,
            );
            expect(damagedOnRetainedPage.warnings.filter((code) => code === kind)).toEqual([kind]);
            expect(damagedOnBothPages).toStrictEqual(damagedOnRetainedPage);
        },
    );
});
