import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DemoValueCard } from '@/features/demo/DemoValueCard';
import { useBottomDock } from '@/features/viewer/bottomDock';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { SignedOutInkNotice } from '@/features/viewer/SignedOutInkNotice';
import type { AnnotationStore } from '@/sync/annotationStore';
import type * as InkRecovery from '@/sync/inkRecovery';
import { useViewerStore } from '@/state/store';

const PAGE_SIZES = [
    { width: 612, height: 792 },
    { width: 612, height: 792 },
    { width: 612, height: 792 },
];

vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes: PAGE_SIZES, status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => null }));
vi.mock('@/sync/inkRecovery', async (importOriginal) => ({
    ...(await importOriginal<typeof InkRecovery>()),
    signedOutInk: () => [{ userId: 'user-1', reason: 'self', scores: [] }],
}));

const VIEWPORT = { width: 390, height: 664 };
let dockPx = 100;
let cardPx = 245;
let noticePx = 56;
let toolbarHeight = 54;
let toolbarLift = 12;
const PROBE = '.h-\\[var\\(--safe-bottom\\)\\]';
let safeBottom = 34;
const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];

beforeEach(() => {
    VIEWPORT.width = 390;
    VIEWPORT.height = 664;
    dockPx = 100;
    cardPx = 245;
    noticePx = 56;
    toolbarHeight = 54;
    toolbarLift = 12;
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener() {},
        removeEventListener() {},
    }));
    vi.stubGlobal(
        'ResizeObserver',
        class {
            private readonly entry: (typeof observers)[number];
            constructor(callback: ResizeObserverCallback) {
                this.entry = { callback, targets: [] };
                observers.push(this.entry);
            }
            observe(target: Element) {
                this.entry.targets.push(target);
            }
            unobserve() {}
            disconnect() {
                this.entry.targets = [];
            }
        },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => VIEWPORT.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => VIEWPORT.height);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.matches(PROBE) ? safeBottom : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-ui-overlay]') && this.querySelector(`:scope > ${PROBE}`)) {
            const top = VIEWPORT.height - toolbarHeight - toolbarLift - safeBottom;
            return DOMRect.fromRect({ x: 0, y: top, width: VIEWPORT.width, height: toolbarHeight });
        }
        const docked = this.hasAttribute('data-dock')
            ? dockPx
            : this.matches('.demo-value-card')
              ? cardPx
              : this.matches('.fixed[role="status"]')
                ? noticePx
                : null;
        if (docked !== null) {
            return DOMRect.fromRect({ x: 0, y: VIEWPORT.height - docked, width: VIEWPORT.width, height: docked });
        }
        return DOMRect.fromRect({ x: 0, y: 0, ...VIEWPORT });
    });
    observers.length = 0;
    useViewerStore.getState().resetView({ scale: 1, scrollX: 0, scrollY: 0 });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const nextFrame = () =>
    act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

const Dock = () => <div ref={useBottomDock()} data-dock />;

async function mountAtEnd(
    docId: string,
    readOnly = false,
    onStoreReady?: (store: AnnotationStore) => void,
): Promise<ReturnType<typeof render>> {
    const mounted = render(<PdfViewport docId={docId} readOnly={readOnly} onStoreReady={onStoreReady} />);
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
    const next = screen.getByRole('button', { name: 'Next page' });
    for (let turns = 0; turns < 10 && !next.hasAttribute('disabled'); turns++) {
        act(() => fireEvent.click(next));
    }
    expect(screen.getByText(/^p\. \d+ \/ 3$/)).toHaveTextContent('p. 3 / 3');
    await nextFrame();
    return mounted;
}

async function coldScrollY(inset: number, readOnly = false): Promise<number> {
    safeBottom = inset;
    await mountAtEnd(`doc-cold-${inset}-${readOnly}`, readOnly);
    const { scrollY } = useViewerStore.getState().view;
    cleanup();
    observers.length = 0;
    return scrollY;
}

const scrollY = () => useViewerStore.getState().view.scrollY;

function viewerObserver(): ResizeObserverCallback {
    const viewerProbe = [...document.querySelectorAll(PROBE)].find((probe) => !probe.closest('[data-ui-overlay]'));
    expect(viewerProbe).toBeDefined();
    return observers.find(({ targets }) => targets.includes(viewerProbe!))!.callback;
}

function deliverNow(...callbacks: ResizeObserverCallback[]) {
    act(() => {
        for (const callback of callbacks) {
            callback([], {} as ResizeObserver);
        }
    });
}

async function deliver(...callbacks: ResizeObserverCallback[]) {
    deliverNow(...callbacks);
    await nextFrame();
}

function probeObservers(): { viewport: ResizeObserverCallback; toolbar: ResizeObserverCallback } {
    const toolbarProbe = document.querySelector(`[data-ui-overlay] > ${PROBE}`);
    const viewerProbe = [...document.querySelectorAll(PROBE)].find((probe) => probe !== toolbarProbe);
    expect(toolbarProbe).not.toBeNull();
    expect(viewerProbe).toBeDefined();
    const watching = (probe: Element) => observers.find(({ targets }) => targets.includes(probe))!.callback;
    return { viewport: watching(viewerProbe!), toolbar: watching(toolbarProbe!) };
}

async function changeInset(px: number, first: 'viewport' | 'toolbar') {
    const { viewport, toolbar } = probeObservers();
    safeBottom = px;
    const order = first === 'viewport' ? [viewport, toolbar] : [toolbar, viewport];
    for (const callback of order) {
        await deliver(callback);
    }
}

describe('PdfViewport with the annotation toolbar when only the bottom inset changes at the end', () => {
    for (const first of ['viewport', 'toolbar'] as const) {
        it(`lands where a cold mount at the new inset does, 34 → 0 and back, ${first} observer first`, async () => {
            const coldAt0 = await coldScrollY(0);
            const coldAt34 = await coldScrollY(34);
            expect(coldAt34 - coldAt0).toBeCloseTo(34, 1);

            safeBottom = 34;
            await mountAtEnd(`doc-inset-${first}`);
            expect(useViewerStore.getState().view.scrollY).toBeCloseTo(coldAt34, 1);

            await changeInset(0, first);
            expect(useViewerStore.getState().view.scrollY).toBeCloseTo(coldAt0, 1);
            act(() => {
                document
                    .querySelector('.ink-surface')!
                    .dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
            });
            expect(useViewerStore.getState().view.scrollY).toBeCloseTo(coldAt0, 1);

            await changeInset(34, first);
            expect(useViewerStore.getState().view.scrollY).toBeCloseTo(coldAt34, 1);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
        });
    }

    for (const [from, to] of [
        [34, 0],
        [0, 34],
    ] as const) {
        for (const first of ['viewport', 'toolbar'] as const) {
            it(`lands where a cold mount at ${to} does after a still resize and a wheel at the end, ${from} → ${to}, ${first} observer first`, async () => {
                const cold = await coldScrollY(to);
                safeBottom = from;
                await mountAtEnd(`doc-still-${from}-${first}`);
                const next = screen.getByRole('button', { name: 'Next page' });
                const atEnd = useViewerStore.getState().view;
                expect(next).toBeDisabled();
                const wheel = () =>
                    act(() => {
                        document
                            .querySelector('.ink-surface')!
                            .dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
                    });

                act(() => {
                    window.dispatchEvent(new Event('resize'));
                });
                wheel();
                expect(useViewerStore.getState().view).toEqual(atEnd);
                expect(next).toBeDisabled();

                await changeInset(to, first);
                expect(scrollY()).toBeCloseTo(cold, 6);
                wheel();
                expect(scrollY()).toBeCloseTo(cold, 6);
            });
        }
    }

    it('leaves the view where the reader wheels it between the inset growth reports', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-wheel-between');
        const { viewport, toolbar } = probeObservers();
        safeBottom = 34;
        deliverNow(viewport);
        act(() => {
            document
                .querySelector('.ink-surface')!
                .dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true }));
        });
        const wheeled = scrollY();
        await deliver(toolbar);
        expect(scrollY()).toBe(wheeled);
        expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
    });

    const wheelBy = (deltaY: number) =>
        act(() => {
            document
                .querySelector('.ink-surface')!
                .dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
        });

    for (const [from, to] of [
        [0, 34],
        [34, 0],
    ] as const) {
        for (const first of ['viewport', 'toolbar'] as const) {
            it(`lands where a cold mount at ${to} does when the reader wheels to the end after a still resize, ${from} → ${to}, ${first} observer first`, async () => {
                const coldFrom = await coldScrollY(from);
                const coldTo = await coldScrollY(to);
                safeBottom = from;
                await mountAtEnd(`doc-wheel-to-end-${from}-${first}`);
                const next = screen.getByRole('button', { name: 'Next page' });
                wheelBy(-40);
                await nextFrame();

                act(() => {
                    window.dispatchEvent(new Event('resize'));
                });
                wheelBy(120);
                expect(scrollY()).toBeCloseTo(coldFrom, 6);
                expect(next).toBeDisabled();

                await changeInset(to, first);
                expect(scrollY()).toBeCloseTo(coldTo, 6);
                wheelBy(1);
                expect(scrollY()).toBeCloseTo(coldTo, 6);
            });
        }
    }

    it('leaves the view where the reader wheels it away and back between the inset growth reports', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-wheel-away-and-back');
        const atEnd = scrollY();
        const { viewport, toolbar } = probeObservers();
        safeBottom = 34;
        await deliver(toolbar);

        wheelBy(12);
        expect(scrollY()).toBeCloseTo(atEnd + 12, 6);
        await nextFrame();
        wheelBy(-12);
        expect(scrollY()).toBeCloseTo(atEnd, 6);
        await deliver(viewport);

        expect(scrollY()).toBeCloseTo(atEnd, 6);
        expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
    });

    it('leaves the view where the reader wheels it away and back before the inset growth settles', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-wheel-away-and-back-batched');
        const atEnd = scrollY();
        const { viewport, toolbar } = probeObservers();
        safeBottom = 34;
        deliverNow(toolbar, viewport);

        wheelBy(12);
        expect(scrollY()).toBeCloseTo(atEnd + 12, 6);
        wheelBy(-12);
        await nextFrame();

        expect(scrollY()).toBeCloseTo(atEnd, 6);
        expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
    });

    const deliverInOrder = async (first: 'viewport' | 'toolbar', observed: ReturnType<typeof probeObservers>) => {
        const order =
            first === 'viewport' ? [observed.viewport, observed.toolbar] : [observed.toolbar, observed.viewport];
        for (const callback of order) {
            await deliver(callback);
        }
    };

    for (const first of ['viewport', 'toolbar'] as const) {
        it(`leaves the view where the reader wheels it away and back after the inset grows, before either report, ${first} observer first`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-wheel-before-reports-${first}`);
            const atEnd = scrollY();
            const observed = probeObservers();
            safeBottom = 34;
            const viewerProbe = [...document.querySelectorAll<HTMLElement>(PROBE)].find(
                (probe) => !probe.closest('[data-ui-overlay]'),
            );
            expect(viewerProbe!.offsetHeight).toBe(34);

            wheelBy(-12);
            expect(scrollY()).toBeCloseTo(atEnd - 12, 6);
            wheelBy(12);
            expect(scrollY()).toBeCloseTo(atEnd, 6);
            await deliverInOrder(first, observed);

            expect(scrollY()).toBeCloseTo(atEnd, 6);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });

        it(`leaves the view where one wheel brings it back to the old end after the inset grows, before either report, ${first} observer first`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-one-wheel-before-reports-${first}`);
            const atEnd = scrollY();
            const observed = probeObservers();
            wheelBy(-12);
            await nextFrame();
            safeBottom = 34;

            wheelBy(12);
            expect(scrollY()).toBeCloseTo(atEnd, 6);
            await deliverInOrder(first, observed);

            expect(scrollY()).toBeCloseTo(atEnd, 6);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });

        it(`lands where a cold mount at 34 does when a wheel clamps at the end after the inset grows, before either report, ${first} observer first`, async () => {
            const cold = await coldScrollY(34);
            safeBottom = 0;
            await mountAtEnd(`doc-clamped-before-reports-${first}`);
            const observed = probeObservers();
            safeBottom = 34;

            wheelBy(1);
            await deliverInOrder(first, observed);

            expect(scrollY()).toBeCloseTo(cold, 6);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
        });

        it(`lands where a cold mount at 34 does when the reader wheels away and back before the inset grows, ${first} observer first`, async () => {
            const cold = await coldScrollY(34);
            safeBottom = 0;
            await mountAtEnd(`doc-wheels-before-growth-${first}`);
            const observed = probeObservers();
            wheelBy(-12);
            wheelBy(12);
            safeBottom = 34;

            await deliverInOrder(first, observed);

            expect(scrollY()).toBeCloseTo(cold, 6);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
        });

        it(`lands where a cold mount at 34 does after a reader moved during an inset change that reverted unreported, ${first} observer first`, async () => {
            const cold = await coldScrollY(34);
            safeBottom = 0;
            await mountAtEnd(`doc-reverted-before-reports-${first}`);
            const atEnd = scrollY();
            wheelBy(-12);
            await nextFrame();
            safeBottom = 8;
            wheelBy(12);
            expect(scrollY()).toBeCloseTo(atEnd, 6);
            requestAnimationFrame(() => {
                safeBottom = 0;
            });
            await nextFrame();
            await nextFrame();
            await nextFrame();
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

            await changeInset(34, first);

            expect(scrollY()).toBeCloseTo(cold, 6);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
        });
    }
});

describe('PdfViewport at the end of the score when other bottom edges change (as #229 leaves them)', () => {
    it('keeps the read-only view where it is when the inset grows', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-readonly-grow', true);
        const before = scrollY();

        safeBottom = 34;
        await deliver(viewerObserver());

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('keeps the read-only view where it is when a bottom dock arrives', async () => {
        safeBottom = 0;
        const { rerender } = await mountAtEnd('doc-readonly-dock', true);
        const before = scrollY();

        rerender(
            <>
                <PdfViewport docId="doc-readonly-dock" readOnly />
                <Dock />
            </>,
        );

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('keeps the view where it is when lesson history replaces the toolbar', async () => {
        safeBottom = 0;
        let store: AnnotationStore | undefined;
        await mountAtEnd('doc-history', false, (s) => (store = s));
        const before = scrollY();
        expect(document.querySelector(`[data-ui-overlay] > ${PROBE}`)).not.toBeNull();

        act(() => store!.setHistoryOverlay([]));

        expect(document.querySelector(`[data-ui-overlay] > ${PROBE}`)).toBeNull();
        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('keeps the view where it is when only the toolbar grows', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-toolbar-grow');
        const before = scrollY();
        const { toolbar } = probeObservers();

        toolbarHeight = 67;
        toolbarLift = 15;
        await deliver(toolbar);

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    for (const first of ['viewport', 'toolbar'] as const) {
        it(`keeps the view where it is when the inset changes after only the toolbar grew, ${first} observer first`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-toolbar-then-inset-${first}`);
            const before = scrollY();
            const { toolbar } = probeObservers();

            toolbarHeight = 67;
            toolbarLift = 15;
            await deliver(toolbar);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();

            await changeInset(16, first);

            expect(scrollY()).toBeCloseTo(before, 3);
        });
    }

    for (const first of ['viewport', 'toolbar'] as const) {
        it(`keeps the view where it is when an inset change follows one made with the toolbar, ${first} observer first`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-mixed-then-inset-${first}`);
            const before = scrollY();
            const { viewport, toolbar } = probeObservers();
            const order = first === 'viewport' ? [viewport, toolbar] : [toolbar, viewport];

            toolbarHeight = 60;
            safeBottom = 10;
            await deliver(...order);
            expect(scrollY()).toBeCloseTo(before, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();

            safeBottom = 26;
            await deliver(...order);

            expect(scrollY()).toBeCloseTo(before, 3);
        });
    }

    it('keeps the view where it is when a bottom dock arrives between the inset shrink reports', async () => {
        safeBottom = 34;
        const { rerender } = await mountAtEnd('doc-shrink-dock');
        const before = scrollY();
        const { viewport, toolbar } = probeObservers();

        safeBottom = 0;
        await deliver(toolbar);
        rerender(
            <>
                <PdfViewport docId="doc-shrink-dock" />
                <Dock />
            </>,
        );
        expect(scrollY()).toBeCloseTo(before, 3);
        await deliver(viewport);

        expect(scrollY()).toBeCloseTo(before, 3);
    });

    it('keeps the view where it is when a bottom dock arrives during an inset growth', async () => {
        safeBottom = 0;
        const { rerender } = await mountAtEnd('doc-grow-dock');
        const before = scrollY();
        const { viewport, toolbar } = probeObservers();

        safeBottom = 34;
        act(() => window.dispatchEvent(new Event('resize')));
        rerender(
            <>
                <PdfViewport docId="doc-grow-dock" />
                <Dock />
            </>,
        );
        await deliver(viewport, toolbar);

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
    for (const [lateDock, order] of [
        ...dockOrders.map((o) => [false, o] as const),
        [true, ['toolbar', 'viewport', 'dock']] as const,
    ]) {
        it(`keeps the view where it is when the dock resizes in the same delivery as an inset growth, ${lateDock ? 'dock mounted after the viewer, ' : ''}delivered ${order.join(', ')}`, async () => {
            safeBottom = 0;
            const docId = `doc-dock-resize-batched-${lateDock}-${order.join('-')}`;
            const { rerender } = render(
                <>
                    <PdfViewport docId={docId} />
                    {!lateDock && <Dock />}
                </>,
            );
            await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
            if (lateDock) {
                rerender(
                    <>
                        <PdfViewport docId={docId} />
                        <Dock />
                    </>,
                );
            }
            const next = screen.getByRole('button', { name: 'Next page' });
            for (let turns = 0; turns < 10 && !next.hasAttribute('disabled'); turns++) {
                act(() => fireEvent.click(next));
            }
            await nextFrame();
            expect(scrollY()).toBeCloseTo(1033.1633987, 3);
            const { viewport, toolbar } = probeObservers();
            const dock = observers.find(({ targets }) => targets.some((t) => t.hasAttribute('data-dock')))!.callback;
            const callbacks = { dock, toolbar, viewport };

            dockPx = 120;
            safeBottom = 34;
            await deliver(...order.map((name) => callbacks[name]));

            expect(scrollY()).toBeCloseTo(1033.1633987, 3);
        });
    }

    for (const [from, to, size, expected] of [
        [0, 34, { height: 500 }, 1015.1633987],
        [34, 0, { height: 500 }, 1049.1633987],
        [0, 34, { width: 420 }, 1035.7442148],
        [34, 0, { width: 420 }, 1052.7712418],
    ] as const) {
        it(`keeps the reading centre when the viewport resizes to ${JSON.stringify(size)} between the inset ${from} → ${to} reports`, async () => {
            safeBottom = from;
            await mountAtEnd(`doc-resize-between-${from}-${to}-${JSON.stringify(size)}`);
            const { viewport, toolbar } = probeObservers();

            safeBottom = to;
            await deliver(viewport);
            Object.assign(VIEWPORT, size);
            act(() => window.dispatchEvent(new Event('resize')));
            await deliver(viewport, toolbar);

            expect(scrollY()).toBeCloseTo(expected, 3);
        });
    }

    it('leaves the view at the end when the width grows between the inset shrink reports', async () => {
        safeBottom = 34;
        await mountAtEnd('doc-width-between-shrink');
        const { viewport, toolbar } = probeObservers();

        safeBottom = 0;
        await deliver(viewport);
        VIEWPORT.width = 420;
        act(() => window.dispatchEvent(new Event('resize')));
        await deliver(viewport, toolbar);

        expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    });

    const docks = (docId: string, card: boolean, notice: string | null) => (
        <MemoryRouter>
            <PdfViewport docId={docId} />
            {card && <DemoValueCard signUpTo="/signup" onSignUp={() => {}} onDismiss={() => {}} />}
            {notice !== null && <SignedOutInkNotice key={notice} />}
        </MemoryRouter>
    );

    async function mountWithDocksAtEnd(
        docId: string,
        card: boolean,
        notice: string | null = 'notice',
    ): Promise<ReturnType<typeof render>> {
        const mounted = render(docks(docId, card, notice));
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
        const next = screen.getByRole('button', { name: 'Next page' });
        for (let turns = 0; turns < 10 && !next.hasAttribute('disabled'); turns++) {
            act(() => fireEvent.click(next));
        }
        await nextFrame();
        return mounted;
    }

    function dockObserver(selector: string): ResizeObserverCallback {
        const element = document.querySelector(selector);
        expect(element).not.toBeNull();
        return observers.find(({ targets }) => targets.includes(element!))!.callback;
    }

    for (const order of [
        ['notice', 'toolbar', 'viewport'],
        ['notice', 'viewport', 'toolbar'],
    ] as const) {
        it(`keeps the view where it is when a smaller dock grows with the inset, delivered ${order.join(', ')}`, async () => {
            safeBottom = 0;
            await mountWithDocksAtEnd(`doc-notice-grow-${order.join('-')}`, true);
            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            const callbacks = { notice: dockObserver('.fixed[role="status"]'), ...probeObservers() };

            noticePx = 84;
            safeBottom = 34;
            await deliver(...order.map((name) => callbacks[name]));

            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });
    }

    for (const [from, to, order, expected] of [
        [34, 0, ['notice', 'viewport', 'toolbar'], 1023.1633987],
        [0, 34, ['notice', 'toolbar', 'viewport'], 989.1633987],
        [0, 34, ['notice', 'viewport', 'toolbar'], 989.1633987],
    ] as const) {
        it(`lands where #229 leaves it when the only dock shrinks as the inset goes ${from} → ${to}, each report on its own, ${order.join(', ')}`, async () => {
            noticePx = 84;
            safeBottom = from;
            await mountWithDocksAtEnd(`doc-notice-shrink-${from}-${order.join('-')}`, false);
            const callbacks = { notice: dockObserver('.fixed[role="status"]'), ...probeObservers() };

            noticePx = 56;
            safeBottom = to;
            for (const name of order) {
                await deliver(callbacks[name]);
            }

            expect(scrollY()).toBeCloseTo(expected, 3);
        });
    }

    it('keeps the view where it is when the toolbar shrinks between the inset growth reports', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-toolbar-shrink-between');
        expect(scrollY()).toBeCloseTo(933.1633987, 3);
        const { viewport, toolbar } = probeObservers();

        safeBottom = 34;
        act(() => window.dispatchEvent(new Event('resize')));
        toolbarHeight = 42;
        await deliver(viewport, toolbar);

        expect(scrollY()).toBeCloseTo(933.1633987, 3);
        expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
    });

    it('keeps the view where it is when the toolbar shrinks after the inset growth reports in the same frame', async () => {
        safeBottom = 0;
        await mountAtEnd('doc-toolbar-shrink-same-frame');
        expect(scrollY()).toBeCloseTo(933.1633987, 3);
        const { viewport, toolbar } = probeObservers();

        act(() => {
            safeBottom = 34;
            window.dispatchEvent(new Event('resize'));
            viewport([], {} as ResizeObserver);
            toolbarHeight = 42;
            toolbar([], {} as ResizeObserver);
        });
        await nextFrame();

        expect(scrollY()).toBeCloseTo(933.1633987, 3);
        expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
    });

    for (const [change, notice, after] of [
        ['arrives', null, 'notice'],
        ['goes', 'notice', null],
        ['resizes', 'notice', 'notice'],
    ] as const) {
        it(`keeps the view where it is when a smaller dock ${change} after the inset growth reports, before the next frame`, async () => {
            safeBottom = 0;
            const docId = `doc-dock-${change}-same-frame`;
            const { rerender } = await mountWithDocksAtEnd(docId, true, notice);
            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            const { viewport, toolbar } = probeObservers();
            const resized = notice === null ? null : dockObserver('.fixed[role="status"]');

            safeBottom = 34;
            deliverNow(toolbar, viewport);
            if (resized) {
                noticePx = 84;
                deliverNow(resized);
            }
            rerender(docks(docId, true, after));
            await nextFrame();

            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });
    }

    for (const order of [
        ['toolbar', 'viewport'],
        ['viewport', 'toolbar'],
    ] as const) {
        it(`keeps the view where it is when a dock is replaced by one of the same height between the inset growth reports, ${order.join(' first, then ')}`, async () => {
            safeBottom = 0;
            const docId = `doc-dock-replaced-${order.join('-')}`;
            const { rerender } = await mountWithDocksAtEnd(docId, true, 'first');
            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            const callbacks = probeObservers();

            safeBottom = 34;
            deliverNow(callbacks[order[0]]);
            rerender(docks(docId, true, 'second'));
            await deliver(callbacks[order[1]]);

            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });
    }

    for (const order of [
        ['notice', 'toolbar', 'viewport'],
        ['notice', 'viewport', 'toolbar'],
        ['toolbar', 'notice', 'viewport'],
        ['toolbar', 'viewport', 'notice'],
        ['viewport', 'notice', 'toolbar'],
        ['viewport', 'toolbar', 'notice'],
    ] as const) {
        it(`keeps the view where it is when a smaller dock grows by under a pixel with the inset, delivered ${order.join(', ')}`, async () => {
            safeBottom = 0;
            await mountWithDocksAtEnd(`doc-notice-subpixel-${order.join('-')}`, true);
            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            const callbacks = { notice: dockObserver('.fixed[role="status"]'), ...probeObservers() };

            noticePx = 56.4375;
            safeBottom = 34;
            await deliver(...order.map((name) => callbacks[name]));

            expect(scrollY()).toBeCloseTo(1178.1633987, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });
    }

    for (const [part, grow, order] of [
        ['height', () => (toolbarHeight = 54.375), ['toolbar', 'viewport']],
        ['height', () => (toolbarHeight = 54.375), ['viewport', 'toolbar']],
        ['lift', () => (toolbarLift = 12.375), ['toolbar', 'viewport']],
        ['lift', () => (toolbarLift = 12.375), ['viewport', 'toolbar']],
    ] as const) {
        it(`keeps the view where it is when the toolbar ${part} grows by under a pixel after the inset growth reports, ${order.join(' first, then ')}`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-toolbar-subpixel-${part}-${order.join('-')}`);
            expect(scrollY()).toBeCloseTo(933.1633987, 3);
            const callbacks = probeObservers();

            safeBottom = 34;
            deliverNow(...order.map((name) => callbacks[name]));
            grow();
            await deliver(callbacks.toolbar);

            expect(scrollY()).toBeCloseTo(933.1633987, 3);
            expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
        });
    }

    it('settles an inset shrink made just after leaving stand mode', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const coldAt0 = await coldScrollY(0, true);
            safeBottom = 34;
            await mountAtEnd('doc-readonly-stand', true);

            act(() => useViewerStore.getState().setStandMode(true));
            act(() => useViewerStore.getState().setStandMode(false));
            safeBottom = 0;
            await deliver(viewerObserver());
            act(() => vi.advanceTimersByTime(1100));

            expect(scrollY()).toBeCloseTo(coldAt0, 3);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('PdfViewport with the annotation toolbar when the height and the inset change together at the end', () => {
    const orders = {
        'window resize, then both observers': async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
            act(() => window.dispatchEvent(new Event('resize')));
            await deliver(viewport, toolbar);
        },
        'toolbar observer committed first': async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
            await deliver(toolbar);
            await deliver(viewport);
        },
        'both observers in one commit': async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
            await deliver(toolbar, viewport);
        },
        'viewport observer committed first': async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
            await deliver(viewport);
            await deliver(toolbar);
        },
    };
    for (const [name, change] of Object.entries(orders)) {
        it(`keeps the reading centre, ${name}`, async () => {
            safeBottom = 34;
            await mountAtEnd(`doc-combined-${name}`);
            const before = scrollY();
            const observed = probeObservers();

            VIEWPORT.height = 500;
            safeBottom = 0;
            await change(observed);

            expect(scrollY()).toBeCloseTo(before + (664 - 500) / 2, 3);
        });
    }
});

describe('PdfViewport with the annotation toolbar when the height and the inset grow together at the end', () => {
    const orders = {
        'window resize, then both observers': {
            change: async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
                act(() => window.dispatchEvent(new Event('resize')));
                await deliver(viewport, toolbar);
            },
            shift: -(700 - 664) / 2,
        },
        'toolbar observer committed first': {
            change: async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
                await deliver(toolbar);
                await deliver(viewport);
            },
            shift: -(700 - 664) / 2,
        },
        'both observers in one commit': {
            change: async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
                await deliver(toolbar, viewport);
            },
            shift: -(700 - 664) / 2,
        },
        'viewport observer committed first': {
            change: async ({ viewport, toolbar }: ReturnType<typeof probeObservers>) => {
                await deliver(viewport);
                await deliver(toolbar);
            },
            shift: -(700 - 664),
        },
    };
    for (const [name, { change, shift }] of Object.entries(orders)) {
        it(`lands where #229 leaves it, ${name}`, async () => {
            safeBottom = 0;
            await mountAtEnd(`doc-grow-${name}`);
            const before = scrollY();
            const observed = probeObservers();

            VIEWPORT.height = 700;
            safeBottom = 34;
            await change(observed);

            expect(scrollY()).toBeCloseTo(before + shift, 3);
        });
    }
});
