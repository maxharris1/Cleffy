import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { paperPdf } from '@/features/viewer/lessonPage/paperPdf';

describe('paperPdf', () => {
    it.each(['blank', 'staff'] as const)('builds one letter-size %s page', async (paper) => {
        const doc = await PDFDocument.load(await paperPdf(paper));
        expect(doc.getPageCount()).toBe(1);
        expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    });

    it('builds each paper once and keeps staff and blank apart', async () => {
        const staff = await paperPdf('staff');
        expect(await paperPdf('staff')).toBe(staff);
        const blank = await paperPdf('blank');
        expect(blank.byteLength).toBeLessThan(staff.byteLength);
    });
});
