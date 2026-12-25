import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ shareV2: false }));
const loaded = vi.hoisted(() => [] as string[]);

vi.mock('@/lib/features', () => ({ features: flags }));

beforeEach(() => {
    loaded.length = 0;
    vi.resetModules();
    // A mock factory runs when its module is first imported, so it records the load.
    vi.doMock('@/features/share/JoinPage', () => {
        loaded.push('JoinPage');
        return { JoinPage: () => null };
    });
    vi.doMock('@/features/share/ShareLinkPage', () => {
        loaded.push('ShareLinkPage');
        return { ShareLinkPage: () => null, LinkUnavailable: () => null };
    });
});

describe('preloadRouteChunk', () => {
    it.each([
        { path: '/join/x', shareV2: false, chunk: 'JoinPage' },
        { path: '/join/x', shareV2: true, chunk: 'ShareLinkPage' },
        // LinkUnavailable, shown on /s with Share v2 off, is in the same chunk.
        { path: '/s', shareV2: false, chunk: 'ShareLinkPage' },
        { path: '/s', shareV2: true, chunk: 'ShareLinkPage' },
    ])('loads only $chunk for $path with shareV2 $shareV2', async ({ path, shareV2, chunk }) => {
        flags.shareV2 = shareV2;
        const { preloadRouteChunk } = await import('@/app/routePreload');
        preloadRouteChunk(path);
        await vi.waitFor(() => expect(loaded).toEqual([chunk]));
    });
});
