import { afterEach, expect, it, vi } from 'vitest';
import { clearAccountMemory } from '@/lib/accountMemory';
import { recentPageKey, rememberPage, restorePage } from './recentPage';
vi.mock('@/lib/scoreTrial', () => ({ scoreTrial: 'page', trialCacheFits: () => true }));
const d = {
    id: 'doc',
    storage_path: '00000000-0000-0000-0000-000000000000/' + 'a'.repeat(64) + '.pdf',
    content_rev: 0,
};
afterEach(() => {
    clearAccountMemory();
    vi.restoreAllMocks();
    vi.useRealTimers();
});
it('only reuses the exact immutable page, resolution and principal', () => {
    vi.useFakeTimers();
    const ctx = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const src = document.createElement('canvas'),
        dest = document.createElement('canvas'),
        key = recentPageKey('u', d)!;
    expect(recentPageKey('u', { ...d, storage_path: 'mutable' })).toBeUndefined();
    expect(recentPageKey('', d)).toBeUndefined();
    rememberPage(key, 1, src);
    const read = (k = key, s = 1) => restorePage(k, s, dest, ctx);
    expect(read()).toBe(true);
    expect(read(recentPageKey('other', d))).toBe(false);
    expect(read(recentPageKey('u', { ...d, content_rev: 1 }))).toBe(false);
    expect(read(recentPageKey('u', { ...d, id: 'other' }))).toBe(false);
    expect(read(key, 2)).toBe(false);
    vi.advanceTimersByTime(45000);
    expect(read()).toBe(false);
    src.width = 3000;
    src.height = 3000;
    rememberPage(key, 1, src);
    expect(read()).toBe(false);
    src.width = 300;
    rememberPage(key, 1, src);
    expect(read()).toBe(true);
    clearAccountMemory();
    rememberPage(key, 1, src);
    expect(read()).toBe(false);
});
it('discards a lost backing store and avoids copying a blank page on restore', () => {
    const ctx = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const src = document.createElement('canvas'),
        dest = document.createElement('canvas');
    const key = recentPageKey('u', d)!;
    const make = vi.spyOn(document, 'createElement');
    rememberPage(key, 1, src);
    const saved = make.mock.results[0]!.value as HTMLCanvasElement;
    saved.dispatchEvent(new Event('contextlost'));
    expect(saved.width).toBe(0);
    expect(restorePage(key, 1, dest, ctx)).toBe(false);
    rememberPage(key, 1, src);
    expect(
        restorePage(key, 1, dest, {
            drawImage: () => {
                throw new RangeError('allocation');
            },
        } as unknown as CanvasRenderingContext2D),
    ).toBe(false);
    expect(restorePage(key, 1, dest, ctx)).toBe(false);
});
it('declines optional caching when the source context was lost', () => {
    const ctx = { isContextLost: () => true, drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const src = document.createElement('canvas'),
        key = recentPageKey('u', d)!;
    rememberPage(key, 1, src);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(restorePage(key, 1, src, ctx)).toBe(false);
});
