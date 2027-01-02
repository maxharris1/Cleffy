import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    buildStrokePath,
    getSvgPathFromStroke,
    outlinePath,
    sameInk,
    StrokePathCache,
    strokeInputPoints,
} from '@/features/viewer/ink/strokeRenderer';
import { decimateStroke, strokeBbox, viewportToPagePoint } from '@/features/viewer/geometry';
import { FakePath2D } from '@/test/fakePath2D';
import type { Annotation, StrokePayload } from '@/types/models';

describe('getSvgPathFromStroke', () => {
    it('produces a closed smooth path', () => {
        const path = getSvgPathFromStroke([
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
        ]);
        expect(path.startsWith('M')).toBe(true);
        expect(path.endsWith('Z')).toBe(true);
        expect(path).toContain('Q');
    });

    it('returns empty for degenerate outlines', () => {
        expect(getSvgPathFromStroke([[0, 0]])).toBe('');
    });
});

describe('canvas paths', () => {
    beforeEach(() => vi.stubGlobal('Path2D', FakePath2D));
    afterEach(() => vi.unstubAllGlobals());

    const coordsOf = (path: Path2D, scaleX = 1, scaleY = 1) => (path as unknown as FakePath2D).coords(scaleX, scaleY);

    const markOf = (payload: StrokePayload): Annotation => ({
        id: 'a',
        docId: 'd',
        page: 0,
        kind: 'stroke',
        color: '#111827',
        payload,
        createdBy: null,
        createdAt: '2026-10-10T00:00:00Z',
        updatedAt: '2026-10-10T00:00:00Z',
        deletedAt: null,
        seq: 0,
    });

    /** A curved stroke that slows down, so its last points lie close together. */
    const curve = (w: number, count: number, reach: number, sp?: 1): StrokePayload => {
        const pts: number[] = [];
        for (let i = 0; i < count; i++) {
            const t = Math.sin((i / (count - 1)) * (Math.PI / 2));
            pts.push(0.3 + t * reach, 0.4 + Math.sin(t * 5) * reach * 0.4, 0.3 + 0.5 * t);
        }
        return sp ? { pts, w, sp } : { pts, w };
    };

    it('draws the curve the PDF export writes', () => {
        const outline = [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
        ];
        expect((outlinePath(outline) as unknown as FakePath2D).d).toBe(getSvgPathFromStroke(outline));
        expect((outlinePath([[0, 0]]) as unknown as FakePath2D).d).toBe('');
    });

    it('a cached path drawn at another zoom is the path a build there gives', () => {
        const payloads: StrokePayload[] = [
            curve(0.0025, 40, 0.08),
            curve(0.005, 60, 0.05),
            curve(0.005, 30, 0.02, 1),
            curve(0.005, 12, 0.004),
            curve(0.035, 50, 0.3),
            { pts: [0.2, 0.2, 0.5, 0.3, 0.25, 0.5], w: 0.005 },
            { pts: [0.2, 0.2, 0.5], w: 0.01 },
        ];
        let reused = 0;
        for (const payload of payloads) {
            const cache = new StrokePathCache();
            let last: Path2D | null = null;
            for (const width of [200, 300, 380, 420, 800, 1000, 1600, 2000, 3200, 1600, 800, 200]) {
                const height = width * 1.25;
                const cached = cache.get(markOf(payload), width, height)!;
                reused += cached.path === last ? 1 : 0;
                last = cached.path;
                const drawn = coordsOf(cached.path, width / cached.width, height / cached.height);
                const built = coordsOf(buildStrokePath(payload, width, height));
                expect(drawn).toHaveLength(built.length);
                expect(Math.max(...drawn.map((v, i) => Math.abs(v - built[i]!)))).toBeLessThan(0.001);
            }
        }
        expect(reused).toBeGreaterThan(10);
    });

    it('rebuilds for a new version of the mark and for a new page shape', () => {
        const cache = new StrokePathCache();
        const mark = markOf(curve(0.005, 40, 0.08));
        const { path } = cache.get(mark, 1000, 1300)!;
        // The same page, its height floored to whole px at another zoom.
        expect(cache.get(mark, 1100, 1429)!.path).toBe(path);
        expect(cache.get(mark, 1000, 1310)!.path).not.toBe(path);
        const { path: next } = cache.get(mark, 1000, 1300)!;
        expect(cache.get({ ...mark, updatedAt: '2026-10-11T00:00:00Z' }, 1000, 1300)!.path).not.toBe(next);
    });
});

describe('strokeInputPoints', () => {
    it('scales normalized triplets to page pixels', () => {
        const pts = strokeInputPoints({ pts: [0.5, 0.25, 0.8], w: 0.005 }, 1000, 2000);
        expect(pts).toEqual([[500, 500, 0.8]]);
    });
});

describe('decimateStroke', () => {
    it('drops points closer than the threshold but keeps endpoints', () => {
        const pts = [0, 0, 0.5, 0.001, 0, 0.5, 0.002, 0, 0.5, 0.5, 0, 0.9];
        const out = decimateStroke(pts, 0.01);
        expect(out.slice(0, 3)).toEqual([0, 0, 0.5]);
        expect(out.slice(-3)).toEqual([0.5, 0, 0.9]);
        expect(out.length).toBeLessThan(pts.length);
    });

    it('keeps short strokes untouched', () => {
        const pts = [0, 0, 0.5, 1, 1, 0.5];
        expect(decimateStroke(pts, 0.1)).toEqual(pts);
    });
});

describe('strokeBbox', () => {
    it('computes min/max over triplets', () => {
        expect(strokeBbox([0.1, 0.9, 0.5, 0.4, 0.2, 0.5])).toEqual([0.1, 0.2, 0.4, 0.9]);
    });
});

describe('viewportToPagePoint', () => {
    const layouts = [
        { top: 16, left: 0, width: 600, height: 800 },
        { top: 832, left: 100, width: 400, height: 700 },
    ];

    it('maps a viewport point into normalized page coords', () => {
        const view = { scale: 2, scrollX: 100, scrollY: 50 };
        // Content point (300, 416) = page 0 center-x, halfway down.
        const p = viewportToPagePoint(view, layouts, 300 * 2 - 100, 416 * 2 - 50);
        expect(p?.pageIndex).toBe(0);
        expect(p?.nx).toBeCloseTo(0.5);
        expect(p?.ny).toBeCloseTo(0.5);
    });

    it('returns null in the gap between pages', () => {
        const view = { scale: 1, scrollX: 0, scrollY: 0 };
        expect(viewportToPagePoint(view, layouts, 300, 820)).toBeNull();
    });

    it('respects page horizontal offsets', () => {
        const view = { scale: 1, scrollX: 0, scrollY: 0 };
        const p = viewportToPagePoint(view, layouts, 300, 1182);
        expect(p?.pageIndex).toBe(1);
        expect(p?.nx).toBeCloseTo(0.5);
    });
});

describe('sameInk', () => {
    const mark: Annotation = {
        id: 'a',
        docId: 'd',
        page: 0,
        kind: 'stroke',
        color: '#111827',
        payload: { pts: [0.1, 0.2, 0.5, 0.3, 0.4, 0.5], w: 0.003, sp: 1 },
        createdBy: null,
        createdAt: '2026-10-10T00:00:00Z',
        updatedAt: '2026-10-10T00:00:00Z',
        deletedAt: null,
        seq: 0,
    };

    it('ignores sync bookkeeping and object identity', () => {
        const echo = { ...mark, createdBy: 'u', seq: 7, payload: JSON.parse(JSON.stringify(mark.payload)) };
        expect(sameInk(mark, echo)).toBe(true);
    });

    it('sees any change that draws differently', () => {
        expect(sameInk(mark, { ...mark, color: '#dc2626' })).toBe(false);
        expect(sameInk(mark, { ...mark, kind: 'highlight' })).toBe(false);
        expect(sameInk(mark, { ...mark, id: 'b' })).toBe(false);
        expect(sameInk(mark, { ...mark, payload: { pts: [0.1, 0.2, 0.5, 0.3, 0.41, 0.5], w: 0.003, sp: 1 } })).toBe(
            false,
        );
        expect(sameInk(mark, { ...mark, payload: { pts: [0.1, 0.2, 0.5, 0.3, 0.4, 0.5], w: 0.003 } })).toBe(false);
        const note = { ...mark, kind: 'text' as const, payload: { x: 0.1, y: 0.1, text: 'p', size: 0.02 } };
        expect(sameInk(note, { ...note, payload: { ...note.payload, bold: 1 as const } })).toBe(false);
        expect(sameInk(note, { ...note, payload: { ...note.payload } })).toBe(true);
    });
});
