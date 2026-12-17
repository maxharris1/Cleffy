import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { PageView } from './PageView';

vi.mock('@/lib/scoreTrial', () => ({ scoreTrial: 'raster', trialTiming: vi.fn() }));
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});
it('keeps the cover visible until the opaque raster is ready', async () => {
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    const page = { getViewport: () => ({ width: 500, height: 700 }), render: () => ({ promise, cancel: vi.fn() }) };
    const view = render(
        <PageView
            pageIndex={0}
            previewSrc="cover"
            doc={{ getPage: async () => page } as never}
            registry={{ register: vi.fn(), unregister: vi.fn() } as never}
            layout={{ left: 0, top: 0, width: 500, height: 700 }}
            scale={1}
            pixelRatio={1}
        />,
    );
    const canvas = view.container.querySelector('canvas');
    expect(context).toHaveBeenNthCalledWith(1, '2d', { alpha: false });
    expect(canvas).not.toBeVisible();
    expect(view.container.querySelector('img')).toBeVisible();
    resolve();
    await waitFor(() => expect(canvas).toBeVisible());
    expect(view.container.querySelector('img')).toBeNull();
});
