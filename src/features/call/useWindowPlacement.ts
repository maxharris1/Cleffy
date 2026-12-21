import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { RIGHT_DOCK_GAP } from '@/features/call/rightDock';

export const SNAP_DISTANCE = 48;
export const MIN_WIDTH = 200;
export const MAX_WIDTH = 640;
export const KEY_STEP = 16;
const DEFAULT_WIDTH = 320;
const HEADER_HEIGHT = 32;
const STORAGE_KEY = 'cleffy:call-window';

export type Placement = { mode: 'docked'; width: number } | { mode: 'floating'; width: number; x: number; y: number };

export interface Size {
    width: number;
    height: number;
}

export interface Point {
    x: number;
    y: number;
}

const DEFAULT_PLACEMENT: Placement = { mode: 'docked', width: DEFAULT_WIDTH };

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

export const clampWidth = (width: number) => clamp(Math.round(width), MIN_WIDTH, MAX_WIDTH);

export const windowHeight = (width: number) => HEADER_HEIGHT + Math.round((width * 9) / 16);

export const dockInset = (placement: Placement) => (placement.mode === 'docked' ? placement.width + RIGHT_DOCK_GAP : 0);

export const dockedOrigin = (width: number, viewer: Size): Point => ({
    x: viewer.width - RIGHT_DOCK_GAP - width,
    y: RIGHT_DOCK_GAP,
});

const rightGap = (x: number, width: number, viewer: Size) => viewer.width - x - width;

export const clampPlacement = (placement: Placement, viewer: Size, renderedHeight = 0): Placement => {
    const margin = placement.mode === 'docked' ? RIGHT_DOCK_GAP : 0;
    const fit = Math.min(viewer.width - 2 * margin, ((viewer.height - 2 * margin - HEADER_HEIGHT) * 16) / 9);
    const width = clamp(Math.min(placement.width, Math.floor(fit)), MIN_WIDTH, MAX_WIDTH);
    if (placement.mode === 'docked') {
        return { mode: 'docked', width };
    }
    return {
        mode: 'floating',
        width,
        x: clamp(placement.x, 0, viewer.width - width),
        y: clamp(placement.y, 0, viewer.height - Math.max(windowHeight(width), renderedHeight)),
    };
};

export const dragTo = (start: Placement, from: Point, delta: Point, viewer: Size): Placement => {
    const moved = clampPlacement(
        { mode: 'floating', width: start.width, x: from.x + delta.x, y: from.y + delta.y },
        viewer,
    );
    if (
        start.mode === 'docked' &&
        moved.mode === 'floating' &&
        rightGap(moved.x, moved.width, viewer) <= SNAP_DISTANCE
    ) {
        return start;
    }
    return moved;
};

export const drop = (placement: Placement, viewer: Size): Placement =>
    placement.mode === 'floating' && rightGap(placement.x, placement.width, viewer) <= SNAP_DISTANCE
        ? { mode: 'docked', width: placement.width }
        : placement;

export const resizeTo = (placement: Placement, width: number): Placement => ({
    ...placement,
    width: clampWidth(width),
});

const ARROWS: Record<string, Point> = {
    ArrowLeft: { x: -1, y: 0 },
    ArrowRight: { x: 1, y: 0 },
    ArrowUp: { x: 0, y: -1 },
    ArrowDown: { x: 0, y: 1 },
};

export const placeByKey = (placement: Placement, key: string, shift: boolean, viewer: Size): Placement | null => {
    if (key === 'd' || key === 'D') {
        return { mode: 'docked', width: placement.width };
    }
    const arrow = ARROWS[key];
    if (!arrow) {
        return null;
    }
    if (shift) {
        return resizeTo(placement, placement.width + (arrow.x + arrow.y) * KEY_STEP);
    }
    const from = placement.mode === 'docked' ? dockedOrigin(placement.width, viewer) : placement;
    return clampPlacement(
        {
            mode: 'floating',
            width: placement.width,
            x: from.x + arrow.x * KEY_STEP,
            y: from.y + arrow.y * KEY_STEP,
        },
        viewer,
    );
};

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export const readWindowPlacement = (): Placement => {
    try {
        const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
        if (typeof stored !== 'object' || stored === null || !('width' in stored) || !isNumber(stored.width)) {
            return DEFAULT_PLACEMENT;
        }
        const width = clampWidth(stored.width);
        if ('mode' in stored && stored.mode === 'floating' && 'x' in stored && 'y' in stored) {
            return isNumber(stored.x) && isNumber(stored.y)
                ? { mode: 'floating', width, x: stored.x, y: stored.y }
                : DEFAULT_PLACEMENT;
        }
        return { mode: 'docked', width };
    } catch {
        return DEFAULT_PLACEMENT;
    }
};

export const writeWindowPlacement = (placement: Placement): void => {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(placement));
    } catch {
        // Storage disabled or full: the window still moved for this call.
    }
};

type Gesture =
    | { kind: 'drag'; pointer: Point; start: Placement; from: Point }
    | { kind: 'resize'; pointer: Point; start: Placement };

const pointOf = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY });

const offsetIn = (element: HTMLElement, parent: HTMLElement): Point => {
    const own = element.getBoundingClientRect();
    const outer = parent.getBoundingClientRect();
    return { x: own.left - outer.left, y: own.top - outer.top };
};

export const useWindowPlacement = ({ fitContent = false }: { fitContent?: boolean } = {}) => {
    const [stored, setStored] = useState(readWindowPlacement);
    const [viewer, setViewer] = useState<Size | null>(null);
    const [renderedHeight, setRenderedHeight] = useState(0);
    const element = useRef<HTMLElement | null>(null);
    const gesture = useRef<Gesture | null>(null);
    const placement = viewer ? clampPlacement(stored, viewer, fitContent ? renderedHeight : 0) : stored;

    const measureRef = useCallback((node: HTMLElement | null) => {
        element.current = node;
        const parent = node?.parentElement;
        if (!parent) {
            return;
        }
        const measure = () => {
            const { width, height } = parent.getBoundingClientRect();
            setViewer(width > 0 && height > 0 ? { width, height } : null);
            setRenderedHeight(Math.ceil(node.getBoundingClientRect().height));
        };
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
        observer?.observe(parent);
        observer?.observe(node);
        window.addEventListener('resize', measure);
        measure();
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', measure);
        };
    }, []);

    const commit = (next: Placement) => {
        setStored(next);
        writeWindowPlacement(next);
    };

    const follow = (active: Gesture, event: PointerEvent<HTMLElement>) => {
        const delta = { x: event.clientX - active.pointer.x, y: event.clientY - active.pointer.y };
        if (active.kind === 'resize') {
            const grow = active.start.mode === 'docked' ? (delta.y * 16) / 9 : delta.x;
            return resizeTo(active.start, active.start.width + grow);
        }
        return viewer ? dragTo(active.start, active.from, delta, viewer) : active.start;
    };

    const onPointerDown = (kind: Gesture['kind'], event: PointerEvent<HTMLElement>) => {
        const node = element.current;
        if (event.button !== 0 || !node?.parentElement) {
            return;
        }
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const pointer = pointOf(event);
        gesture.current =
            kind === 'drag'
                ? { kind, pointer, start: placement, from: offsetIn(node, node.parentElement) }
                : { kind, pointer, start: placement };
    };

    const onPointerMove = (event: PointerEvent<HTMLElement>) => {
        if (gesture.current) {
            setStored(follow(gesture.current, event));
        }
    };

    const onPointerUp = (event: PointerEvent<HTMLElement>) => {
        const active = gesture.current;
        if (!active) {
            return;
        }
        gesture.current = null;
        const next = follow(active, event);
        commit(active.kind === 'drag' && viewer ? drop(next, viewer) : next);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (!viewer || event.altKey || event.ctrlKey || event.metaKey) {
            return;
        }
        const next = placeByKey(placement, event.key, event.shiftKey, viewer);
        if (next) {
            event.preventDefault();
            commit(next);
        }
    };

    return {
        placement,
        measureRef,
        handleProps: {
            onPointerDown: (event: PointerEvent<HTMLElement>) => onPointerDown('drag', event),
            onPointerMove,
            onPointerUp,
            onPointerCancel: onPointerUp,
            onKeyDown,
        },
        resizeProps: {
            onPointerDown: (event: PointerEvent<HTMLElement>) => onPointerDown('resize', event),
            onPointerMove,
            onPointerUp,
            onPointerCancel: onPointerUp,
        },
    };
};
