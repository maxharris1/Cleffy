import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBottomDock } from '@/features/viewer/bottomDock';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';
import {
    createViewerInsetHarness,
    type InsetDelivery,
    type InsetOrder,
    SAFE_BOTTOM_PX,
    TOOLBAR_HEIGHT_PX,
    TOOLBAR_LIFT_PX,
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

const clearance = () => document.documentElement.style.getPropertyValue('--toolbar-bottom-clearance');

const mountAtEnd = async (inset: number) => {
    harness.geometry.safeBottom = inset;
    render(<PdfViewport docId={`doc-harness-${inset}`} />);
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    harness.turnToLastPage();
};

describe('viewerInsetHarness on the 390x664 phone with the real Toolbar', () => {
    it('measures the cold-mount end of the score below the bottom toolbar at each inset', async () => {
        expect(await harness.coldMountEndScrollY(0)).toBeCloseTo(933.1633986928105, 6);
        expect(await harness.coldMountEndScrollY(SAFE_BOTTOM_PX)).toBeCloseTo(967.1633986928105, 6);
    });

    it('records each observed target with the options it was observed with', async () => {
        await mountAtEnd(SAFE_BOTTOM_PX);

        const overlay = document.querySelector('[data-toolbar]')!;
        const watching = harness.observers.filter(({ targets }) => targets.has(overlay));
        expect(watching).toHaveLength(1);
        expect(watching[0]!.targets.get(overlay)).toBeUndefined();
    });

    it.each<[InsetOrder, InsetDelivery]>([
        ['viewport-first', 'separate'],
        ['viewport-first', 'batched'],
        ['toolbar-first', 'separate'],
        ['toolbar-first', 'batched'],
    ])('changes the inset %s, %s, and both observers see the new geometry', async (order, delivery) => {
        await mountAtEnd(SAFE_BOTTOM_PX);
        expect(clearance()).toBe(`${SAFE_BOTTOM_PX + TOOLBAR_LIFT_PX + TOOLBAR_HEIGHT_PX}px`);

        harness.changeInset(0, order, delivery);
        harness.flushFrames(30);

        expect(clearance()).toBe(`${TOOLBAR_LIFT_PX + TOOLBAR_HEIGHT_PX}px`);
    });

    it('moves the view by the wheel delta through the deterministic frames', async () => {
        await mountAtEnd(SAFE_BOTTOM_PX);
        const before = useViewerStore.getState().view.scrollY;

        harness.wheel(-1);
        harness.flushFrame();

        expect(useViewerStore.getState().view.scrollY).toBeCloseTo(before - 1, 6);
    });

    it('delivers a dock resize to the dock observer alone', async () => {
        let dock: HTMLElement | null = null;
        const Dock = () => {
            const ref = useBottomDock();
            return (
                <div
                    data-dock
                    ref={(el) => {
                        dock = el;
                        return ref(el);
                    }}
                />
            );
        };
        render(<Dock />);
        expect(document.documentElement.style.getPropertyValue('--viewer-bottom-dock')).toBe('0px');

        harness.geometry.docks.set(dock!, 80);
        harness.deliverDock(dock!);

        expect(document.documentElement.style.getPropertyValue('--viewer-bottom-dock')).toBe('80px');
    });
});
