import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScoreThumb } from '@/features/library/ScoreThumb';

const getThumbnail = vi.hoisted(() => vi.fn());
vi.mock('@/features/library/thumbnailService', () => ({
    getThumbnail,
    getMemoryThumbnailBlob: () => null,
    readyCoverUrl: () => undefined,
}));

const createObjectURL = vi.fn(() => 'blob:thumb-1');
const revokeObjectURL = vi.fn();

beforeEach(() => {
    getThumbnail.mockReset();
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    // jsdom implements neither.
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe('ScoreThumb', () => {
    it('passes the published revision through so a cover can be fetched for uncached bytes', async () => {
        getThumbnail.mockResolvedValue(null);
        render(<ScoreThumb docId="d1" contentRev={3} thumbRev={2} />);

        await waitFor(() => expect(getThumbnail).toHaveBeenCalledWith('d1', 3, 2));
    });

    it('draws a staff placeholder when there is no render for this score', async () => {
        getThumbnail.mockResolvedValue(null);
        const { container } = render(<ScoreThumb docId="d1" contentRev={0} />);

        await waitFor(() => expect(getThumbnail).toHaveBeenCalledWith('d1', 0, null));
        expect(container.querySelector('svg')).not.toBeNull();
        expect(container.querySelector('img')).toBeNull();
    });

    it('swaps in the rendered first page once it resolves', async () => {
        getThumbnail.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
        const { container } = render(<ScoreThumb docId="d1" contentRev={2} />);

        await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
        expect(container.querySelector('img')).toHaveAttribute('src', 'blob:thumb-1');
        expect(container.querySelector('svg')).toBeNull();
    });

    it('revokes the object URL on unmount so the blob can be collected', async () => {
        getThumbnail.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
        const { container, unmount } = render(<ScoreThumb docId="d1" contentRev={0} />);

        await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
        unmount();
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-1');
    });

    it('waits for visibility, cancels a replaced revision and ignores its late result', async () => {
        let notify!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
        const unobserve = vi.fn();
        vi.stubGlobal(
            'IntersectionObserver',
            class {
                constructor(callback: typeof notify) {
                    notify = callback;
                }
                observe() {}
                unobserve = unobserve;
            },
        );
        let finish!: (blob: Blob) => void;
        getThumbnail
            .mockImplementationOnce(
                () =>
                    new Promise<Blob>((resolve) => {
                        finish = resolve;
                    }),
            )
            .mockResolvedValue(null);
        const { container, rerender } = render(<ScoreThumb docId="d1" contentRev={2} />);
        const target = container.firstElementChild!;
        notify([{ target, isIntersecting: false }]);
        expect(getThumbnail).not.toHaveBeenCalled();
        notify([{ target, isIntersecting: true }]);
        expect(getThumbnail).toHaveBeenCalledWith('d1', 2, null);
        rerender(<ScoreThumb docId="d1" contentRev={3} />);
        await act(async () => finish(new Blob(['old'])));
        expect(createObjectURL).not.toHaveBeenCalled();
        await act(async () => notify([{ target, isIntersecting: true }]));
        expect(getThumbnail).toHaveBeenLastCalledWith('d1', 3, null);
        expect(unobserve).toHaveBeenCalledTimes(2);
        expect(container.querySelector('img')).toBeNull();
    });
});
