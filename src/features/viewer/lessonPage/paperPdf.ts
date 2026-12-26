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

/** The staves, as PDF page content: grey lines from margin to margin. */
const staffLines = (): string => {
    const lines: string[] = [`${168 / 255} ${162 / 255} ${158 / 255} RG`, `${0.9 * UNIT} w`];
    for (let top = FIRST_STAFF; top + STAFF_SPAN <= SHEET_HEIGHT; top += STAFF_PERIOD) {
        for (let line = 0; line < 5; line++) {
            const y = PAPER_HEIGHT - MARGIN_TOP - (top + line * LINE_GAP) * UNIT;
            lines.push(`${MARGIN_X} ${y} m ${PAPER_WIDTH - MARGIN_X} ${y} l S`);
        }
    }
    return lines.join('\n');
};

/**
 * Written out by hand rather than with pdf-lib: a lesson page draws nothing
 * until it has its paper, so it must not wait for a library to download, or
 * fail because it could not. Everything here is ASCII, so a string's length
 * is its length in bytes, which the cross-reference table depends on.
 */
const buildPaper = (paper: LessonPagePaper): ArrayBuffer => {
    const content = paper === 'staff' ? staffLines() : '';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAPER_WIDTH} ${PAPER_HEIGHT}] /Resources << >> /Contents 4 0 R >>`,
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ];
    let pdf = '%PDF-1.7\n';
    const offsets = objects.map((object, index) => {
        const offset = pdf.length;
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = pdf.length;
    const size = objects.length + 1;
    // Each entry is exactly 20 bytes, the space before the newline included.
    pdf += `xref\n0 ${size}\n0000000000 65535 f \n`;
    pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Uint8Array.from(pdf, (char) => char.charCodeAt(0)).buffer;
};

/**
 * A one-page US letter PDF of the given paper. The page renders through the
 * score's own PDF pipeline, so ink works unchanged.
 */
export const paperPdf = (paper: LessonPagePaper): Promise<ArrayBuffer> => {
    let pending = papers.get(paper);
    if (!pending) {
        pending = Promise.resolve(buildPaper(paper));
        papers.set(paper, pending);
    }
    return pending;
};
