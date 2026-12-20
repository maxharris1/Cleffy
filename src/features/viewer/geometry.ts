import type { PageSize, ViewState } from '@/types/models';

/** Vertical gap between pages, in base (scale-1) units. */
export const PAGE_GAP = 16;

/** Tailwind's `sm` breakpoint (px): below it the viewer uses its phone layout. */
export const SM_BREAKPOINT = 640;

/**
 * Viewport px around the score at the top bound: beside the fitted page
 * column, and above page 1 under any strip covering the top. Phones follow
 * Flow-Phone-Viewer; larger screens keep the page gap there, which grows with
 * the zoom (`top: null`).
 */
const SCORE_MARGINS = {
    phone: { side: 10, top: 14 },
    wide: { side: PAGE_GAP, top: null },
} as const;

const scoreMargins = (viewportWidth: number) =>
    viewportWidth > 0 && viewportWidth < SM_BREAKPOINT ? SCORE_MARGINS.phone : SCORE_MARGINS.wide;

/** The top scroll bound: page 1 sits the top margin below the strip covering the top (`obscured`). */
const minScrollY = (scale: number, viewportWidth: number, obscured: ObscuredEdges): number => {
    const { top } = scoreMargins(viewportWidth);
    return (top === null ? 0 : PAGE_GAP * scale - top) - Math.max(0, obscured.top);
};

/**
 * The scrollY that starts the view on the row at content `rowTop`: below the
 * strip covering the top, with the page gap as margin, or the top bound for
 * the first row. Unclamped.
 */
export const rowTopScrollY = (
    rowTop: number,
    scale: number,
    viewportWidth: number,
    obscured: ObscuredEdges = NO_OBSCURED,
): number =>
    rowTop <= PAGE_GAP
        ? minScrollY(scale, viewportWidth, obscured)
        : (rowTop - PAGE_GAP) * scale - Math.max(0, obscured.top);

/** Minimum / maximum committed zoom. */
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 8;

/**
 * iOS Safari silently blanks canvases beyond per-canvas / total memory budgets.
 * Cap every backing bitmap's longest side; large scans stay sharp enough and
 * the app stays alive. (Plan §risks — top crash risk, baked in from M1.)
 */
export const MAX_BITMAP_SIDE = 4096;

/** Position of a page within the document column, in base (scale-1) units. */
export interface PageLayout {
    top: number;
    left: number;
    width: number;
    height: number;
}

export interface DocumentLayout {
    layouts: PageLayout[];
    /** Total content size in base units. */
    contentWidth: number;
    contentHeight: number;
}

/** One page per row, or two facing pages (a spread) per row. */
export type PageColumns = 1 | 2;

/**
 * Lay pages out in rows of `columns` pages, each page horizontally centered in
 * its column. One column is the classic vertical stack; two columns pair
 * pages 1|2, 3|4, … the way an open book does, an odd last page sitting alone
 * on the left. Rows are as tall as their tallest page, so pages in the same
 * row always share a `top` — the row is what page turning steps through.
 *
 * `coverPage` (two columns only) says the PDF opens on a title page: page 1
 * sits alone in the RIGHT column and the spreads after it pair 2|3, 4|5, …,
 * which is how printed music is engraved — page turns fall between systems
 * rather than mid-spread.
 */
export const computeDocumentLayout = (
    pages: readonly PageSize[],
    columns: PageColumns = 1,
    coverPage = false,
): DocumentLayout => {
    const columnWidth = pages.reduce((max, p) => Math.max(max, p.width), 0);
    const contentWidth = columns === 1 ? columnWidth : columnWidth * 2 + PAGE_GAP;
    const layouts: PageLayout[] = [];
    let y = PAGE_GAP;
    // The cover row holds one page and starts in the right column; every row
    // after it is a full-width spread starting on the left.
    let firstColumn = columns === 2 && coverPage ? 1 : 0;
    let i = 0;
    while (i < pages.length) {
        const row = pages.slice(i, i + columns - firstColumn);
        row.forEach((page, col) => {
            layouts.push({
                top: y,
                left: (firstColumn + col) * (columnWidth + PAGE_GAP) + (columnWidth - page.width) / 2,
                width: page.width,
                height: page.height,
            });
        });
        y += row.reduce((max, p) => Math.max(max, p.height), 0) + PAGE_GAP;
        i += row.length;
        firstColumn = 0;
    }
    return { layouts, contentWidth, contentHeight: y };
};

/** Px down the viewport to the middle of the part no strip covers (`obscured`). */
const uncoveredCenterPx = (viewportHeight: number, obscured: ObscuredEdges): number => {
    const top = Math.max(0, obscured.top);
    const visible = viewportHeight - top - Math.max(0, obscured.bottom);
    return visible > 0 ? top + visible / 2 : viewportHeight / 2;
};

/** Px of slack in the scroll-bound tests: a clamped view lands on them in float maths. */
const BOUND_EPSILON_PX = 0.5;

/**
 * The page a turn steps from: the first row being read in the part of the
 * viewport no strip covers — the first with at least half of itself in view,
 * or (a page taller than that part) with half of that part to itself. Not
 * the page at the centre, which the pager's label reads: zoomed out on a
 * tall iPad two or three rows fit at once, the centre sits on the second,
 * and a turn from there skipped the row below the one at the top — the label
 * jumped from p. 2 to p. 4. At fit width, where a page fills the view, the
 * two agree.
 */
export const turnFromPageIndex = (
    view: ViewState,
    viewportHeight: number,
    layouts: readonly PageLayout[],
    obscured: ObscuredEdges = NO_OBSCURED,
    viewportWidth = 0,
): number => {
    const top = Math.max(0, obscured.top);
    const bottom = viewportHeight - Math.max(0, obscured.bottom);
    const uncovered = Math.max(0, bottom - top);
    const index = layouts.findIndex((l) => {
        const rowTop = l.top * view.scale - view.scrollY;
        const rowHeight = l.height * view.scale;
        const inView = Math.min(rowTop + rowHeight, bottom) - Math.max(rowTop, top);
        return inView > 0 && inView >= Math.min(rowHeight, uncovered) / 2;
    });
    return index >= 0 ? index : focusedPageIndex(view, viewportHeight, layouts, obscured, viewportWidth);
};

/**
 * The view after turning one row of pages forward or back from `pageIndex`
 * (turnFromPageIndex, the row at the top of the view): the adjacent row's top
 * edge sits at the top of the viewport (with the usual page gap as margin),
 * scale and horizontal position untouched. Rows are the
 * pages sharing a `top`, so in a two-column layout a turn moves a whole
 * spread. The top edge is the one below any strip covering it (`obscured`).
 *
 * Near the ends the scroll bounds can swallow a row: zoomed out, the rows
 * just above the bottom all clamp to the same view. A turn then goes on to
 * the next row that does move the view the way it was asked, so every press
 * of Previous or Next moves the score. Past the last row, Next goes on to the
 * end of the score; on the first, Previous goes back to its top — under a
 * tall notice stack or after a zoom, either can still be out of sight.
 * Returns null when nothing would move — the view already at that end — so
 * the pager disables exactly the presses that would do nothing.
 */
export const pageTurnView = (
    view: ViewState,
    layout: DocumentLayout,
    pageIndex: number,
    direction: -1 | 1,
    viewportWidth: number,
    viewportHeight: number,
    obscured: ObscuredEdges = NO_OBSCURED,
): { view: ViewState; pageIndex: number } | null => {
    const { layouts } = layout;
    const current = layouts[pageIndex];
    if (!current) {
        return null;
    }
    /** First page of a row, and the scrollY that starts the view on it. */
    const rowTarget = (i: number) => ({
        pageIndex: i,
        scrollY: rowTopScrollY(layouts[i]?.top ?? PAGE_GAP, view.scale, viewportWidth, obscured),
    });
    const firstOfRow = (i: number) => pageRow(layouts, i).first;
    // Rows past the current one, nearest first.
    const targets: { pageIndex: number; scrollY: number }[] = [];
    if (direction === 1) {
        let rowTop = current.top;
        layouts.forEach((l, i) => {
            if (l.top > rowTop) {
                targets.push(rowTarget(i));
                rowTop = l.top;
            }
        });
        targets.push({ pageIndex: firstOfRow(layouts.length - 1), scrollY: Number.POSITIVE_INFINITY });
    } else {
        for (let i = pageIndex - 1; i >= 0; i--) {
            const l = layouts[i];
            if (!l || l.top >= current.top) {
                continue;
            }
            const first = firstOfRow(i);
            targets.push(rowTarget(first));
            i = first;
        }
        if (targets.length === 0) {
            targets.push(rowTarget(firstOfRow(pageIndex)));
        }
    }
    for (const target of targets) {
        const next = clampScroll(
            { scale: view.scale, scrollX: view.scrollX, scrollY: target.scrollY },
            layout,
            viewportWidth,
            viewportHeight,
            obscured,
        );
        if ((next.scrollY - view.scrollY) * direction > BOUND_EPSILON_PX) {
            return { pageIndex: target.pageIndex, view: next };
        }
    }
    return null;
};

/**
 * Pages intersecting the viewport, extended by `overscan` pages on each side.
 * Returns an inclusive [start, end] index range ([0, -1] when there are no pages).
 */
export const visiblePageRange = (
    view: ViewState,
    viewportHeight: number,
    layouts: readonly PageLayout[],
    overscan = 1,
): { start: number; end: number } => {
    if (layouts.length === 0) {
        return { start: 0, end: -1 };
    }
    const y0 = view.scrollY / view.scale;
    const y1 = (view.scrollY + viewportHeight) / view.scale;

    let start = layouts.length - 1;
    let end = 0;
    for (let i = 0; i < layouts.length; i++) {
        const layout = layouts[i];
        if (!layout) {
            continue;
        }
        if (layout.top + layout.height >= y0) {
            start = Math.min(start, i);
        }
        if (layout.top <= y1) {
            end = Math.max(end, i);
        }
    }
    if (start > end) {
        // Viewport is past the last page (over-scrolled); clamp to nearest page.
        return { start: Math.max(0, layouts.length - 1 - overscan), end: layouts.length - 1 };
    }
    return {
        start: Math.max(0, start - overscan),
        end: Math.min(layouts.length - 1, end + overscan),
    };
};

/**
 * Page whose vertical span contains (or is nearest to) the centre of the part
 * of the viewport no bar or notice covers. What the pager shows, what page
 * turns step from, and what "share this page" shares.
 */
export const focusedPageIndex = (
    view: ViewState,
    viewportHeight: number,
    layouts: readonly PageLayout[],
    obscured: ObscuredEdges = NO_OBSCURED,
    viewportWidth = 0,
): number => {
    if (layouts.length === 0) {
        return 0;
    }
    const bottom = Math.max(0, obscured.bottom);
    // Scrolled to the very top (which sits above 0 by a strip at the top, as
    // clampScroll allows), page 1 is the page being read — even when the
    // viewport is tall enough that a later row sits nearer its centre (a whole
    // short score fits). Otherwise the pager read "p. 3 / 4" and Next was off.
    const minY = minScrollY(view.scale, viewportWidth, obscured);
    if (view.scrollY <= minY + BOUND_EPSILON_PX) {
        return 0;
    }
    // Scrolled to the very bottom, the last row is: nothing further can come
    // into view, so it is where Next stops and Previous starts.
    const lastTop = layouts.reduce((max, l) => Math.max(max, l.top), Number.NEGATIVE_INFINITY);
    const contentBottom = layouts.reduce((max, l) => Math.max(max, l.top + l.height), 0) + PAGE_GAP;
    const maxY = Math.max(minY, contentBottom * view.scale - (viewportHeight - bottom));
    if (maxY > minY + BOUND_EPSILON_PX && view.scrollY >= maxY - BOUND_EPSILON_PX) {
        return Math.max(
            0,
            layouts.findIndex((l) => l.top === lastTop),
        );
    }
    return pageAtUncoveredCenter(view, viewportHeight, layouts, obscured);
};

/**
 * Page whose span contains the centre of the part of the viewport no strip
 * covers, else (the centre in a gap or past every page) the one whose middle
 * is nearest it — by geometry alone, without focusedPageIndex's overrides at
 * the scroll bounds. What keeps the reading position when pages change size.
 */
const pageAtUncoveredCenter = (
    view: ViewState,
    viewportHeight: number,
    layouts: readonly PageLayout[],
    obscured: ObscuredEdges,
): number => {
    const centerY = (view.scrollY + uncoveredCenterPx(viewportHeight, obscured)) / view.scale;
    // A tall page's middle can sit further from the centre than a short
    // neighbour's even with the centre inside it.
    const containing = layouts.findIndex((l) => centerY >= l.top && centerY <= l.top + l.height);
    if (containing >= 0) {
        return containing;
    }
    let best = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < layouts.length; i++) {
        const layout = layouts[i];
        if (!layout) {
            continue;
        }
        const mid = layout.top + layout.height / 2;
        const dist = Math.abs(mid - centerY);
        if (dist < bestDist) {
            bestDist = dist;
            best = i;
        }
    }
    return best;
};

/**
 * Strips (px) of the viewport a floating bar covers: the markup toolbar sits
 * over the bottom edge on phones and over the top edge from `sm` up.
 */
export interface ObscuredEdges {
    top: number;
    bottom: number;
}

export const NO_OBSCURED: ObscuredEdges = { top: 0, bottom: 0 };

/**
 * Clamp scroll offsets so content cannot be dragged fully out of view. The
 * content may scroll past each obscured strip by its height, so the first
 * system and the end of the last page can be read beside the toolbar, never
 * only underneath it.
 */
export const clampScroll = (
    view: ViewState,
    layout: DocumentLayout,
    viewportWidth: number,
    viewportHeight: number,
    obscured: ObscuredEdges = NO_OBSCURED,
): ViewState => {
    const contentW = layout.contentWidth * view.scale;
    const contentH = layout.contentHeight * view.scale;
    const maxX = Math.max(0, contentW - viewportWidth);
    const minY = minScrollY(view.scale, viewportWidth, obscured);
    const maxY = Math.max(minY, contentH - (viewportHeight - Math.max(0, obscured.bottom)));
    return {
        scale: view.scale,
        // When content is narrower than the viewport, center it (negative scroll).
        scrollX:
            contentW <= viewportWidth ? -(viewportWidth - contentW) / 2 : Math.min(maxX, Math.max(0, view.scrollX)),
        scrollY: Math.min(maxY, Math.max(minY, view.scrollY)),
    };
};

/**
 * Zoom so the content point under the viewport anchor (px, py) stays put.
 * Returns the new view (unclamped — pass through clampScroll).
 */
export const zoomAt = (view: ViewState, newScale: number, px: number, py: number): ViewState => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, newScale));
    const ratio = scale / view.scale;
    return {
        scale,
        scrollX: (view.scrollX + px) * ratio - px,
        scrollY: (view.scrollY + py) * ratio - py,
    };
};

/** Scale that fits the widest page to the viewport width, inside the side margins. */
export const fitPageWidthScale = (layout: DocumentLayout, viewportWidth: number): number => {
    if (layout.contentWidth <= 0) {
        return 1;
    }
    const scale = (viewportWidth - scoreMargins(viewportWidth).side * 2) / layout.contentWidth;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
};

/**
 * The pages sharing `pageIndex`'s row (inclusive 0-based range): the page
 * alone in one column, its spread in two. Empty ({0, -1}) past the end.
 */
export const pageRow = (layouts: readonly PageLayout[], pageIndex: number): { first: number; last: number } => {
    const top = layouts[pageIndex]?.top;
    if (top === undefined) {
        return { first: 0, last: -1 };
    }
    let first = pageIndex;
    while (first > 0 && layouts[first - 1]?.top === top) {
        first--;
    }
    let last = pageIndex;
    while (last < layouts.length - 1 && layouts[last + 1]?.top === top) {
        last++;
    }
    return { first, last };
};

/**
 * Stand mode's view of `pageIndex`'s row: the whole row, as large as the
 * viewport allows with a PAGE_GAP margin, centred both ways. One column fits
 * the page itself; two fit the full width of a spread, so a cover or a last
 * page alone keeps its side, as in a book, and every turn keeps one zoom.
 * Unclamped: the row is centred even where clampScroll would pin page 1 to
 * the top, and shrunk below the manual zoom floor if that is what it takes
 * to show every page whole. Null when nothing fits (a viewport no wider or
 * taller than the margins).
 */
export const pageFitView = (
    layout: DocumentLayout,
    pageIndex: number,
    viewportWidth: number,
    viewportHeight: number,
    columns: PageColumns = 1,
): ViewState | null => {
    const { first, last } = pageRow(layout.layouts, pageIndex);
    const row = layout.layouts.slice(first, last + 1);
    const page = row[0];
    if (!page || row.some((p) => p.width <= 0 || p.height <= 0)) {
        return null;
    }
    const left = columns === 2 ? 0 : page.left;
    const width = columns === 2 ? layout.contentWidth : page.width;
    const height = row.reduce((max, p) => Math.max(max, p.height), 0);
    const fit = Math.min((viewportWidth - PAGE_GAP * 2) / width, (viewportHeight - PAGE_GAP * 2) / height);
    if (fit <= 0) {
        return null;
    }
    // No MIN_SCALE floor: that bounds manual zoom, and stand mode can neither
    // pan nor zoom, so a large spread clamped up to it would lose its edges.
    const scale = Math.min(MAX_SCALE, fit);
    return {
        scale,
        scrollX: left * scale - (viewportWidth - width * scale) / 2,
        scrollY: page.top * scale - (viewportHeight - height * scale) / 2,
    };
};

/**
 * `pageIndex`'s row at the top of the uncovered viewport, at `relativeScale`
 * times fit-width — where a layout switch puts the page being read, and where
 * leaving stand mode puts the page it was showing. Clamped.
 */
export const pageTopView = (
    layout: DocumentLayout,
    pageIndex: number,
    relativeScale: number,
    viewportWidth: number,
    viewportHeight: number,
    obscured: ObscuredEdges = NO_OBSCURED,
): ViewState => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, fitPageWidthScale(layout, viewportWidth) * relativeScale));
    const top = layout.layouts[pageIndex]?.top ?? PAGE_GAP;
    return clampScroll(
        { scale, scrollX: 0, scrollY: rowTopScrollY(top, scale, viewportWidth, obscured) },
        layout,
        viewportWidth,
        viewportHeight,
        obscured,
    );
};

/**
 * The view after the page sizes change under it (a streamed first open lays
 * every page out at page 1's size, then corrects the ones that differ). The
 * same point of the page at the viewport centre stays at the centre, so a
 * reader on page 40 is not moved by the pages above it, and the zoom stays
 * the same multiple of fit-width (as a rotation keeps it), so a fitted score
 * whose widest page turned out wider is fitted again. The centre is that of
 * the part of the viewport no strip covers (`obscured`), and the page it is
 * measured on is the one there — not the pager's last row at the bottom
 * bound, which can sit far below it when zoomed out. A view pinned at the top
 * bound stays pinned, so page 1 is not pushed out of view by a page below it
 * growing. Unclamped.
 */
export const reanchorView = (
    view: ViewState,
    before: DocumentLayout,
    after: DocumentLayout,
    viewportWidth: number,
    viewportHeight: number,
    obscured: ObscuredEdges = NO_OBSCURED,
): ViewState => {
    if (before.layouts.length === 0) {
        return view;
    }
    const anchor = pageAtUncoveredCenter(view, viewportHeight, before.layouts, obscured);
    const from = before.layouts[anchor];
    const to = after.layouts[anchor];
    if (!from || !to || from.height <= 0 || before.contentWidth <= 0) {
        return view;
    }
    const anchorY = uncoveredCenterPx(viewportHeight, obscured);
    const ratio = fitPageWidthScale(after, viewportWidth) / fitPageWidthScale(before, viewportWidth);
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * ratio));
    const cx = (view.scrollX + viewportWidth / 2) / view.scale;
    const cy = (view.scrollY + anchorY) / view.scale;
    const x = cx * (after.contentWidth / before.contentWidth);
    const y = to.top + ((cy - from.top) / from.height) * to.height;
    // The top bound (clampScroll's minY) does not depend on the page sizes.
    const pinnedTop = view.scrollY <= minScrollY(view.scale, viewportWidth, obscured) + BOUND_EPSILON_PX;
    return {
        scale,
        scrollX: x * scale - viewportWidth / 2,
        scrollY: pinnedTop ? minScrollY(scale, viewportWidth, obscured) : y * scale - anchorY,
    };
};

/** A point on a specific page in normalized (0–1) page coordinates. */
export interface PagePoint {
    pageIndex: number;
    nx: number;
    ny: number;
}

/**
 * Map viewport-local CSS coords to the page under them (normalized).
 * Returns null in the gaps/margins outside any page.
 */
export const viewportToPagePoint = (
    view: ViewState,
    layouts: readonly PageLayout[],
    x: number,
    y: number,
): PagePoint | null => {
    const cx = (view.scrollX + x) / view.scale;
    const cy = (view.scrollY + y) / view.scale;
    for (let i = 0; i < layouts.length; i++) {
        const l = layouts[i];
        if (!l) {
            continue;
        }
        if (cx >= l.left && cx <= l.left + l.width && cy >= l.top && cy <= l.top + l.height) {
            return { pageIndex: i, nx: (cx - l.left) / l.width, ny: (cy - l.top) / l.height };
        }
    }
    return null;
};

/** Map a normalized point on a page to viewport-local CSS coords (inverse of viewportToPagePoint). */
export const pagePointToViewport = (
    view: ViewState,
    layout: PageLayout,
    nx: number,
    ny: number,
): { x: number; y: number } => ({
    x: (layout.left + nx * layout.width) * view.scale - view.scrollX,
    y: (layout.top + ny * layout.height) * view.scale - view.scrollY,
});

/**
 * A view scrolled so the given page point sits at (anchorFracX, anchorFracY)
 * of the viewport — e.g. 0.15 pins it near the top, for playback auto-follow.
 * Scale is preserved. Unclamped: pass the result through clampScroll.
 */
export const scrollForPagePoint = (
    view: ViewState,
    layout: PageLayout,
    nx: number,
    ny: number,
    viewportWidth: number,
    viewportHeight: number,
    anchorFracX = 0.5,
    anchorFracY = 0.15,
): ViewState => ({
    scale: view.scale,
    scrollX: (layout.left + nx * layout.width) * view.scale - viewportWidth * anchorFracX,
    scrollY: (layout.top + ny * layout.height) * view.scale - viewportHeight * anchorFracY,
});

/**
 * Map viewport-local CSS coords onto a KNOWN page, clamped to its bounds —
 * used while a stroke is in flight so it stays on its anchor page.
 */
export const viewportToPageClamped = (view: ViewState, layout: PageLayout, x: number, y: number): PagePoint | null => {
    const cx = (view.scrollX + x) / view.scale;
    const cy = (view.scrollY + y) / view.scale;
    return {
        pageIndex: -1, // caller knows the page
        nx: Math.min(1, Math.max(0, (cx - layout.left) / layout.width)),
        ny: Math.min(1, Math.max(0, (cy - layout.top) / layout.height)),
    };
};

/** Backing-bitmap dimensions for a page canvas: css size × dpr, capped for iOS. */
export const bitmapDims = (
    layout: Pick<PageLayout, 'width' | 'height'>,
    scale: number,
    dpr: number,
): { width: number; height: number; pxPerBase: number } => {
    const cssW = layout.width * scale;
    const cssH = layout.height * scale;
    const cap = MAX_BITMAP_SIDE / Math.max(cssW * dpr, cssH * dpr);
    const factor = dpr * Math.min(1, cap);
    return { width: Math.floor(cssW * factor), height: Math.floor(cssH * factor), pxPerBase: scale * factor };
};

/**
 * Ceiling on the backing store of every mounted page canvas put together.
 * iOS Safari kills the tab ("A problem repeatedly occurred") somewhere in the
 * low hundreds of MB of canvas memory; MAX_BITMAP_SIDE only bounds one canvas,
 * and a two-page spread on a phone after a rotation was measured at 600 MB.
 */
export const MAX_TOTAL_BITMAP_BYTES = 160 * 1024 * 1024;

/** Ink is fat anti-aliased strokes — it never needs engraving resolution. */
export const INK_MAX_DPR = 2;

/** Rows kept mounted beyond the visible ones, above and below. */
export const OVERSCAN_ROWS = 1;

/** Bytes for one page's three canvases (PDF raster + committed ink + live ink). */
const pageBitmapBytes = (page: PageLayout, scale: number, dpr: number): number => {
    const pdf = bitmapDims(page, scale, dpr);
    const ink = bitmapDims(page, scale, Math.min(dpr, INK_MAX_DPR));
    return (pdf.width * pdf.height + 2 * ink.width * ink.height) * 4;
};

/**
 * Multiplier (≤ 1) to apply to the device pixel ratio so that every page that
 * can be mounted at this zoom fits inside MAX_TOTAL_BITMAP_BYTES. Estimated
 * from geometry alone — how many rows and columns of the largest page cover
 * the viewport plus overscan — so it is stable while scrolling and only moves
 * with zoom, orientation or layout. Quantized to sixteenths so a few pixels
 * of viewport change cannot trigger a re-raster. Pages past the budget render
 * softer (CSS-upscaled) instead of taking the tab down — at the zooms where
 * this bites, a soft page still beats a relaunched app.
 */
export const bitmapBudgetFactor = (
    layout: DocumentLayout,
    columns: PageColumns,
    scale: number,
    dpr: number,
    viewportWidth: number,
    viewportHeight: number,
    budgetBytes = MAX_TOTAL_BITMAP_BYTES,
): number => {
    const pageCount = layout.layouts.length;
    if (pageCount === 0 || scale <= 0 || dpr <= 0) {
        return 1;
    }
    const maxPage: PageLayout = {
        top: 0,
        left: 0,
        width: layout.layouts.reduce((max, l) => Math.max(max, l.width), 0),
        height: layout.layouts.reduce((max, l) => Math.max(max, l.height), 0),
    };
    const rowStride = (maxPage.height + PAGE_GAP) * scale;
    const colStride = (maxPage.width + PAGE_GAP) * scale;
    // A viewport straddles one more row/column than it covers outright.
    const rows = Math.ceil(viewportHeight / rowStride) + 1 + 2 * OVERSCAN_ROWS;
    const cols = Math.min(columns, Math.ceil(viewportWidth / colStride) + 1);
    const pages = Math.min(pageCount, rows * cols);
    // Largest sixteenth that fits. Searched rather than solved: the ink
    // canvases stop shrinking once under INK_MAX_DPR and the per-side cap
    // bends the curve, so bytes are not a clean function of the factor.
    for (let sixteenths = 16; sixteenths > 1; sixteenths--) {
        const factor = sixteenths / 16;
        if (pages * pageBitmapBytes(maxPage, scale, dpr * factor) <= budgetBytes) {
            return factor;
        }
    }
    return 1 / 16;
};

/**
 * Pages to mount: the rows intersecting the viewport, extended by
 * `overscanRows` whole rows each side (a two-column row is never half
 * mounted), minus pages that are entirely off-screen sideways once the
 * content is wider than the viewport. The horizontal test keeps half a
 * viewport of margin so a pan does not reveal a blank page. Over-scrolled
 * past the end, the last rows stay mounted.
 */
export const mountedPageIndices = (
    view: ViewState,
    layout: DocumentLayout,
    viewportWidth: number,
    viewportHeight: number,
    overscanRows = OVERSCAN_ROWS,
): number[] => {
    const { layouts } = layout;
    if (layouts.length === 0) {
        return [];
    }
    // Row boundaries: the first page index of each row, and each page's row.
    const rowStarts: number[] = [];
    const rowOf: number[] = [];
    let lastTop = Number.NaN;
    layouts.forEach((l, i) => {
        if (l.top !== lastTop) {
            rowStarts.push(i);
            lastTop = l.top;
        }
        rowOf.push(rowStarts.length - 1);
    });
    const rowCount = rowStarts.length;

    const y0 = view.scrollY / view.scale;
    const y1 = (view.scrollY + viewportHeight) / view.scale;
    let firstRow = rowCount;
    let lastRow = -1;
    layouts.forEach((l, i) => {
        if (l.top + l.height >= y0 && l.top <= y1) {
            const row = rowOf[i] ?? 0;
            firstRow = Math.min(firstRow, row);
            lastRow = Math.max(lastRow, row);
        }
    });
    if (firstRow > lastRow) {
        // Past the last page (over-scrolled): keep the tail mounted.
        lastRow = rowCount - 1;
        firstRow = rowCount - 1;
    }
    firstRow = Math.max(0, firstRow - overscanRows);
    lastRow = Math.min(rowCount - 1, lastRow + overscanRows);

    const cullSideways = layout.contentWidth * view.scale > viewportWidth;
    const margin = viewportWidth / 2 / view.scale;
    const x0 = view.scrollX / view.scale - margin;
    const x1 = (view.scrollX + viewportWidth) / view.scale + margin;

    const out: number[] = [];
    const end = lastRow + 1 < rowCount ? (rowStarts[lastRow + 1] ?? layouts.length) : layouts.length;
    for (let i = rowStarts[firstRow] ?? 0; i < end; i++) {
        const l = layouts[i];
        if (!l) {
            continue;
        }
        if (cullSideways && (l.left + l.width < x0 || l.left > x1)) {
            continue;
        }
        out.push(i);
    }
    return out;
};

/**
 * Min-distance decimation of a flat [x,y,p,…] stroke (normalized units).
 * Always keeps the first and last points.
 */
export const decimateStroke = (pts: readonly number[], minDist: number): number[] => {
    if (pts.length <= 6) {
        return [...pts];
    }
    const out: number[] = [pts[0] ?? 0, pts[1] ?? 0, pts[2] ?? 0];
    let lastX = out[0] ?? 0;
    let lastY = out[1] ?? 0;
    for (let i = 3; i < pts.length - 3; i += 3) {
        const x = pts[i] ?? 0;
        const y = pts[i + 1] ?? 0;
        if (Math.hypot(x - lastX, y - lastY) >= minDist) {
            out.push(x, y, pts[i + 2] ?? 0.5);
            lastX = x;
            lastY = y;
        }
    }
    out.push(pts[pts.length - 3] ?? 0, pts[pts.length - 2] ?? 0, pts[pts.length - 1] ?? 0.5);
    return out;
};

export type Bbox = [minX: number, minY: number, maxX: number, maxY: number];

/** Bounding box of a flat [x,y,p,…] stroke in normalized units. */
export const strokeBbox = (pts: readonly number[]): Bbox => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pts.length - 2; i += 3) {
        const x = pts[i] ?? 0;
        const y = pts[i + 1] ?? 0;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
    }
    if (minX === Infinity) {
        return [0, 0, 0, 0];
    }
    return [minX, minY, maxX, maxY];
};

/** Squared distance from point (px,py) to segment (x1,y1)-(x2,y2). */
export const pointSegmentDistanceSq = (
    px: number,
    py: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
): number => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
        t = Math.min(1, Math.max(0, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    }
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return (px - cx) * (px - cx) + (py - cy) * (py - cy);
};
