import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { expect, vi } from 'vitest';

import { useViewerStore } from '@/state/store';

export const INSET_PAGE_SIZES = [
    { width: 612, height: 792 },
    { width: 612, height: 792 },
    { width: 612, height: 792 },
];
export const PHONE_VIEWPORT = { width: 390, height: 664 };
export const SAFE_BOTTOM_PX = 34;
export const TOOLBAR_HEIGHT_PX = 54;
export const TOOLBAR_LIFT_PX = 12;

export type InsetOrder = 'viewport-first' | 'toolbar-first';
export type InsetDelivery = 'separate' | 'batched';

type Observed = { callback: ResizeObserverCallback; targets: Map<Element, ResizeObserverOptions | undefined> };

export type ViewerInsetHarness = ReturnType<typeof createViewerInsetHarness>;

export const VIEWPORT_PROBE = '.ink-surface > .h-\\[var\\(--safe-bottom\\)\\]';
export const TOOLBAR_PROBE = '[data-toolbar] > .h-\\[var\\(--safe-bottom\\)\\]';
let coldMounts = 0;

const resetView = () => useViewerStore.getState().resetView({ scale: 1, scrollX: 0, scrollY: 0 });

export function createViewerInsetHarness() {
    const geometry = {
        width: PHONE_VIEWPORT.width,
        height: PHONE_VIEWPORT.height,
        safeBottom: SAFE_BOTTOM_PX,
        toolbarHeight: TOOLBAR_HEIGHT_PX,
        toolbarLift: TOOLBAR_LIFT_PX,
        toolbarAtBottom: true,
        docks: new Map<Element, number>(),
    };
    const observers: Observed[] = [];
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    let now = 10_000;

    vi.stubGlobal(
        'ResizeObserver',
        class {
            private readonly entry: Observed;
            constructor(callback: ResizeObserverCallback) {
                this.entry = { callback, targets: new Map() };
                observers.push(this.entry);
            }
            observe(target: Element, options?: ResizeObserverOptions) {
                this.entry.targets.set(target, options);
            }
            unobserve(target: Element) {
                this.entry.targets.delete(target);
            }
            disconnect() {
                this.entry.targets.clear();
            }
        },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(++nextFrame, callback);
        return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => geometry.height);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => geometry.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => geometry.height);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.className.includes('h-[var(--safe-bottom)]') ? Math.round(geometry.safeBottom) : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const { width, height, safeBottom, toolbarHeight, toolbarLift } = geometry;
        if (this.hasAttribute('data-toolbar')) {
            if (toolbarHeight === 0) {
                return DOMRect.fromRect({ x: 0, y: 0, width, height: 0 });
            }
            const top = geometry.toolbarAtBottom ? height - safeBottom - toolbarLift - toolbarHeight : toolbarLift;
            return DOMRect.fromRect({ x: 0, y: top, width, height: toolbarHeight });
        }
        if (this.className.includes('h-[var(--safe-bottom)]')) {
            return DOMRect.fromRect({ x: 0, y: height - safeBottom, width, height: safeBottom });
        }
        if (this.hasAttribute('data-dock')) {
            const dock = geometry.docks.get(this) ?? 0;
            return DOMRect.fromRect({ x: 0, y: height - dock, width, height: dock });
        }
        return DOMRect.fromRect({ x: 0, y: 0, width, height });
    });
    resetView();

    const flushFrame = () => {
        now += 16;
        const due = [...frames.keys()];
        act(() =>
            due.forEach((id) => {
                const callback = frames.get(id);
                if (callback) {
                    frames.delete(id);
                    callback(now);
                }
            }),
        );
    };
    const flushFrames = (count: number) => {
        for (let i = 0; i < count; i++) {
            flushFrame();
        }
    };

    const watching = (target: Element | null) => {
        expect(target, 'observed target is mounted').not.toBeNull();
        const found = observers.filter(({ targets }) => targets.has(target!));
        expect(found.length, 'an observer watches the target').toBeGreaterThan(0);
        return () => found.forEach(({ callback }) => callback([], {} as ResizeObserver));
    };
    const deliverViewport = () => act(watching(document.querySelector(VIEWPORT_PROBE)));
    const deliverToolbar = () => act(watching(document.querySelector('[data-toolbar]')));
    const deliverDock = (dock: Element) => act(watching(dock));

    const changeInset = (px: number, order: InsetOrder, delivery: InsetDelivery) => {
        geometry.safeBottom = px;
        const viewport = watching(document.querySelector(VIEWPORT_PROBE));
        const toolbar = watching(document.querySelector(TOOLBAR_PROBE));
        const [first, second] = order === 'viewport-first' ? [viewport, toolbar] : [toolbar, viewport];
        if (delivery === 'batched') {
            act(() => {
                first();
                second();
            });
        } else {
            act(first);
            flushFrame();
            act(second);
        }
    };

    const turnToLastPage = () => {
        const next = screen.getByRole('button', { name: 'Next page' });
        for (let turns = 0; turns < 10 && !next.hasAttribute('disabled'); turns++) {
            act(() => fireEvent.click(next));
        }
        expect(next).toBeDisabled();
    };

    const wheel = (deltaY: number) => act(() => fireEvent.wheel(document.querySelector('.ink-surface')!, { deltaY }));

    const reset = () => {
        observers.length = 0;
        frames.clear();
        resetView();
    };

    const coldMountEndScrollY = async (inset: number) => {
        // Lazy: consumers' pdfContext mock factories import this module, so a static import would deadlock.
        const { PdfViewport } = await import('@/features/viewer/PdfViewport');
        const previous = geometry.safeBottom;
        geometry.safeBottom = inset;
        const mounted = render(createElement(PdfViewport, { docId: `doc-inset-cold-${++coldMounts}` }));
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
        turnToLastPage();
        flushFrames(30);
        const { scrollY } = useViewerStore.getState().view;
        mounted.unmount();
        reset();
        geometry.safeBottom = previous;
        return scrollY;
    };

    return {
        geometry,
        observers,
        flushFrame,
        flushFrames,
        watching,
        deliverViewport,
        deliverToolbar,
        deliverDock,
        changeInset,
        turnToLastPage,
        wheel,
        coldMountEndScrollY,
        cleanup: () => {
            cleanup();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
            reset();
        },
    };
}
