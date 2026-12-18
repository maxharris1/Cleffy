import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DocumentRow } from '@/types/database';
import { PageDraft } from './PageDraft';
import { previewAllowed, usePublishedPreview } from './firstPagePreview';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/features/library/thumbnailRemote', () => ({ fetchPublishedThumbnail: get }));
const row = {
    id: 'doc',
    owner_id: 'u',
    content_rev: 0,
    thumb_rev: 0,
    archived_at: null,
    storage_path: '00000000-0000-0000-0000-000000000000/' + 'a'.repeat(64) + '.pdf',
} as DocumentRow;
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    get.mockReset();
});

it('requires confirmed ownership and a stream matching the immutable revision', () => {
    expect(previewAllowed('u', 'owner', true, row, row)).toBe(true);
    expect(previewAllowed('u', 'owner', true, row, undefined)).toBe(false);
    expect(previewAllowed('u', 'owner', false, row, row)).toBe(false);
    expect(previewAllowed('other', 'owner', true, row, row)).toBe(false);
    expect(previewAllowed('u', 'viewer', true, row, row)).toBe(false);
    const upload = { ...row, storage_path: 'doc/original.pdf' };
    expect(previewAllowed('u', 'owner', true, upload, upload)).toBe(false);
    for (const change of [
        { archived_at: 'today' },
        { owner_id: 'other' },
        { content_rev: 1 },
        { storage_path: 'other' },
        { id: 'v' },
    ]) {
        expect(previewAllowed('u', 'owner', true, row, { ...row, ...change })).toBe(false);
        expect(previewAllowed('u', 'owner', true, { ...row, ...change }, row)).toBe(false);
    }
});
const jpg = { status: 'found', blob: new Blob(['jpeg'], { type: 'image/jpeg' }) };
it('skips an unpublished or stale revision and releases the URL on permission loss', async () => {
    get.mockResolvedValue(jpg);
    const create = vi.fn(() => 'blob:test'),
        revoke = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    const view = renderHook((d: DocumentRow | null) => usePublishedPreview(d), {
        initialProps: null as DocumentRow | null,
    });
    view.rerender({ ...row, thumb_rev: null });
    view.rerender({ ...row, content_rev: 1 });
    expect(get).not.toHaveBeenCalled();
    view.rerender(row);
    await waitFor(() => expect(view.result.current).toBe('blob:test'));
    expect(get).toHaveBeenCalledWith('doc', 0);
    view.rerender(null);
    expect(view.result.current).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith('blob:test');
});
it('never publishes a late response after switching scores', async () => {
    let complete!: (result: typeof jpg) => void;
    get.mockReturnValue(
        new Promise((resolve) => {
            complete = resolve;
        }),
    );
    const create = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create });
    const view = renderHook((d: DocumentRow | null) => usePublishedPreview(d), {
        initialProps: row as DocumentRow | null,
    });
    view.rerender(null);
    await act(async () => complete(jpg));
    expect(create).not.toHaveBeenCalled();
});
it.each([
    { status: 'missing' },
    { status: 'unavailable' },
    { status: 'found', blob: new Blob(['svg'], { type: 'image/svg+xml' }) },
    { status: 'found', blob: new Blob([new Uint8Array(524289)], { type: 'image/jpeg' }) },
])('leaves the normal viewer alone on a missing or invalid image', async (invalid) => {
    get.mockResolvedValue(invalid);
    const create = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create });
    const view = renderHook(() => usePublishedPreview(row));
    await act(async () => {
        await Promise.resolve();
    });
    expect(view.result.current).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
});
it('limits the parallel render to page one and cancels it on unmount', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    const cancel = vi.fn(),
        renderPage = vi.fn(() => ({ cancel, promise: new Promise(() => {}) }));
    const doc = {
        getPage: vi.fn(async () => ({
            getViewport: ({ scale }: { scale: number }) => ({ width: 500 * scale, height: 1000 * scale }),
            render: renderPage,
        })),
    };
    const view = render(<PageDraft doc={doc as never} />);
    await waitFor(() => expect(renderPage).toHaveBeenCalledOnce());
    expect(doc.getPage).toHaveBeenCalledWith(1);
    const canvas = view.container.querySelector('canvas')!;
    expect([canvas.width, canvas.height]).toEqual([160, 320]);
    expect(canvas).not.toBeVisible();
    view.unmount();
    expect(cancel).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(0);
});
