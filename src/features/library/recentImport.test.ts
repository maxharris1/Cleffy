import { afterEach, describe, expect, it, vi } from 'vitest';
import { recentImport, reuseOrDownload } from './recentImport';
import type { DocumentRow } from '@/types/database';
const cached = vi.hoisted(() => vi.fn());
vi.mock('@/sync/pdfCache', () => ({ getCachedPdf: cached, readCachedPdfBytes: async (b: ArrayBuffer) => b }));
const path =
    '00000000-0000-0000-0000-000000000000/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.pdf';
const doc = { id: 'new', owner_id: 'u', storage_path: path } as DocumentRow;
const list = [{ ...doc, id: 'old' }];
const bytes = new TextEncoder().encode('abc').buffer;
afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
});
describe('verified PDF handoff', () => {
    it('accepts a byte-identical cached original for the same account', async () => {
        cached.mockResolvedValue({ userId: 'u', storagePath: path, bytes });
        expect(await recentImport('u', doc, list)).toBe(bytes);
        expect(cached).toHaveBeenCalledWith('old');
    });
    it.each([
        { userId: 'other' },
        { storagePath: 'x' },
        { archivedAt: '2025' },
        { contentRev: 1 },
        { bytes: new ArrayBuffer(4) },
    ])('rejects mismatched cache data', async (change) => {
        cached.mockResolvedValue({ userId: 'u', storagePath: path, bytes, ...change });
        expect(await recentImport('u', doc, list)).toBeNull();
    });
    it('does not look up another owner, a mutable upload or the new ID', async () => {
        expect(await recentImport('other', doc, list)).toBeNull();
        expect(await recentImport('u', { ...doc, storage_path: 'x/original.pdf' }, list)).toBeNull();
        expect(await recentImport('u', doc, [doc])).toBeNull();
        expect(cached).not.toHaveBeenCalled();
    });
    it('starts exactly one transfer on a timeout or cache error, none on success', async () => {
        vi.useFakeTimers();
        const download = vi.fn(async () => 42);
        expect(await reuseOrDownload(async () => bytes, download)).toBe(bytes);
        expect(download).not.toHaveBeenCalled();
        const pending = reuseOrDownload(() => new Promise(() => {}), download);
        await vi.advanceTimersByTimeAsync(65);
        expect(await pending).toBe(42);
        expect(
            await reuseOrDownload(async () => {
                throw Error('cache');
            }, download),
        ).toBe(42);
        expect(download).toHaveBeenCalledTimes(2);
    });
});
it('drops a pending byte copy on an account change', async () => {
    const { clearAccountMemory } = await import('@/lib/accountMemory');
    cached.mockResolvedValue({ userId: 'u', storagePath: path, bytes });
    const pending = recentImport('u', doc, list);
    clearAccountMemory();
    expect(await pending).toBeNull();
});
