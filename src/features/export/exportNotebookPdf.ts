import { PDFDocument, rgb, StandardFonts, type PDFFont } from 'pdf-lib';

import { fetchMusicFont, runExportWorker } from '@/features/export/exportPdf';
import { sanitizeWinAnsi } from '@/features/export/pdfMapping';
import { safeFileBase } from '@/features/export/shareFile';
import { sharedWithStudent } from '@/features/notes/lessonAccess';
import type { NotebookDay } from '@/features/notes/NotebookView';
import { annotationNeedsMusicFont } from '@/features/viewer/ink/musicFont';
import { PAPER_HEIGHT, PAPER_WIDTH, paperPdf } from '@/features/viewer/lessonPage/paperPdf';
import { getSupabase } from '@/lib/supabase';
import { fromServerRow } from '@/sync/syncEngine';
import type { LessonPageRow } from '@/types/database';
import type { Annotation } from '@/types/models';

export type NotebookExportScope = 'all' | 'day';

export type NotebookSheet =
    { kind: 'day'; date: string; label: string; notes: string[] } | { kind: 'page'; page: LessonPageRow };

export interface NotebookSheetsOptions {
    includePrivate: boolean;
    studentUserId?: string | null;
}

export interface ExportNotebookPdfOptions {
    title: string;
    score?: File;
    scope: NotebookExportScope;
    days: readonly NotebookDay[];
    selectedDate: string;
    includePrivate: boolean;
    studentUserId?: string | null;
}

export type LessonPageRenderer = (page: LessonPageRow) => Promise<Uint8Array>;

const MARGIN_X = 54;
const MARGIN_TOP = 60;
const MARGIN_BOTTOM = 54;
const CONTENT_WIDTH = PAPER_WIDTH - MARGIN_X * 2;
const HEADING_SIZE = 24;
const SUBHEAD_SIZE = 10;
const BODY_SIZE = 12;
const LINE_HEIGHT = 18;
const NOTE_GAP = 16;

const INK_COLOR = rgb(28 / 255, 25 / 255, 23 / 255);
const MUTED_COLOR = rgb(87 / 255, 83 / 255, 78 / 255);
const RULE_COLOR = rgb(227 / 255, 223 / 255, 211 / 255);

/** supabase/config.toml max_rows: PostgREST answers with at most this many rows. */
const POSTGREST_MAX_ROWS = 1000;
const PAGE_ID_BATCH = 100;

export const notebookSheets = (days: readonly NotebookDay[], options: NotebookSheetsOptions): NotebookSheet[] => {
    const sheets: NotebookSheet[] = [];
    for (const day of days) {
        const notes = options.includePrivate
            ? day.notes
            : day.notes.filter((note) => sharedWithStudent(note, options.studentUserId));
        const pages = options.includePrivate
            ? day.pages
            : day.pages.filter((page) => sharedWithStudent(page, options.studentUserId));
        if (notes.length === 0 && pages.length === 0) {
            continue;
        }
        sheets.push({
            kind: 'day',
            date: day.date,
            label: day.label,
            notes: notes.map((note) => note.body),
        });
        const ordered = [...pages].sort((a, b) => a.position - b.position);
        for (const page of ordered) {
            sheets.push({ kind: 'page', page });
        }
    }
    return sheets;
};

const toWinAnsi = (text: string): string =>
    sanitizeWinAnsi(
        text
            .replace(/\r\n?/g, '\n')
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201c\u201d]/g, '"')
            .replace(/\u2013/g, '-')
            .replace(/\u2014/g, '--')
            .replace(/\u2026/g, '...'),
    );

const breakLongWord = (word: string, font: PDFFont, size: number, maxWidth: number): string[] => {
    const pieces: string[] = [];
    let current = '';
    for (const ch of word) {
        const next = current + ch;
        if (current && font.widthOfTextAtSize(next, size) > maxWidth) {
            pieces.push(current);
            current = ch;
        } else {
            current = next;
        }
    }
    if (current) {
        pieces.push(current);
    }
    return pieces;
};

const wrapText = (text: string, font: PDFFont, size: number, maxWidth: number): string[] => {
    const lines: string[] = [];
    for (const paragraph of toWinAnsi(text).split('\n')) {
        const trimmed = paragraph.trim();
        if (!trimmed) {
            lines.push('');
            continue;
        }
        let current = '';
        for (const word of trimmed.split(/\s+/)) {
            const candidate = current ? `${current} ${word}` : word;
            if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
                current = candidate;
                continue;
            }
            if (current) {
                lines.push(current);
            }
            if (font.widthOfTextAtSize(word, size) <= maxWidth) {
                current = word;
            } else {
                const pieces = breakLongWord(word, font, size, maxWidth);
                lines.push(...pieces.slice(0, -1));
                current = pieces[pieces.length - 1] ?? '';
            }
        }
        if (current) {
            lines.push(current);
        }
    }
    return lines;
};

export const buildNotebookPdf = async (
    sheets: readonly NotebookSheet[],
    renderPage: LessonPageRenderer,
    score?: File,
): Promise<Uint8Array> => {
    const doc = score
        ? await PDFDocument.load(await score.arrayBuffer(), { ignoreEncryption: true })
        : await PDFDocument.create();
    const headingFont = await doc.embedFont(StandardFonts.TimesRomanBold);
    const subheadFont = await doc.embedFont(StandardFonts.HelveticaBold);
    const bodyFont = await doc.embedFont(StandardFonts.Helvetica);

    for (const sheet of sheets) {
        if (sheet.kind === 'page') {
            const rendered = await PDFDocument.load(await renderPage(sheet.page));
            const [copied] = await doc.copyPages(rendered, [0]);
            if (copied) {
                doc.addPage(copied);
            }
            continue;
        }

        let page = doc.addPage([PAPER_WIDTH, PAPER_HEIGHT]);
        let y = PAPER_HEIGHT - MARGIN_TOP;

        const heading = toWinAnsi(sheet.label);
        page.drawText(heading, {
            x: MARGIN_X,
            y: y - HEADING_SIZE,
            size: HEADING_SIZE,
            font: headingFont,
            color: INK_COLOR,
        });
        y -= HEADING_SIZE + 14;
        page.drawLine({
            start: { x: MARGIN_X, y },
            end: { x: PAPER_WIDTH - MARGIN_X, y },
            thickness: 1,
            color: RULE_COLOR,
        });
        y -= 24;

        if (sheet.notes.length === 0) {
            continue;
        }

        page.drawText('Typed notes', {
            x: MARGIN_X,
            y: y - SUBHEAD_SIZE,
            size: SUBHEAD_SIZE,
            font: subheadFont,
            color: MUTED_COLOR,
        });
        y -= SUBHEAD_SIZE + 16;

        sheet.notes.forEach((body, noteIndex) => {
            if (noteIndex > 0) {
                if (y - NOTE_GAP - LINE_HEIGHT < MARGIN_BOTTOM) {
                    page = doc.addPage([PAPER_WIDTH, PAPER_HEIGHT]);
                    y = PAPER_HEIGHT - MARGIN_TOP;
                } else {
                    const ruleY = y - NOTE_GAP / 2;
                    page.drawLine({
                        start: { x: MARGIN_X, y: ruleY },
                        end: { x: PAPER_WIDTH - MARGIN_X, y: ruleY },
                        thickness: 0.75,
                        color: RULE_COLOR,
                    });
                    y -= NOTE_GAP;
                }
            }

            const lines = wrapText(body, bodyFont, BODY_SIZE, CONTENT_WIDTH);
            for (const line of lines) {
                if (y - LINE_HEIGHT < MARGIN_BOTTOM) {
                    page = doc.addPage([PAPER_WIDTH, PAPER_HEIGHT]);
                    y = PAPER_HEIGHT - MARGIN_TOP;
                }
                if (line) {
                    page.drawText(line, {
                        x: MARGIN_X,
                        y: y - BODY_SIZE,
                        size: BODY_SIZE,
                        font: bodyFont,
                        color: INK_COLOR,
                    });
                }
                y -= LINE_HEIGHT;
            }
        });
    }

    return doc.save();
};

const fetchPageAnnotations = async (pageIds: readonly string[]): Promise<Map<string, Annotation[]>> => {
    const byPage = new Map<string, Annotation[]>();
    for (let start = 0; start < pageIds.length; start += PAGE_ID_BATCH) {
        const batch = pageIds.slice(start, start + PAGE_ID_BATCH);
        for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
            const { data, error } = await getSupabase()
                .from('annotations')
                .select('*')
                .in('lesson_page_id', batch)
                .is('deleted_at', null)
                .order('seq', { ascending: true })
                .order('id', { ascending: true })
                .range(from, from + POSTGREST_MAX_ROWS - 1);
            if (error) {
                throw new Error(`Could not load lesson page ink: ${error.message}`);
            }
            for (const row of data) {
                if (!row.lesson_page_id) {
                    continue;
                }
                const list = byPage.get(row.lesson_page_id) ?? [];
                list.push(fromServerRow(row));
                byPage.set(row.lesson_page_id, list);
            }
            if (data.length < POSTGREST_MAX_ROWS) {
                break;
            }
        }
    }
    return byPage;
};

export const exportNotebookPdf = async ({
    title,
    score,
    scope,
    days,
    selectedDate,
    includePrivate,
    studentUserId,
}: ExportNotebookPdfOptions): Promise<File> => {
    const targetDays = scope === 'day' ? days.filter((day) => day.date === selectedDate) : days;
    const sheets = notebookSheets(targetDays, { includePrivate, studentUserId });
    if (sheets.length === 0) {
        throw new Error(
            includePrivate ? 'There are no notes or pages to export.' : 'There are no shared notes or pages to export.',
        );
    }

    const pageIds = sheets.flatMap((sheet) => (sheet.kind === 'page' ? [sheet.page.id] : []));
    const annotationsByPage = await fetchPageAnnotations(pageIds);
    const allAnnotations = [...annotationsByPage.values()].flat();
    const musicFont = allAnnotations.some(annotationNeedsMusicFont) ? await fetchMusicFont() : undefined;

    const outBytes = await buildNotebookPdf(
        sheets,
        async (page) => {
            const bytes = await paperPdf(page.paper);
            const annotations = annotationsByPage.get(page.id) ?? [];
            if (annotations.length === 0) {
                return new Uint8Array(bytes);
            }
            return runExportWorker({ bytes, annotations, musicFont });
        },
        score,
    );

    const base = safeFileBase(title);
    const fileName = scope === 'day' ? `${base} notebook ${selectedDate}.pdf` : `${base} notebook.pdf`;
    return new File([new Blob([outBytes as BlobPart], { type: 'application/pdf' })], fileName, {
        type: 'application/pdf',
    });
};
