import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { paperPdf } from '@/features/viewer/lessonPage/paperPdf';

afterEach(() => {
    vi.doUnmock('pdf-lib');
    vi.resetModules();
});

describe('paperPdf', () => {
    it.each(['blank', 'staff'] as const)('builds one letter-size %s page', async (paper) => {
        const doc = await PDFDocument.load(await paperPdf(paper));
        expect(doc.getPageCount()).toBe(1);
        expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    });

    it.each([
        ['blank', 0],
        ['staff', 7 * 5],
    ] as const)('draws the lines of %s paper in the viewer’s own PDF reader', async (paper, lines) => {
        const bytes = await paperPdf(paper);
        const task = pdfjs.getDocument({ data: bytes.slice(0), stopAtErrors: true });
        const doc = await task.promise;
        const { fnArray } = await (await doc.getPage(1)).getOperatorList();
        expect(fnArray.filter((fn) => fn === pdfjs.OPS.constructPath)).toHaveLength(lines);
        await task.destroy();
    });

    it('points its cross-reference table at each object', async () => {
        const pdf = new TextDecoder().decode(await paperPdf('staff'));
        const xref = Number(/startxref\n(\d+)\n/.exec(pdf)?.[1]);
        expect(pdf.slice(xref, xref + 5)).toBe('xref\n');
        const offsets = [...pdf.slice(xref).matchAll(/(\d{10}) 00000 n \n/g)].map((entry) => Number(entry[1]));
        expect(offsets.map((offset) => pdf.slice(offset, offset + 7))).toEqual([1, 2, 3, 4].map((n) => `${n} 0 obj`));
    });

    it('needs no PDF library, so a lesson page never waits for one to download', async () => {
        vi.resetModules();
        vi.doMock('pdf-lib', () => {
            throw new Error('Failed to fetch dynamically imported module');
        });
        const fresh = await import('@/features/viewer/lessonPage/paperPdf');
        expect((await fresh.paperPdf('staff')).byteLength).toBeGreaterThan(0);
    });

    it('builds each paper once and keeps staff and blank apart', async () => {
        const staff = await paperPdf('staff');
        expect(await paperPdf('staff')).toBe(staff);
        const blank = await paperPdf('blank');
        expect(blank.byteLength).toBeLessThan(staff.byteLength);
    });
});
