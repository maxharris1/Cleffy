import type { LessonPagePaper } from '@/types/database';

export const PAPER_WIDTH = 612;
export const PAPER_HEIGHT = 792;

// Staff paper as drawn in docs/design/lesson-notes/live-lesson.html: a 460-unit
// wide sheet inside the page's margins, a five-line staff every 74 units.
const MARGIN_X = 33;
const MARGIN_TOP = 35;
const UNIT = (PAPER_WIDTH - 2 * MARGIN_X) / 460;
const SHEET_HEIGHT = 590;
const FIRST_STAFF = 50;
const STAFF_PERIOD = 74;
const LINE_GAP = 7;
const STAFF_SPAN = 4 * LINE_GAP;

const papers = new Map<LessonPagePaper, Promise<ArrayBuffer>>();

const buildPaper = async (paper: LessonPagePaper): Promise<ArrayBuffer> => {
    const { PDFDocument, rgb } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([PAPER_WIDTH, PAPER_HEIGHT]);
    if (paper === 'staff') {
        for (let top = FIRST_STAFF; top + STAFF_SPAN <= SHEET_HEIGHT; top += STAFF_PERIOD) {
            for (let line = 0; line < 5; line++) {
                const y = PAPER_HEIGHT - MARGIN_TOP - (top + line * LINE_GAP) * UNIT;
                page.drawLine({
                    start: { x: MARGIN_X, y },
                    end: { x: PAPER_WIDTH - MARGIN_X, y },
                    thickness: 0.9 * UNIT,
                    color: rgb(168 / 255, 162 / 255, 158 / 255),
                });
            }
        }
    }
    const bytes = await doc.save();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

/**
 * A one-page US letter PDF of the given paper. The page renders through the
 * score's own PDF pipeline, so ink works unchanged.
 */
export const paperPdf = (paper: LessonPagePaper): Promise<ArrayBuffer> => {
    let pending = papers.get(paper);
    if (!pending) {
        pending = buildPaper(paper);
        papers.set(paper, pending);
    }
    return pending;
};
