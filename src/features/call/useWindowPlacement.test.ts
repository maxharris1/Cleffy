// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clampPlacement,
    dockInset,
    dockedOrigin,
    dragTo,
    drop,
    placeByKey,
    readWindowPlacement,
    resizeTo,
    writeWindowPlacement,
    type Placement,
} from '@/features/call/useWindowPlacement';

const viewer = { width: 1200, height: 800 };
const docked: Placement = { mode: 'docked', width: 320 };
const from = dockedOrigin(320, viewer);

afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
});

describe('drag and snap', () => {
    it('keeps the dock and its inset while the drag stays within the snap distance', () => {
        const held = dragTo(docked, from, { x: -32, y: 40 }, viewer);
        expect(held).toEqual(docked);
        expect(dockInset(held)).toBe(336);
    });

    it('undocks and clears the right inset once the drag passes the snap distance', () => {
        const floated = dragTo(docked, from, { x: -100, y: 40 }, viewer);
        expect(floated).toEqual({ mode: 'floating', width: 320, x: from.x - 100, y: from.y + 40 });
        expect(dockInset(floated)).toBe(0);
    });

    it('docks a drop within 48 px of the right margin and restores the inset', () => {
        const near: Placement = { mode: 'floating', width: 320, x: 1200 - 320 - 48, y: 300 };
        const snapped = drop(near, viewer);
        expect(snapped).toEqual({ mode: 'docked', width: 320 });
        expect(dockInset(snapped)).toBe(336);

        const away: Placement = { ...near, x: near.x - 1 };
        expect(drop(away, viewer)).toEqual(away);
        expect(dockInset(drop(away, viewer))).toBe(0);
    });
});

describe('resize', () => {
    it('clamps the width to 200..640 px', () => {
        expect(resizeTo(docked, 120).width).toBe(200);
        expect(resizeTo(docked, 900).width).toBe(640);
        expect(resizeTo(docked, 480).width).toBe(480);
    });

    it('moves the docked inset with the width', () => {
        expect(dockInset(resizeTo(docked, 480))).toBe(496);
        expect(dockInset(resizeTo(docked, 50))).toBe(216);
        expect(dockInset(resizeTo(docked, 2000))).toBe(656);
    });
});

describe('bounds and keyboard', () => {
    it('clamps a floating window fully inside the viewer after the viewer shrinks', () => {
        const floating: Placement = { mode: 'floating', width: 480, x: 900, y: 600 };
        const rotated = { width: 600, height: 400 };
        const clamped = clampPlacement(floating, rotated);
        expect(clamped).toEqual({ mode: 'floating', width: 480, x: 120, y: 400 - (32 + 270) });

        const tiny = clampPlacement(floating, { width: 360, height: 300 });
        expect(tiny.mode === 'floating' && tiny.x + tiny.width).toBeLessThanOrEqual(360);
        expect(tiny.width).toBe(360);
    });

    it('moves a floating window by 16 px per arrow and keeps it in bounds', () => {
        const floating: Placement = { mode: 'floating', width: 320, x: 100, y: 100 };
        expect(placeByKey(floating, 'ArrowLeft', false, viewer)).toEqual({ ...floating, x: 84 });
        expect(placeByKey(floating, 'ArrowDown', false, viewer)).toEqual({ ...floating, y: 116 });
        expect(placeByKey({ ...floating, x: 0 }, 'ArrowLeft', false, viewer)).toEqual({ ...floating, x: 0 });
    });

    it('floats a docked window on an arrow, resizes on Shift+arrows and docks on D', () => {
        expect(placeByKey(docked, 'ArrowLeft', false, viewer)).toEqual({
            mode: 'floating',
            width: 320,
            x: from.x - 16,
            y: from.y,
        });
        expect(placeByKey(docked, 'ArrowRight', true, viewer)).toEqual({ mode: 'docked', width: 336 });
        expect(placeByKey(docked, 'ArrowUp', true, viewer)).toEqual({ mode: 'docked', width: 304 });
        expect(placeByKey({ mode: 'floating', width: 400, x: 10, y: 10 }, 'd', false, viewer)).toEqual({
            mode: 'docked',
            width: 400,
        });
        expect(placeByKey(docked, 'x', false, viewer)).toBeNull();
    });
});

describe('remembered placement', () => {
    it('starts docked at 320 px with nothing or garbage stored', () => {
        expect(readWindowPlacement()).toEqual({ mode: 'docked', width: 320 });
        window.localStorage.setItem('cleffy:call-window', '{"mode":"floating","width":"wide"}');
        expect(readWindowPlacement()).toEqual({ mode: 'docked', width: 320 });
    });

    it('round-trips floating and docked placements', () => {
        writeWindowPlacement({ mode: 'floating', width: 420, x: 40, y: 60 });
        expect(readWindowPlacement()).toEqual({ mode: 'floating', width: 420, x: 40, y: 60 });
        writeWindowPlacement({ mode: 'docked', width: 260 });
        expect(readWindowPlacement()).toEqual({ mode: 'docked', width: 260 });
    });

    it('falls back to the dock when storage throws', () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('denied');
        });
        expect(readWindowPlacement()).toEqual({ mode: 'docked', width: 320 });
    });
});
