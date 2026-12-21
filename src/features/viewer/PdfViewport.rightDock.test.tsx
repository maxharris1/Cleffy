import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRightDock } from '@/features/call/rightDock';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';
import { createViewerInsetHarness, INSET_PAGE_SIZES, type ViewerInsetHarness } from '@/test/viewerInsetHarness';

vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes: INSET_PAGE_SIZES, status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => null }));

let harness: ViewerInsetHarness;

beforeEach(() => {
    harness = createViewerInsetHarness();
    harness.geometry.width = 1440;
    harness.geometry.height = 900;
});

afterEach(() => harness.cleanup());

const Dock = () => {
    const register = useRightDock();
    return (
        <div
            ref={(el) => {
                if (el) {
                    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 320 }));
                }
                return register(el);
            }}
        />
    );
};

const view = () => useViewerStore.getState().view;
const centerY = () => (view().scrollY + harness.geometry.height / 2) / view().scale;
const expectPage = (width: number, zoom = 1) => {
    const { scale, scrollX } = view();
    expect(612 * scale).toBeCloseTo((width - 32) * zoom);
    expect((612 * scale) / 2 - scrollX).toBeCloseTo(width / 2);
};

describe('PdfViewport with a right dock', () => {
    it('refits and centers the page without losing the first line as the dock appears and disappears', () => {
        harness.geometry.toolbarAtBottom = false;
        render(<PdfViewport docId="first-line" />);
        expectPage(1440);
        const top = -(harness.geometry.toolbarHeight + harness.geometry.toolbarLift);
        expect(view().scrollY).toBe(top);

        const dock = render(<Dock />);
        expectPage(1104);
        expect(view().scrollY).toBe(top);

        dock.unmount();
        expectPage(1440);
        expect(view().scrollY).toBe(top);
    });

    it('preserves the document point at the center mid-score through both refits', () => {
        render(<PdfViewport docId="mid-score" readOnly />);
        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        const before = centerY();
        expect(before).toBeGreaterThan(792);

        const dock = render(<Dock />);
        expectPage(1104);
        expect(centerY()).toBeCloseTo(before);

        dock.unmount();
        expectPage(1440);
        expect(centerY()).toBeCloseTo(before);
    });

    it('zooms around the narrower score center and keeps that zoom when the dock closes', () => {
        render(<PdfViewport docId="zoom" readOnly />);
        const dock = render(<Dock />);
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
        expectPage(1104, 1.25);
        dock.unmount();
        expectPage(1440, 1.25);
    });

    it('fits with a dock already mounted and releases the space below 1024px', () => {
        render(<Dock />);
        render(<PdfViewport docId="initial-fit" readOnly />);
        expectPage(1104);

        harness.geometry.width = 1023;
        harness.deliverViewport();
        expectPage(1023);

        harness.geometry.width = 1024;
        harness.deliverViewport();
        expectPage(688);
    });
});
