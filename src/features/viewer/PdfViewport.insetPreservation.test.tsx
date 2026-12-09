import { act, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBottomDock } from '@/features/viewer/bottomDock';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';
import type { AnnotationStore } from '@/sync/annotationStore';
import {
    createViewerInsetHarness,
    SAFE_BOTTOM_PX,
    TOOLBAR_HEIGHT_PX,
    TOOLBAR_LIFT_PX,
    type InsetOrder,
    type ViewerInsetHarness,
} from '@/test/viewerInsetHarness';

vi.mock('@/features/viewer/pdf/pdfContext', async () => {
    const { INSET_PAGE_SIZES } = await import('@/test/viewerInsetHarness');
    return { usePdf: () => ({ doc: {}, pageSizes: INSET_PAGE_SIZES, status: 'ready', error: null }) };
});
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => null }));

let harness: ViewerInsetHarness;
let mountCount = 0;

beforeEach(() => {
    harness = createViewerInsetHarness();
});

afterEach(() => {
    useViewerStore.getState().setStandMode(false);
    harness.cleanup();
});

const scrollY = () => useViewerStore.getState().view.scrollY;
const clearance = () => document.documentElement.style.getPropertyValue('--toolbar-bottom-clearance');
const nextButton = () => screen.getByRole('button', { name: 'Next page' });
const orders: InsetOrder[] = ['viewport-first', 'toolbar-first'];
const EDITABLE_END_AT_0 = 933.1633987;
const INITIAL_CLEARANCE = `${TOOLBAR_HEIGHT_PX + TOOLBAR_LIFT_PX}px`;
const GROWN_CLEARANCE = `${SAFE_BOTTOM_PX + TOOLBAR_HEIGHT_PX + TOOLBAR_LIFT_PX}px`;
const SHRUNK_CLEARANCE = `${SAFE_BOTTOM_PX + 42 + TOOLBAR_LIFT_PX}px`;

const Dock = ({ height }: { height: number }) => {
    const dockRef = useBottomDock();
    return (
        <div
            data-dock
            ref={(el) => {
                if (el) {
                    harness.geometry.docks.set(el, height);
                }
                return dockRef(el);
            }}
        />
    );
};

const mountAtEnd = async (safeBottom: number, props: Omit<ComponentProps<typeof PdfViewport>, 'docId'> = {}) => {
    const docId = `doc-inset-preserve-${++mountCount}`;
    harness.geometry.safeBottom = safeBottom;
    const mounted = render(
        <>
            <PdfViewport docId={docId} {...props} />
        </>,
    );
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    harness.turnToLastPage();
    harness.flushFrames(30);
    return { ...mounted, docId, before: scrollY() };
};

const coldMountReadOnlyEndScrollY = async (safeBottom: number) => {
    const previous = harness.geometry.safeBottom;
    const mounted = await mountAtEnd(safeBottom, { readOnly: true });
    mounted.unmount();
    harness.observers.length = 0;
    useViewerStore.getState().resetView({ scale: 1, scrollX: 0, scrollY: 0 });
    harness.geometry.safeBottom = previous;
    return mounted.before;
};

const deliverBatched = (order: InsetOrder) =>
    act(() => {
        const [first, second] =
            order === 'viewport-first'
                ? [harness.deliverViewport, harness.deliverToolbar]
                : [harness.deliverToolbar, harness.deliverViewport];
        first();
        second();
    });

const subPixelCases = (
    [
        ['height', 'toolbarHeight', 54.375],
        ['lift', 'toolbarLift', 12.375],
    ] as const
).flatMap(([label, key, value]) => orders.map((order) => ({ label, key, value, order })));

const mixedResizeCases: [number, number, Partial<{ width: number; height: number }>, number, boolean][] = [
    [0, SAFE_BOTTOM_PX, { height: 500 }, 1015.1633987, false],
    [SAFE_BOTTOM_PX, 0, { height: 500 }, 1049.1633987, false],
    [0, SAFE_BOTTOM_PX, { width: 420 }, 1035.7442148, false],
    [SAFE_BOTTOM_PX, 0, { width: 420 }, 1052.7712418, true],
];

const combinedDeliveries: [string, () => void, number][] = [
    [
        'window resize, then both observers',
        () => {
            act(() => window.dispatchEvent(new Event('resize')));
            deliverBatched('viewport-first');
        },
        -(700 - 664) / 2,
    ],
    [
        'toolbar observer committed first',
        () => {
            harness.deliverToolbar();
            harness.flushFrame();
            harness.deliverViewport();
        },
        -(700 - 664) / 2,
    ],
    ['both observers in one commit', () => deliverBatched('toolbar-first'), -(700 - 664) / 2],
    [
        'viewport observer committed first',
        () => {
            harness.deliverViewport();
            harness.flushFrame();
            harness.deliverToolbar();
        },
        -(700 - 664),
    ],
];

describe('PdfViewport inset preservation', () => {
    it('preserves scroll position on read-only inset growth', async () => {
        const { before } = await mountAtEnd(0, { readOnly: true });
        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        harness.deliverViewport();
        harness.flushFrames(30);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();
    });

    it('preserves scroll position when a bottom dock arrives in read-only mode', async () => {
        const { rerender, docId, before } = await mountAtEnd(0, { readOnly: true });
        rerender(
            <>
                <PdfViewport docId={docId} readOnly />
                <Dock height={100} />
            </>,
        );
        harness.flushFrames(30);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();
    });

    it('preserves scroll position when lesson history replaces the toolbar', async () => {
        let store: AnnotationStore | null = null;
        const { before } = await mountAtEnd(0, {
            readOnly: false,
            onStoreReady: (ready) => {
                store = ready;
            },
        });
        expect(document.querySelector('[data-toolbar]')).not.toBeNull();
        expect(store).not.toBeNull();

        act(() => store!.setHistoryOverlay([]));
        harness.flushFrames(30);

        expect(document.querySelector('[data-toolbar]')).toBeNull();
        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('settles to cold-mount read-only end when inset shrinks just after leaving stand mode', async () => {
        const coldAt0 = await coldMountReadOnlyEndScrollY(0);
        await mountAtEnd(SAFE_BOTTOM_PX, { readOnly: true });

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            act(() => useViewerStore.getState().setStandMode(true));
            act(() => useViewerStore.getState().setStandMode(false));
            harness.geometry.safeBottom = 0;
            harness.deliverViewport();
            harness.flushFrames(30);
            act(() => vi.advanceTimersByTime(1100));
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(coldAt0, 3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('preserves scroll position on toolbar-only growth', async () => {
        const { before } = await mountAtEnd(0);
        harness.geometry.toolbarHeight = 67;
        harness.geometry.toolbarLift = 15;
        harness.deliverToolbar();
        harness.flushFrames(30);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();
    });

    it.each(orders)('preserves scroll position on inset change after toolbar-only growth (%s)', async (order) => {
        const { before } = await mountAtEnd(0);
        harness.geometry.toolbarHeight = 67;
        harness.geometry.toolbarLift = 15;
        harness.deliverToolbar();
        harness.flushFrames(30);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();

        harness.changeInset(16, order, 'separate');
        harness.flushFrames(30);
        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it.each(orders)(
        'preserves scroll position on inset change after mixed toolbar and inset change (%s)',
        async (order) => {
            const { before } = await mountAtEnd(0);
            harness.geometry.toolbarHeight = 60;
            harness.changeInset(10, order, 'batched');
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();

            harness.changeInset(26, order, 'batched');
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(before, 3);
        },
    );

    it('preserves scroll position when toolbar shrinks after window resize between inset growth reports', async () => {
        const { before } = await mountAtEnd(0);
        expect(before).toBeCloseTo(EDITABLE_END_AT_0, 3);
        expect(clearance()).toBe(INITIAL_CLEARANCE);

        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        act(() => window.dispatchEvent(new Event('resize')));
        expect(clearance()).toBe(GROWN_CLEARANCE);
        harness.geometry.toolbarHeight = 42;
        deliverBatched('viewport-first');
        harness.flushFrames(30);

        expect(clearance()).toBe(SHRUNK_CLEARANCE);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();
    });

    it('preserves scroll position when toolbar shrinks after window resize in the same frame', async () => {
        const { before } = await mountAtEnd(0);
        expect(before).toBeCloseTo(EDITABLE_END_AT_0, 3);
        expect(clearance()).toBe(INITIAL_CLEARANCE);

        act(() => {
            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            window.dispatchEvent(new Event('resize'));
            expect(clearance()).toBe(GROWN_CLEARANCE);
            harness.deliverViewport();
            harness.geometry.toolbarHeight = 42;
            harness.deliverToolbar();
        });
        harness.flushFrames(30);

        expect(clearance()).toBe(SHRUNK_CLEARANCE);
        expect(scrollY()).toBeCloseTo(before, 3);
        expect(nextButton()).toBeEnabled();
    });

    it.each(orders)(
        'preserves scroll position when toolbar shrinks between inset growth reports (%s)',
        async (order) => {
            const { before } = await mountAtEnd(0);
            expect(before).toBeCloseTo(EDITABLE_END_AT_0, 3);
            expect(clearance()).toBe(INITIAL_CLEARANCE);

            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            if (order === 'viewport-first') {
                harness.deliverViewport();
                expect(clearance()).toBe(INITIAL_CLEARANCE);
                harness.flushFrame();
                harness.geometry.toolbarHeight = 42;
                harness.deliverToolbar();
            } else {
                harness.deliverToolbar();
                expect(clearance()).toBe(GROWN_CLEARANCE);
                harness.flushFrame();
                harness.geometry.toolbarHeight = 42;
                deliverBatched('viewport-first');
            }
            harness.flushFrames(30);

            expect(clearance()).toBe(SHRUNK_CLEARANCE);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each(orders)(
        'preserves scroll position when toolbar shrinks after inset growth reports in the same frame (%s)',
        async (order) => {
            const { before } = await mountAtEnd(0);
            expect(before).toBeCloseTo(EDITABLE_END_AT_0, 3);
            expect(clearance()).toBe(INITIAL_CLEARANCE);

            act(() => {
                harness.geometry.safeBottom = SAFE_BOTTOM_PX;
                if (order === 'viewport-first') {
                    harness.deliverViewport();
                    expect(clearance()).toBe(INITIAL_CLEARANCE);
                    harness.geometry.toolbarHeight = 42;
                    harness.deliverToolbar();
                } else {
                    harness.deliverToolbar();
                    expect(clearance()).toBe(GROWN_CLEARANCE);
                    harness.geometry.toolbarHeight = 42;
                    harness.deliverViewport();
                    harness.deliverToolbar();
                }
            });
            harness.flushFrames(30);

            expect(clearance()).toBe(SHRUNK_CLEARANCE);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each(subPixelCases)(
        'preserves scroll position on sub-pixel toolbar $label growth after inset growth reports ($order)',
        async ({ key, value, order }) => {
            const { before } = await mountAtEnd(0);
            expect(before).toBeCloseTo(EDITABLE_END_AT_0, 3);

            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            deliverBatched(order);
            harness.geometry[key] = value;
            harness.deliverToolbar();
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each(mixedResizeCases)(
        'preserves #271 position on mixed viewport resize (%i -> %i, %o)',
        async (from, to, size, expected, atEnd) => {
            await mountAtEnd(from);
            harness.geometry.safeBottom = to;
            harness.deliverViewport();
            harness.flushFrame();
            Object.assign(harness.geometry, size);
            act(() => window.dispatchEvent(new Event('resize')));
            deliverBatched('viewport-first');
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(expected, 3);
            if (atEnd) {
                expect(nextButton()).toBeDisabled();
            }
        },
    );

    it.each(combinedDeliveries)(
        'preserves reading center on combined height and inset shrink (%s)',
        async (_label, deliver) => {
            const { before } = await mountAtEnd(SAFE_BOTTOM_PX);
            harness.geometry.height = 500;
            harness.geometry.safeBottom = 0;
            deliver();
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(before + (664 - 500) / 2, 3);
        },
    );

    it.each(combinedDeliveries)(
        'preserves reading position on combined height and inset grow (%s)',
        async (_label, deliver, growShift) => {
            const { before } = await mountAtEnd(0);
            harness.geometry.height = 700;
            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            deliver();
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(before + growShift, 3);
        },
    );
});
