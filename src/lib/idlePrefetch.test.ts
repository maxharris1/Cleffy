// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The setup file stubs this module for every other test.
vi.unmock('@/lib/idlePrefetch');

const load = async () => {
    vi.resetModules();
    return import('@/lib/idlePrefetch');
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('prefetchWhenIdle', () => {
    it('loads once the page is idle, and only once per key', async () => {
        const { prefetchWhenIdle } = await load();
        const chunk = vi.fn(() => Promise.resolve());

        prefetchWhenIdle('viewer', chunk);
        prefetchWhenIdle('viewer', chunk);
        expect(chunk).not.toHaveBeenCalled();

        await vi.runAllTimersAsync();
        expect(chunk).toHaveBeenCalledTimes(1);
    });

    it('waits for requestIdleCallback where the browser has it', async () => {
        const idle: Array<() => void> = [];
        vi.stubGlobal('requestIdleCallback', (callback: () => void) => idle.push(callback));
        const { prefetchWhenIdle } = await load();
        const chunk = vi.fn(() => Promise.resolve());

        prefetchWhenIdle('viewer', chunk);
        await vi.runAllTimersAsync();
        expect(chunk).not.toHaveBeenCalled();

        idle.forEach((callback) => callback());
        expect(chunk).toHaveBeenCalledTimes(1);
    });

    it('fetches nothing when the browser asks to save data', async () => {
        vi.stubGlobal('navigator', { ...navigator, connection: { saveData: true } });
        const { prefetchWhenIdle } = await load();
        const chunk = vi.fn(() => Promise.resolve());

        prefetchWhenIdle('viewer', chunk);
        await vi.runAllTimersAsync();
        expect(chunk).not.toHaveBeenCalled();
    });

    it('swallows a failed load: the navigation retries it and reports there', async () => {
        const { prefetchWhenIdle } = await load();
        const chunk = vi.fn(() => Promise.reject(new Error('offline')));

        prefetchWhenIdle('viewer', chunk);
        await vi.runAllTimersAsync();
        expect(chunk).toHaveBeenCalledTimes(1);
    });
});

describe('prefetchNow', () => {
    it('runs once per key by default, and repeats when repeat is true', async () => {
        const { prefetchNow } = await load();
        const once = vi.fn(() => Promise.resolve());
        const repeatable = vi.fn(() => Promise.resolve());

        prefetchNow('viewer', once);
        prefetchNow('viewer', once);
        expect(once).toHaveBeenCalledTimes(1);

        prefetchNow('pdf-worker', repeatable, { repeat: true });
        prefetchNow('pdf-worker', repeatable, { repeat: true });
        expect(repeatable).toHaveBeenCalledTimes(2);
    });
});
