import { cleanup, render, waitFor } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CanvasRegistry } from '@/features/viewer/ink/CanvasRegistry';
import { PageView } from '@/features/viewer/pdf/PageView';
import { perfReport } from '@/lib/perf';

const PHONE_SHADOW = 'shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_20px_40px_-24px_rgba(28,25,23,0.5)]';
const DESKTOP_SHADOW = 'shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_30px_60px_-30px_rgba(28,25,23,0.45)]';

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    performance.clearMarks();
});

describe('PageView', () => {
    it('casts the phone page shadow below sm and the desktop one from sm up', () => {
        const doc = { getPage: () => new Promise(() => {}) } as unknown as PDFDocumentProxy;
        const registry = { register: () => {}, unregister: () => {} } as unknown as CanvasRegistry;
        const { container } = render(
            <PageView
                doc={doc}
                pageIndex={0}
                layout={{ top: 16, left: 0, width: 612, height: 792 }}
                scale={1}
                pixelRatio={1}
                registry={registry}
            />,
        );
        const classes = (container.firstElementChild as HTMLElement).className.split(/\s+/);
        expect(classes).toContain(PHONE_SHADOW);
        expect(classes).toContain(`sm:${DESKTOP_SHADOW}`);
        expect(classes).not.toContain(DESKTOP_SHADOW);
    });

    it('keeps an in-progress raster and registered ink when a sibling page moves it', () => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
        const getPage = vi.fn(() => new Promise(() => {}));
        const doc = { getPage } as unknown as PDFDocumentProxy;
        const register = vi.fn();
        const registry = { register, unregister: vi.fn() } as unknown as CanvasRegistry;
        const layout = { top: 16, left: 0, width: 612, height: 792 };
        const props = { doc, registry, pageIndex: 0, scale: 1, pixelRatio: 1 };
        const view = render(<PageView {...props} layout={layout} />);
        view.rerender(<PageView {...props} layout={{ ...layout, left: 25 }} />);
        expect(getPage).toHaveBeenCalledTimes(1);
        expect(register).toHaveBeenCalledTimes(1);
        expect(view.container.firstElementChild).toHaveStyle({ left: '25px' });
        view.rerender(<PageView {...props} layout={{ ...layout, height: 900 }} />);
        expect(getPage).toHaveBeenCalledTimes(2);
        expect(register).toHaveBeenCalledTimes(2);
    });

    it('marks page 1 painted a frame after its raster finishes, and no other page', async () => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
        const page = {
            getViewport: () => ({ width: 612, height: 792 }),
            render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
        };
        const doc = { getPage: async () => page } as unknown as PDFDocumentProxy;
        const registry = { register: () => {}, unregister: () => {} } as unknown as CanvasRegistry;
        const layout = { top: 16, left: 0, width: 612, height: 792 };
        render(
            <>
                <PageView doc={doc} pageIndex={0} layout={layout} scale={1} pixelRatio={1} registry={registry} />
                <PageView doc={doc} pageIndex={1} layout={layout} scale={1} pixelRatio={1} registry={registry} />
            </>,
        );

        await waitFor(() => expect(perfReport().map((row) => row.mark)).toEqual(['pdf-page1-painted']));
    });

    it.each([
        ['unmounted', (view: ReturnType<typeof render>) => view.unmount()],
        [
            'superseded by a rescale',
            (view: ReturnType<typeof render>) =>
                view.rerender(pageView({ scale: 2, getPage: () => new Promise(() => {}) })),
        ],
    ])('marks nothing when page 1 is %s before its queued frame runs', async (_label, leave) => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
        const frames = new Map<number, FrameRequestCallback>();
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            frames.set(frames.size + 1, cb);
            return frames.size;
        });
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => frames.delete(id));
        const view = render(pageView({ scale: 1 }));
        await waitFor(() => expect(frames.size).toBe(1));

        leave(view);
        frames.forEach((frame) => frame(performance.now()));

        expect(perfReport()).toEqual([]);
    });

    it('releases overscan after a page error without recording a paint', async () => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const settled = vi.fn();
        const doc = {
            getPage: async () => {
                throw new Error('unreadable page');
            },
        } as unknown as PDFDocumentProxy;
        const registry = { register: vi.fn(), unregister: vi.fn() } as unknown as CanvasRegistry;
        const view = render(
            <PageView
                doc={doc}
                registry={registry}
                scale={1}
                pixelRatio={1}
                pageIndex={0}
                layout={{ top: 16, left: 0, width: 612, height: 792 }}
                onRasterSettled={settled}
            />,
        );
        expect(await view.findByRole('alert')).toHaveTextContent("couldn't render");
        expect(settled).toHaveBeenCalledTimes(1);
        expect(perfReport()).toEqual([]);
    });

    it('queues no paint frame when page 1 unmounts as its raster resolves', async () => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
        const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
        let finishRaster = () => {};
        const raster = new Promise<void>((resolve) => {
            finishRaster = resolve;
        });
        const page = {
            getViewport: () => ({ width: 612, height: 792 }),
            render: () => ({ promise: raster, cancel: () => {} }),
        };
        const view = render(pageView({ scale: 1, getPage: async () => page }));
        await waitFor(() => expect(view.container.querySelector('canvas')?.width).toBe(612));

        finishRaster();
        view.unmount();
        await raster;
        await Promise.resolve();

        expect(requestFrame).not.toHaveBeenCalled();
    });
});

const pageView = ({ scale, getPage }: { scale: number; getPage?: () => Promise<unknown> }) => {
    const page = {
        getViewport: () => ({ width: 612, height: 792 }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    };
    const doc = { getPage: getPage ?? (async () => page) } as unknown as PDFDocumentProxy;
    const registry = { register: () => {}, unregister: () => {} } as unknown as CanvasRegistry;
    return (
        <PageView
            doc={doc}
            pageIndex={0}
            layout={{ top: 16, left: 0, width: 612, height: 792 }}
            scale={scale}
            pixelRatio={1}
            registry={registry}
        />
    );
};
