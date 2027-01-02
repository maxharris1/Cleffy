import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DemoValueCard } from '@/features/demo/DemoValueCard';
import { useBottomDock } from '@/features/viewer/bottomDock';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { SignedOutInkNotice } from '@/features/viewer/SignedOutInkNotice';
import type * as InkRecovery from '@/sync/inkRecovery';
import { useViewerStore } from '@/state/store';
import { stubAnimate } from '@/test/animate';
import {
    createViewerInsetHarness,
    SAFE_BOTTOM_PX,
    TOOLBAR_PROBE,
    VIEWPORT_PROBE,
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

const END_AT_NO_INSET = 933.1633987;
const NOTICE = '.fixed[role="status"]';

let harness: ViewerInsetHarness;
let restoreAnimate: () => void;
let dockPx: number;
let noticePx: number;
let cardPx: number;

const dockHeight = (element: HTMLElement): number | null =>
    element.hasAttribute('data-dock')
        ? dockPx
        : element.matches('.demo-value-card')
          ? cardPx
          : element.matches(NOTICE)
            ? noticePx
            : null;

beforeEach(() => {
    harness = createViewerInsetHarness();
    restoreAnimate = stubAnimate({ reducedMotion: true }).restore;
    dockPx = 100;
    noticePx = 56;
    cardPx = 245;
    const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    const harnessRect = rect.getMockImplementation()!;
    rect.mockImplementation(function (this: HTMLElement) {
        const px = dockHeight(this);
        const { width, height } = harness.geometry;
        return px === null ? harnessRect.call(this) : DOMRect.fromRect({ x: 0, y: height - px, width, height: px });
    });
});

afterEach(() => {
    restoreAnimate();
    harness.cleanup();
});

const scrollY = () => useViewerStore.getState().view.scrollY;
const nextButton = () => screen.getByRole('button', { name: 'Next page' });

const Dock = () => <div ref={useBottomDock()} data-dock />;

type Deliver = () => void;
const reporter = (selector: string): Deliver => harness.watching(document.querySelector(selector));
const insetReporters = () => ({ viewport: reporter(VIEWPORT_PROBE), toolbar: reporter(TOOLBAR_PROBE) });

const deliverEach = (...reports: Deliver[]) =>
    reports.forEach((report) => {
        act(report);
        harness.flushFrame();
    });
const deliverTogether = (...reports: Deliver[]) => {
    act(() => reports.forEach((report) => report()));
    harness.flushFrame();
};

const reachEnd = () => {
    harness.turnToLastPage();
    harness.flushFrames(30);
};

const withDock = (docId: string, dock: boolean) => (
    <>
        <PdfViewport docId={docId} />
        {dock && <Dock />}
    </>
);

const mountAtEnd = async (docId: string, inset: number) => {
    harness.geometry.safeBottom = inset;
    const mounted = render(withDock(docId, false));
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    reachEnd();
    return mounted;
};

const docks = (docId: string, card: boolean, notice: string | null) => (
    <MemoryRouter>
        <PdfViewport docId={docId} />
        {card && <DemoValueCard signUpTo="/signup" onSignUp={() => {}} onDismiss={() => {}} />}
        {notice !== null && <SignedOutInkNotice key={notice} />}
    </MemoryRouter>
);

const mountWithDocksAtEnd = async (docId: string, inset: number, card: boolean, notice: string | null = 'notice') => {
    harness.geometry.safeBottom = inset;
    const mounted = render(docks(docId, card, notice));
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    reachEnd();
    return mounted;
};

describe('PdfViewport at the end of the score when a bottom dock arrives or resizes with the inset (#271)', () => {
    it('keeps the view where it is when a dock arrives between the inset shrink reports', async () => {
        const { rerender } = await mountAtEnd('doc-shrink-dock', SAFE_BOTTOM_PX);
        const before = scrollY();
        const { viewport, toolbar } = insetReporters();

        harness.geometry.safeBottom = 0;
        deliverEach(toolbar);
        rerender(withDock('doc-shrink-dock', true));
        expect(scrollY()).toBeCloseTo(before, 3);
        deliverEach(viewport);
        harness.flushFrames(30);

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('keeps the view where it is when a dock arrives during an inset growth', async () => {
        const { rerender } = await mountAtEnd('doc-grow-dock', 0);
        const before = scrollY();
        const { viewport, toolbar } = insetReporters();

        harness.geometry.safeBottom = SAFE_BOTTOM_PX;
        act(() => window.dispatchEvent(new Event('resize')));
        rerender(withDock('doc-grow-dock', true));
        deliverTogether(viewport, toolbar);
        harness.flushFrames(30);

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    const dockOrders = [
        ['dock', 'toolbar', 'viewport'],
        ['dock', 'viewport', 'toolbar'],
        ['toolbar', 'dock', 'viewport'],
        ['viewport', 'dock', 'toolbar'],
        ['toolbar', 'viewport', 'dock'],
        ['viewport', 'toolbar', 'dock'],
    ] as const;
    const resizeCases = [
        ...dockOrders.map((order) => ({ lateDock: false, order })),
        { lateDock: true, order: ['toolbar', 'viewport', 'dock'] as const },
    ];
    it.each(resizeCases)(
        'keeps the view where it is when the dock resizes in one delivery with an inset growth (late dock $lateDock, $order)',
        async ({ lateDock, order }) => {
            harness.geometry.safeBottom = 0;
            const docId = `doc-dock-resize-${lateDock}-${order.join('-')}`;
            const { rerender } = render(withDock(docId, !lateDock));
            await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
            if (lateDock) {
                rerender(withDock(docId, true));
            }
            reachEnd();
            const before = scrollY();
            expect(before).toBeCloseTo(END_AT_NO_INSET + dockPx, 3);
            const reports = { ...insetReporters(), dock: reporter('[data-dock]') };

            dockPx = 120;
            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            deliverTogether(...order.map((name) => reports[name]));
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(before, 3);
        },
    );
});

describe('PdfViewport at the end of the score with SignedOutInkNotice and DemoValueCard docked (#271)', () => {
    const END_ABOVE_CARD = END_AT_NO_INSET + 245;

    it.each([
        ['notice', 'toolbar', 'viewport'],
        ['notice', 'viewport', 'toolbar'],
    ] as const)(
        'keeps the view where it is when the smaller dock grows with the inset (%s, %s, %s)',
        async (...order) => {
            await mountWithDocksAtEnd(`doc-notice-grow-${order.join('-')}`, 0, true);
            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            const reports = { notice: reporter(NOTICE), ...insetReporters() };

            noticePx = 84;
            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            deliverTogether(...order.map((name) => reports[name]));
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each([
        { from: SAFE_BOTTOM_PX, to: 0, order: ['notice', 'viewport', 'toolbar'] as const, expected: 1023.1633987 },
        { from: 0, to: SAFE_BOTTOM_PX, order: ['notice', 'toolbar', 'viewport'] as const, expected: 989.1633987 },
        { from: 0, to: SAFE_BOTTOM_PX, order: ['notice', 'viewport', 'toolbar'] as const, expected: 989.1633987 },
    ])(
        'lands where #271 leaves it when the only dock shrinks as the inset goes $from -> $to, reported $order',
        async ({ from, to, order, expected }) => {
            noticePx = 84;
            await mountWithDocksAtEnd(`doc-notice-shrink-${from}-${order.join('-')}`, from, false);
            const reports = { notice: reporter(NOTICE), ...insetReporters() };

            noticePx = 56;
            harness.geometry.safeBottom = to;
            deliverEach(...order.map((name) => reports[name]));
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(expected, 3);
        },
    );

    it.each([
        { change: 'arrives', notice: null, after: 'notice' },
        { change: 'goes', notice: 'notice', after: null },
        { change: 'resizes', notice: 'notice', after: 'notice' },
    ])(
        'keeps the view where it is when the smaller dock $change after the inset growth reports, before the next frame',
        async ({ change, notice, after }) => {
            const docId = `doc-dock-${change}-before-frame`;
            const { rerender } = await mountWithDocksAtEnd(docId, 0, true, notice);
            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            const { viewport, toolbar } = insetReporters();
            const resized = notice === null ? null : reporter(NOTICE);

            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            act(() => {
                toolbar();
                viewport();
            });
            if (resized) {
                noticePx = 84;
                act(resized);
            }
            rerender(docks(docId, true, after));
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each([
        ['toolbar', 'viewport'],
        ['viewport', 'toolbar'],
    ] as const)(
        'keeps the view where it is when a dock is replaced by one of the same height between the inset growth reports (%s first)',
        async (first, second) => {
            const docId = `doc-dock-replaced-${first}`;
            const { rerender } = await mountWithDocksAtEnd(docId, 0, true, 'first');
            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            const reports = insetReporters();
            const replaced = document.querySelector(NOTICE);

            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            act(reports[first]);
            rerender(docks(docId, true, 'second'));
            expect(document.querySelector(NOTICE), 'the notice is a new element').not.toBe(replaced);
            deliverEach(reports[second]);
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            expect(nextButton()).toBeEnabled();
        },
    );

    it.each([
        ['notice', 'toolbar', 'viewport'],
        ['notice', 'viewport', 'toolbar'],
        ['toolbar', 'notice', 'viewport'],
        ['toolbar', 'viewport', 'notice'],
        ['viewport', 'notice', 'toolbar'],
        ['viewport', 'toolbar', 'notice'],
    ] as const)(
        'keeps the view where it is when the smaller dock grows by under a pixel with the inset (%s, %s, %s)',
        async (...order) => {
            await mountWithDocksAtEnd(`doc-notice-subpixel-${order.join('-')}`, 0, true);
            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            const reports = { notice: reporter(NOTICE), ...insetReporters() };

            noticePx = 56.4375;
            harness.geometry.safeBottom = SAFE_BOTTOM_PX;
            deliverTogether(...order.map((name) => reports[name]));
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(END_ABOVE_CARD, 3);
            expect(nextButton()).toBeEnabled();
        },
    );
});

describe('PdfViewport inset change after a settled dock growth left the end (#486)', () => {
    it.each([true, false])(
        'keeps the reading position when the inset grows after a dock moved the end past the view (reducedMotion %s)',
        async (reducedMotion) => {
            stubAnimate({ reducedMotion });
            const { rerender } = await mountAtEnd('doc-anchor-after-dock', 0);
            harness.changeInset(17, 'toolbar-first', 'batched');
            harness.flushFrames(30);
            const before = scrollY();
            expect(nextButton()).toBeDisabled();

            rerender(withDock('doc-anchor-after-dock', true));
            harness.flushFrames(30);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();

            harness.changeInset(SAFE_BOTTOM_PX, 'toolbar-first', 'batched');
            harness.flushFrames(30);

            expect(scrollY()).toBeCloseTo(before, 3);
            expect(nextButton()).toBeEnabled();
        },
    );
});
