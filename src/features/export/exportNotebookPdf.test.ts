// @vitest-environment jsdom
import { inflateSync } from 'node:zlib';

import { PDFArray, PDFDocument, PDFRawStream, type LoadOptions } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    buildNotebookPdf,
    exportNotebookPdf,
    notebookSheets,
    type LessonPageRenderer,
} from '@/features/export/exportNotebookPdf';
import * as exportPdf from '@/features/export/exportPdf';
import { flatten } from '@/features/export/exportWorker';
import type { NotebookDay } from '@/features/notes/NotebookView';
import { paperPdf } from '@/features/viewer/lessonPage/paperPdf';
import { getSupabase } from '@/lib/supabase';
import type { AnnotationRow, LessonPageRow, PracticeNoteRow } from '@/types/database';
import type { Annotation } from '@/types/models';

vi.mock('@/lib/supabase', () => ({
    getSupabase: vi.fn(),
}));

const baseRow = {
    document_id: 'score-1',
    author_id: 'teacher-1',
    student_user_id: 'ana',
    shared: true,
    created_at: '2026-12-15T10:00:00Z',
    updated_at: '2026-12-15T10:00:00Z',
};

const makeNote = (
    id: string,
    noted_on: string,
    body: string,
    overrides: Partial<PracticeNoteRow> = {},
): PracticeNoteRow => ({
    ...baseRow,
    id,
    noted_on,
    body,
    ...overrides,
});

const makePage = (
    id: string,
    noted_on: string,
    position = 1,
    overrides: Partial<LessonPageRow> = {},
): LessonPageRow => ({
    ...baseRow,
    id,
    noted_on,
    position,
    paper: 'staff',
    student_can_draw: false,
    title: null,
    last_written_at: null,
    ...overrides,
});

const makeDay = (date: string, label: string, notes: PracticeNoteRow[], pages: LessonPageRow[]): NotebookDay => ({
    date,
    label,
    summary: '',
    notes,
    pages,
});

const stroke = (id: string, lessonPageId: string): Annotation => ({
    id,
    docId: 'score-1',
    page: 0,
    kind: 'stroke',
    color: '#dc2626',
    payload: { pts: [0.1, 0.2, 0.5, 0.3, 0.25, 0.5, 0.5, 0.2, 0.5], w: 0.004, sp: 1 },
    createdBy: 'teacher-1',
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
    deletedAt: null,
    seq: 1,
    lessonPageId,
});

const inflateStream = (stream: PDFRawStream): string => {
    try {
        return inflateSync(stream.contents).toString('latin1');
    } catch {
        return Buffer.from(stream.contents).toString('latin1');
    }
};

const decodedPageStreams = async (bytes: Uint8Array, options?: LoadOptions): Promise<string[]> => {
    const doc = await PDFDocument.load(bytes, options);
    return doc.getPages().map((page) => {
        const contents = page.node.Contents();
        if (!contents) {
            return '';
        }
        const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
        return refs
            .map((ref) => {
                const resolved = doc.context.lookup(ref);
                return resolved instanceof PDFRawStream ? inflateStream(resolved) : '';
            })
            .join('\n');
    });
};

const extractText = (stream: string): string => {
    const pieces: string[] = [];
    for (const match of stream.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
        pieces.push(Buffer.from(match[1] ?? '', 'hex').toString('latin1'));
    }
    return pieces.join(' ');
};

const flattenRenderer =
    (annotationsByPage: ReadonlyMap<string, Annotation[]> = new Map()): LessonPageRenderer =>
    async (page) =>
        flatten({
            bytes: await paperPdf(page.paper),
            annotations: annotationsByPage.get(page.id) ?? [],
        });

beforeEach(() => {
    vi.restoreAllMocks();
});

describe('exportNotebookPdf', () => {
    it('keeps the marked-up score first when flatten preserves the Encrypt trailer', async () => {
        const score = await PDFDocument.create();
        score.addPage().drawText('Minuet');
        score.context.trailerInfo.Encrypt = score.context.register(score.context.obj({}));
        const bytes = new Uint8Array(await score.save()).buffer;
        const marked = await flatten({ bytes, annotations: [stroke('s1', 'p1')] });

        const out = await buildNotebookPdf(
            [{ kind: 'day', date: '2026-12-15', label: 'Tue, Dec 15', notes: ['Play softly'] }],
            flattenRenderer(),
            new File([marked as BlobPart], 'score.pdf', { type: 'application/pdf' }),
        );

        const streams = await decodedPageStreams(out, { ignoreEncryption: true });
        expect(streams.map(extractText)).toEqual(['Minuet', expect.stringContaining('Play softly')]);
        expect(streams[0]).toContain('0.8627');
    });

    it('leaves private notes and pages out unless includePrivate', async () => {
        const sharedNote = makeNote('n-shared', '2026-12-15', 'Keep the left hand light');
        const privateNote = makeNote('n-private', '2026-12-15', 'Teacher reminder about recital dress', {
            shared: false,
        });
        const otherStudentNote = makeNote('n-other', '2026-12-15', 'Benji scale tempo', {
            student_user_id: 'benji',
        });
        const sharedPage = makePage('p-shared', '2026-12-15', 1);
        const privatePage = makePage('p-private', '2026-12-15', 2, { shared: false });
        const privateOnlyDay = makeDay(
            '2026-12-03',
            'Thu, Dec 3',
            [makeNote('n-only-private', '2026-12-03', 'Private planning day', { shared: false })],
            [makePage('p-only-private', '2026-12-03', 1, { shared: false })],
        );
        const days = [
            makeDay(
                '2026-12-15',
                'Tue, Dec 15',
                [sharedNote, privateNote, otherStudentNote],
                [sharedPage, privatePage],
            ),
            privateOnlyDay,
        ];

        const renderedIds: string[] = [];
        const renderPage: LessonPageRenderer = async (page) => {
            renderedIds.push(page.id);
            return flattenRenderer()(page);
        };

        const publicSheets = notebookSheets(days, { includePrivate: false });
        const publicPdf = await buildNotebookPdf(publicSheets, renderPage);
        const publicStreams = await decodedPageStreams(publicPdf);
        const publicText = publicStreams.map(extractText).join('\n');

        expect((await PDFDocument.load(publicPdf)).getPageCount()).toBe(2);
        expect(renderedIds).toEqual(['p-shared']);
        expect(renderedIds).not.toContain('p-private');
        expect(renderedIds).not.toContain('p-only-private');
        expect(publicText).toContain('Keep the left hand light');
        expect(publicText).not.toContain('Teacher reminder about recital dress');
        expect(publicText).not.toContain('Private planning day');
        expect(publicText).not.toContain('Thu, Dec 3');

        const studentSheets = notebookSheets(days, { includePrivate: false, studentUserId: 'ana' });
        const studentPdf = await buildNotebookPdf(studentSheets, flattenRenderer());
        const studentText = (await decodedPageStreams(studentPdf)).map(extractText).join('\n');
        expect(studentText).toContain('Keep the left hand light');
        expect(studentText).not.toContain('Teacher reminder about recital dress');
        expect(studentText).not.toContain('Benji scale tempo');

        const allRenderedIds: string[] = [];
        const fullSheets = notebookSheets(days, { includePrivate: true });
        const fullPdf = await buildNotebookPdf(fullSheets, async (page) => {
            allRenderedIds.push(page.id);
            return flattenRenderer()(page);
        });
        const fullText = (await decodedPageStreams(fullPdf)).map(extractText).join('\n');

        expect((await PDFDocument.load(fullPdf)).getPageCount()).toBe(5);
        expect(allRenderedIds).toEqual(['p-shared', 'p-private', 'p-only-private']);
        expect(fullText).toContain('Teacher reminder about recital dress');
        expect(fullText).toContain('Private planning day');
    });

    it('each day starts a new sheet and each page is one sheet', async () => {
        const day1 = makeDay(
            '2026-12-15',
            'Tue, Dec 15',
            [makeNote('n1', '2026-12-15', 'Hands together on bars 1–8, slow.')],
            [makePage('p1-second', '2026-12-15', 2, { paper: 'blank' }), makePage('p1-first', '2026-12-15', 1)],
        );
        const day2 = makeDay(
            '2026-12-10',
            'Thu, Dec 10',
            [makeNote('n2', '2026-12-10', 'Count in three with a light beat two.')],
            [makePage('p2-first', '2026-12-10', 1)],
        );

        const renderedOrder: string[] = [];
        const annotations = new Map<string, Annotation[]>([['p1-first', [stroke('s1', 'p1-first')]]]);
        const sheets = notebookSheets([day1, day2], { includePrivate: true });
        const out = await buildNotebookPdf(sheets, async (page) => {
            renderedOrder.push(page.id);
            return flattenRenderer(annotations)(page);
        });

        expect((await PDFDocument.load(out)).getPageCount()).toBe(5);
        expect(renderedOrder).toEqual(['p1-first', 'p1-second', 'p2-first']);

        const streams = await decodedPageStreams(out);
        const texts = streams.map(extractText);
        expect(texts[0]).toContain('Tue, Dec 15');
        expect(texts[0]).toContain('Hands together on bars 1-8, slow.');
        expect(texts[1]).not.toContain('Tue, Dec 15');
        expect(streams[1]).toContain('0.8627');
        expect(texts[2]).not.toContain('Thu, Dec 10');
        expect(texts[3]).toContain('Thu, Dec 10');
        expect(texts[3]).toContain('Count in three with a light beat two.');
        expect(texts[4]).not.toContain('Thu, Dec 10');
    });

    it('wraps a long note onto a continuation sheet before the next day starts a fresh sheet', async () => {
        const longBody = Array.from({ length: 50 }, (_, i) => `Practice line ${i + 1}: keep wrists relaxed.`).join(
            '\n',
        );
        const days = [
            makeDay('2026-12-15', 'Tue, Dec 15', [makeNote('n-long', '2026-12-15', longBody)], []),
            makeDay('2026-12-10', 'Thu, Dec 10', [], [makePage('p-only', '2026-12-10', 1)]),
        ];

        const sheets = notebookSheets(days, { includePrivate: true });
        const out = await buildNotebookPdf(sheets, flattenRenderer());
        const doc = await PDFDocument.load(out);
        const texts = (await decodedPageStreams(out)).map(extractText);

        expect(doc.getPageCount()).toBe(4);
        expect(texts[0]).toContain('Tue, Dec 15');
        expect(texts[0]).toContain('Practice line 1:');
        expect(texts[1]).not.toContain('Tue, Dec 15');
        expect(texts[1]).toContain('Practice line 50:');
        expect(texts[2]).toContain('Thu, Dec 10');
        expect(texts[2]).not.toContain('Typed notes');
    });

    it('reads server strokes under RLS, scopes to one day, and names the file', async () => {
        const serverRow: AnnotationRow = {
            id: 'a-1',
            document_id: 'score-1',
            page: 0,
            kind: 'stroke',
            color: '#dc2626',
            payload: { pts: [0.1, 0.2, 0.5, 0.4, 0.2, 0.5, 0.6, 0.3, 0.5], w: 0.004, sp: 1 },
            created_by: 'teacher-1',
            created_at: '2026-12-15T10:00:00Z',
            updated_at: '2026-12-15T10:00:00Z',
            deleted_at: null,
            seq: 1,
            lesson_page_id: 'p-1',
        };
        const range = vi.fn().mockResolvedValue({ data: [serverRow], error: null });
        const orderId = vi.fn().mockReturnValue({ range });
        const orderSeq = vi.fn().mockReturnValue({ order: orderId });
        const isDeleted = vi.fn().mockReturnValue({ order: orderSeq });
        const inPages = vi.fn().mockReturnValue({ is: isDeleted });
        const select = vi.fn().mockReturnValue({ in: inPages });
        const from = vi.fn().mockReturnValue({ select });
        vi.mocked(getSupabase).mockReturnValue({ from } as never);

        const workerSpy = vi.spyOn(exportPdf, 'runExportWorker').mockImplementation((request) => flatten(request));

        const days = [
            makeDay(
                '2026-12-15',
                'Tue, Dec 15',
                [makeNote('n-1', '2026-12-15', 'Slow practice')],
                [makePage('p-1', '2026-12-15', 1)],
            ),
            makeDay('2026-12-10', 'Thu, Dec 10', [makeNote('n-2', '2026-12-10', 'Earlier lesson')], []),
        ];

        const singleDayFile = await exportNotebookPdf({
            title: 'Bach: Minuet in G',
            scope: 'day',
            days,
            selectedDate: '2026-12-15',
            includePrivate: true,
        });

        expect(singleDayFile.name).toBe('Bach- Minuet in G notebook 2026-12-15.pdf');
        expect(from).toHaveBeenCalledWith('annotations');
        expect(inPages).toHaveBeenCalledWith('lesson_page_id', ['p-1']);
        expect(workerSpy).toHaveBeenCalledTimes(1);
        const bytes = new Uint8Array(await singleDayFile.arrayBuffer());
        expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
        const text = (await decodedPageStreams(bytes)).map(extractText).join('\n');
        expect(text).toContain('Slow practice');
        expect(text).not.toContain('Earlier lesson');
    });

    it('draws all 1001 strokes of a page past the 1,000-row response cap', async () => {
        const rows = Array.from({ length: 1001 }, (_, n) => ({ ...stroke(`a-${n}`, 'p-1'), lesson_page_id: 'p-1' }));
        const query = {
            select: () => query,
            in: () => query,
            is: () => query,
            order: () => query,
            range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null }),
        };
        vi.mocked(getSupabase).mockReturnValue({ from: () => query } as never);
        const worker = vi
            .spyOn(exportPdf, 'runExportWorker')
            .mockClear()
            .mockImplementation(async ({ bytes }) => new Uint8Array(bytes));

        await exportNotebookPdf({
            title: 'Minuet',
            scope: 'day',
            days: [makeDay('2026-12-15', 'Tue, Dec 15', [], [makePage('p-1', '2026-12-15')])],
            selectedDate: '2026-12-15',
            includePrivate: true,
        });

        expect(worker.mock.calls[0]?.[0].annotations.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
    });

    it('rejects exporting when filtering leaves no notes or pages', async () => {
        const days = [
            makeDay('2026-12-15', 'Tue, Dec 15', [makeNote('n-priv', '2026-12-15', 'Only me', { shared: false })], []),
        ];
        await expect(
            exportNotebookPdf({
                title: 'Minuet in G',
                scope: 'all',
                days,
                selectedDate: '2026-12-15',
                includePrivate: false,
            }),
        ).rejects.toThrow('There are no shared notes or pages to export.');
    });
});
