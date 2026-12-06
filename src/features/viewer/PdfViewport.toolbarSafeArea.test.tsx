import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';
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

let harness: ViewerInsetHarness;

beforeEach(() => {
    harness = createViewerInsetHarness();
});

afterEach(() => {
    harness.cleanup();
});

const scrollY = () => useViewerStore.getState().view.scrollY;

const insetMoves: [number, number][] = [
    [SAFE_BOTTOM_PX, 0],
    [0, SAFE_BOTTOM_PX],
];
const orders: InsetOrder[] = ['viewport-first', 'toolbar-first'];
const deliveries: InsetDelivery[] = ['separate', 'batched'];
const cases = insetMoves.flatMap(([from, to]) =>
    orders.flatMap((order) => deliveries.map((delivery) => ({ from, to, order, delivery }))),
);

describe('PdfViewport bottom safe area under a bottom toolbar', () => {
    it.each(cases)(
        'rests at the cold-mount end after the inset moves $from -> $to ($order, $delivery)',
        async ({ from, to, order, delivery }) => {
            const expectedEnd = await harness.coldMountEndScrollY(to);
            harness.geometry.safeBottom = from;
            render(<PdfViewport docId="doc-toolbar-inset" />);
            await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
            harness.turnToLastPage();
            harness.flushFrames(30);
            expect(Math.abs(scrollY() - expectedEnd), 'starts away from the new end').toBeGreaterThan(1);

            harness.changeInset(to, order, delivery);
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(expectedEnd, 1);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
            harness.wheel(-1);
            expect(scrollY()).toBeCloseTo(expectedEnd - 1, 1);
            harness.wheel(1);
            expect(scrollY()).toBeCloseTo(expectedEnd, 1);
        },
    );

    it('requests no frame while unmounting', async () => {
        const mounted = render(<PdfViewport docId="doc-toolbar-unmount" />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
        harness.flushFrames(30);
        const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame');

        mounted.unmount();

        expect(requestFrame).not.toHaveBeenCalled();
    });
});
