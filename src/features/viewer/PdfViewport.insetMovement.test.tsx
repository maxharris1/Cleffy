import { act, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PdfViewport } from '@/features/viewer/PdfViewport';
import { SignedOutInkNotice } from '@/features/viewer/SignedOutInkNotice';
import { useViewerStore } from '@/state/store';
import type * as InkRecovery from '@/sync/inkRecovery';
import { stubAnimate } from '@/test/animate';
import {
    createViewerInsetHarness,
    SAFE_BOTTOM_PX,
    type InsetDelivery,
    type InsetOrder,
    type ViewerInsetHarness,
} from '@/test/viewerInsetHarness';

vi.mock('@/features/viewer/pdf/pdfContext', async () => {
    const { INSET_PAGE_SIZES } = await import('@/test/viewerInsetHarness');
    return { usePdf: () => ({ doc: {}, pageSizes: INSET_PAGE_SIZES, status: 'ready', error: null }) };
});
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => null }));
vi.mock('@/sync/inkRecovery', async (importOriginal) => ({
    ...(await importOriginal<typeof InkRecovery>()),
    signedOutInk: () => [{ userId: 'user-1', reason: 'self', scores: [] }],
}));

let harness: ViewerInsetHarness;
beforeEach(() => {
    harness = createViewerInsetHarness();
});
afterEach(() => harness.cleanup());

const VIEWPORT_PROBE = '.ink-surface > .h-\\[var\\(--safe-bottom\\)\\]';
const orders: InsetOrder[] = ['viewport-first', 'toolbar-first'];
const deliveries: InsetDelivery[] = ['separate', 'batched'];
const orderDeliveries = orders.flatMap((order) => deliveries.map((delivery) => ({ order, delivery })));
const insetMovesByOrder = (
    [
        [SAFE_BOTTOM_PX, 0],
        [0, SAFE_BOTTOM_PX],
    ] as const
).flatMap(([from, to]) => orders.map((order) => ({ from, to, order })));
const revertCases = [SAFE_BOTTOM_PX, 8].flatMap((transientPx) => orders.map((order) => ({ transientPx, order })));

const scrollY = () => useViewerStore.getState().view.scrollY;
const nextPageButton = () => screen.getByRole('button', { name: 'Next page' });
const dispatchWindowResize = () => act(() => void window.dispatchEvent(new Event('resize')));
const revertSafeBottomNextFrame = () =>
    requestAnimationFrame(() => {
        harness.geometry.safeBottom = 0;
    });

const mountAtEnd = async (safeBottom: number, docId: string, extra?: ReactNode) => {
    harness.geometry.safeBottom = safeBottom;
    render(
        <>
            <PdfViewport docId={docId} />
            {extra}
        </>,
    );
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    harness.turnToLastPage();
    harness.flushFrames(30);
    return scrollY();
};

const wheelBackAtInset = (atEnd: number, transientPx: number) => {
    harness.wheel(-12);
    harness.flushFrame();
    harness.geometry.safeBottom = transientPx;
    harness.wheel(12);
    expect(scrollY()).toBeCloseTo(atEnd, 6);
};

const settleInset = (to: number, order: InsetOrder, delivery: InsetDelivery = 'separate') => {
    harness.changeInset(to, order, delivery);
    harness.flushFrames(30);
};

const expectSettledAtEnd = (expectedEnd: number) => {
    expect(scrollY()).toBeCloseTo(expectedEnd, 6);
    expect(nextPageButton()).toBeDisabled();
    harness.wheel(1);
    expect(scrollY()).toBeCloseTo(expectedEnd, 6);
};

const expectHeldAt = (expectedY: number) => {
    expect(scrollY()).toBeCloseTo(expectedY, 6);
    expect(nextPageButton()).toBeEnabled();
};

describe('PdfViewport inset transient revert and f-5 settling', () => {
    it.each(orderDeliveries)(
        'pins stationary growth after an 8 px transient inset, window resize, and revert ($order, $delivery)',
        async ({ order, delivery }) => {
            const cold = await harness.coldMountEndScrollY(SAFE_BOTTOM_PX);
            const atEnd = await mountAtEnd(0, 'doc-f5-repro');

            wheelBackAtInset(atEnd, 8);
            dispatchWindowResize();
            revertSafeBottomNextFrame();
            harness.flushFrames(3);

            settleInset(SAFE_BOTTOM_PX, order, delivery);
            expectSettledAtEnd(cold);
        },
    );

    it.each(revertCases)(
        'pins stationary growth after an unreported 0 -> $transientPx -> 0 transient revert ($order)',
        async ({ transientPx, order }) => {
            const cold = await harness.coldMountEndScrollY(SAFE_BOTTOM_PX);
            const atEnd = await mountAtEnd(0, `doc-revert-${transientPx}`);

            wheelBackAtInset(atEnd, transientPx);
            revertSafeBottomNextFrame();
            harness.flushFrames(3);
            expect(nextPageButton()).toBeDisabled();

            settleInset(SAFE_BOTTOM_PX, order);
            expectSettledAtEnd(cold);
        },
    );
});

describe('PdfViewport idle layout reads during f-6 and abandoned transient insets', () => {
    it('stops reading layout on idle frames when SignedOutInkNotice grows via padding only', async () => {
        const baseRect = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
        let noticeRectCalls = 0;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            if (this.matches('.fixed[role="status"]')) {
                noticeRectCalls++;
                const height = 43 + 6 + 1 + Math.max(6, harness.geometry.safeBottom);
                return DOMRect.fromRect({
                    x: 0,
                    y: harness.geometry.height - height,
                    width: harness.geometry.width,
                    height,
                });
            }
            return baseRect.call(this);
        });

        const before = await mountAtEnd(0, 'doc-f6-notice', <SignedOutInkNotice />);
        const notice = document.querySelector('.fixed[role="status"]');
        expect(notice).not.toBeNull();
        const noticeObservers = harness.observers.filter(({ targets }) => targets.has(notice!));
        expect(noticeObservers.length).toBeGreaterThan(0);
        for (const { targets } of noticeObservers) {
            expect(targets.get(notice!)?.box ?? 'content-box').toBe('content-box');
        }
        expect(noticeRectCalls).toBeGreaterThan(0);

        noticeRectCalls = 0;
        harness.changeInset(SAFE_BOTTOM_PX, 'viewport-first', 'separate');
        harness.flushFrame();
        expect(noticeRectCalls).toBeGreaterThan(0);

        noticeRectCalls = 0;
        harness.flushFrames(12);
        expect(noticeRectCalls).toBe(0);
        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it.each([
        { label: 'unreported transient inset', withResizeRevert: false },
        { label: 'transient inset with window resize and next-frame revert', withResizeRevert: true },
    ])('performs zero idle layout reads after an abandoned $label', async ({ withResizeRevert }) => {
        const baseRect = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
        let rectCalls = 0;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            rectCalls++;
            return baseRect.call(this);
        });

        const atEnd = await mountAtEnd(0, 'doc-abandoned-transient');
        wheelBackAtInset(atEnd, 8);
        if (withResizeRevert) {
            dispatchWindowResize();
            revertSafeBottomNextFrame();
        }

        rectCalls = 0;
        harness.flushFrames(3);
        expect(rectCalls).toBeGreaterThan(0);

        rectCalls = 0;
        harness.flushFrames(12);
        expect(rectCalls).toBe(0);
    });
});

describe('PdfViewport inset movement and still-resize edge cases', () => {
    it.each(insetMovesByOrder)(
        'keeps pinning after a clamped wheel following a still resize ($from -> $to, $order)',
        async ({ from, to, order }) => {
            const cold = await harness.coldMountEndScrollY(to);
            await mountAtEnd(from, 'doc-clamped-after-resize');
            expect(nextPageButton()).toBeDisabled();
            const viewBefore = { ...useViewerStore.getState().view };

            dispatchWindowResize();
            harness.wheel(1);
            expect(useViewerStore.getState().view).toEqual(viewBefore);
            expect(nextPageButton()).toBeDisabled();

            settleInset(to, order);
            expectSettledAtEnd(cold);
        },
    );

    it.each(insetMovesByOrder)(
        'keeps pinning after wheeling back to the end following a still resize ($from -> $to, $order)',
        async ({ from, to, order }) => {
            const coldFrom = await harness.coldMountEndScrollY(from);
            const coldTo = await harness.coldMountEndScrollY(to);
            await mountAtEnd(from, 'doc-wheel-to-end-after-resize');

            harness.wheel(-40);
            harness.flushFrame();
            dispatchWindowResize();
            harness.wheel(120);
            expect(scrollY()).toBeCloseTo(coldFrom, 6);
            expect(nextPageButton()).toBeDisabled();

            settleInset(to, order);
            expectSettledAtEnd(coldTo);
        },
    );

    it('keeps user scroll position when wheeled between viewport and toolbar reports', async () => {
        await mountAtEnd(0, 'doc-wheel-between-reports');
        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        harness.deliverViewport();
        harness.wheel(-40);
        const wheeled = scrollY();
        harness.deliverToolbar();
        harness.flushFrames(30);

        expect(scrollY()).toBe(wheeled);
        expect(nextPageButton()).toBeEnabled();
    });

    it('preserves position after opposing wheels between toolbar and viewport reports', async () => {
        const atEnd = await mountAtEnd(0, 'doc-opposing-between-reports');
        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        harness.deliverToolbar();
        harness.flushFrame();
        harness.wheel(12);
        expect(scrollY()).toBeCloseTo(atEnd + 12, 6);
        harness.flushFrame();
        harness.wheel(-12);
        expect(scrollY()).toBeCloseTo(atEnd, 6);
        harness.deliverViewport();
        harness.flushFrames(30);

        expectHeldAt(atEnd);
    });

    it('preserves position after opposing wheels following a batched toolbar-first growth', async () => {
        const atEnd = await mountAtEnd(0, 'doc-opposing-batched');
        harness.changeInset(SAFE_BOTTOM_PX, 'toolbar-first', 'batched');
        harness.wheel(12);
        expect(scrollY()).toBeCloseTo(atEnd + 12, 6);
        harness.wheel(-12);
        harness.flushFrames(30);

        expectHeldAt(atEnd);
    });

    it.each(orders)('preserves position after pre-report opposing wheels (%s)', async (order) => {
        const atEnd = await mountAtEnd(0, 'doc-prereport-opposing');
        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        expect(document.querySelector<HTMLElement>(VIEWPORT_PROBE)?.offsetHeight).toBe(SAFE_BOTTOM_PX);
        harness.wheel(-12);
        expect(scrollY()).toBeCloseTo(atEnd - 12, 6);
        harness.wheel(12);
        expect(scrollY()).toBeCloseTo(atEnd, 6);
        settleInset(SAFE_BOTTOM_PX, order);

        expectHeldAt(atEnd);
    });

    it.each(orders)('preserves position after a pre-report single wheel back to end (%s)', async (order) => {
        const atEnd = await mountAtEnd(0, 'doc-prereport-single');
        wheelBackAtInset(atEnd, SAFE_BOTTOM_PX);
        settleInset(SAFE_BOTTOM_PX, order);

        expectHeldAt(atEnd);
    });

    it.each(
        [
            {
                label: 'a pre-report clamped wheel at the end',
                actBeforeGrowth: () => {
                    harness.geometry.safeBottom = SAFE_BOTTOM_PX;
                    harness.wheel(1);
                },
            },
            {
                label: 'pre-growth opposing wheels',
                actBeforeGrowth: () => {
                    harness.wheel(-12);
                    harness.wheel(12);
                },
            },
        ].flatMap((scenario) => orders.map((order) => ({ ...scenario, order }))),
    )('pins growth after $label ($order)', async ({ actBeforeGrowth, order }) => {
        const cold = await harness.coldMountEndScrollY(SAFE_BOTTOM_PX);
        await mountAtEnd(0, 'doc-prereport-pin');

        actBeforeGrowth();
        settleInset(SAFE_BOTTOM_PX, order);

        expect(scrollY()).toBeCloseTo(cold, 6);
        expect(nextPageButton()).toBeDisabled();
    });
});

describe('PdfViewport multi-step inset sequences', () => {
    it.each([true, false])(
        'ends at the 0 px end after a multi-cycle 34 -> 17 -> 0 inset sequence (reducedMotion %s)',
        async (reducedMotion) => {
            onTestFinished(stubAnimate({ reducedMotion }).restore);
            const cold = await harness.coldMountEndScrollY(0);
            await mountAtEnd(SAFE_BOTTOM_PX, 'doc-multi-cycle');

            harness.changeInset(17, 'toolbar-first', 'batched');
            harness.geometry.safeBottom = 0;
            harness.flushFrame();
            settleInset(0, 'viewport-first', 'batched');

            expectSettledAtEnd(cold);
            harness.wheel(-1);
            expect(scrollY()).toBeCloseTo(cold - 1, 6);
        },
    );

    it.each(orders)(
        'end-pins to the 34 px end across a fractional 0 -> 17.25 -> 34 inset progression (%s)',
        async (order) => {
            const cold = await harness.coldMountEndScrollY(SAFE_BOTTOM_PX);
            await mountAtEnd(0, 'doc-fractional');

            settleInset(17.25, order);
            settleInset(SAFE_BOTTOM_PX, order);

            expectSettledAtEnd(cold);
        },
    );
});
