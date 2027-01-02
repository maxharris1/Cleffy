import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const terminate = vi.hoisted(() => vi.fn());
const pdfWorkerDestroy = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn(() => ({ destroy: pdfWorkerDestroy })));
/** Every thread started, oldest first: a test fires `error` on one as the browser would. */
const ports = vi.hoisted((): EventTarget[] => []);
vi.mock('pdfjs-dist', () => ({ PDFWorker: { create } }));

beforeEach(() => {
    terminate.mockClear();
    pdfWorkerDestroy.mockClear();
    create.mockClear();
    ports.length = 0;
    // jsdom implements neither Worker nor module workers.
    vi.stubGlobal(
        'Worker',
        class extends EventTarget {
            terminate = terminate;
            constructor() {
                super();
                ports.push(this);
            }
        },
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/**
 * Fresh copy per test: the module holds the warmed worker, and this keeps the
 * mock's call counts honest.
 */
const loadModule = async () => {
    vi.resetModules();
    return import('@/features/viewer/pdf/pdfWorker');
};

describe('createPdfWorker', () => {
    it('terminates the thread it spawned, which PDFWorker.destroy() leaves running for a port it was handed', async () => {
        const { createPdfWorker } = await loadModule();
        const worker = createPdfWorker();
        expect(create).toHaveBeenCalledTimes(1);

        worker.destroy();

        expect(pdfWorkerDestroy).toHaveBeenCalledTimes(1);
        expect(terminate).toHaveBeenCalledTimes(1);
    });
});

describe('warmPdfWorker', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts the worker early, and the next createPdfWorker takes it instead of starting another', async () => {
        const { createPdfWorker, warmPdfWorker } = await loadModule();
        warmPdfWorker();
        warmPdfWorker();
        expect(create).toHaveBeenCalledTimes(1);

        const worker = createPdfWorker();
        expect(create).toHaveBeenCalledTimes(1);
        expect(worker).toBe(create.mock.results[0]!.value);

        // Taken: the one after that is a new worker.
        createPdfWorker();
        expect(create).toHaveBeenCalledTimes(2);
    });

    it('shuts a warmed worker down when nothing takes it', async () => {
        vi.useFakeTimers();
        const { createPdfWorker, warmPdfWorker, SPARE_WORKER_TTL_MS } = await loadModule();
        warmPdfWorker();

        vi.advanceTimersByTime(SPARE_WORKER_TTL_MS);

        expect(terminate).toHaveBeenCalledTimes(1);
        createPdfWorker();
        expect(create).toHaveBeenCalledTimes(2);
    });

    it('never throws when the worker cannot start: it is only a head start', async () => {
        const { createPdfWorker, warmPdfWorker } = await loadModule();
        const refused = new DOMException('Worker refused', 'SecurityError');
        vi.stubGlobal(
            'Worker',
            class {
                constructor() {
                    throw refused;
                }
            },
        );
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        expect(() => warmPdfWorker()).not.toThrow();
        expect(warn).toHaveBeenCalledWith('Could not start the pdf.js worker early', refused);
        expect(create).not.toHaveBeenCalled();
        // Nothing was kept: the real open starts its own, and meets the
        // error where it always did.
        expect(() => createPdfWorker()).toThrow(refused);
        warn.mockRestore();
    });

    it('leaves a taken worker running past the expiry', async () => {
        vi.useFakeTimers();
        const { createPdfWorker, warmPdfWorker, SPARE_WORKER_TTL_MS } = await loadModule();
        warmPdfWorker();
        createPdfWorker();

        vi.advanceTimersByTime(SPARE_WORKER_TTL_MS);

        expect(terminate).not.toHaveBeenCalled();
    });

    it('drops a warmed worker that fails, so the next createPdfWorker starts a fresh one', async () => {
        const { createPdfWorker, warmPdfWorker } = await loadModule();
        warmPdfWorker();

        ports[0]!.dispatchEvent(new Event('error'));

        expect(pdfWorkerDestroy).toHaveBeenCalledTimes(1);
        expect(terminate).toHaveBeenCalledTimes(1);
        createPdfWorker();
        expect(ports).toHaveLength(2);
        // Dropped once: a second event does not touch the worker now in use.
        ports[0]!.dispatchEvent(new Event('error'));
        expect(terminate).toHaveBeenCalledTimes(1);
    });

    it('can warm again after a failure, and the failed one’s expiry does not end the new one', async () => {
        vi.useFakeTimers();
        const { createPdfWorker, warmPdfWorker, SPARE_WORKER_TTL_MS } = await loadModule();
        warmPdfWorker();
        vi.advanceTimersByTime(SPARE_WORKER_TTL_MS / 2);

        ports[0]!.dispatchEvent(new Event('error'));
        expect(vi.getTimerCount()).toBe(0);

        warmPdfWorker();
        expect(ports).toHaveLength(2);
        vi.advanceTimersByTime(SPARE_WORKER_TTL_MS / 2);
        expect(terminate).toHaveBeenCalledTimes(1);
        createPdfWorker();
        expect(ports).toHaveLength(2);
    });

    it('leaves a taken worker alone when it reports an error', async () => {
        const { createPdfWorker, warmPdfWorker } = await loadModule();
        warmPdfWorker();
        const removed = vi.spyOn(ports[0]!, 'removeEventListener');
        createPdfWorker();
        expect(removed).toHaveBeenCalledWith('error', expect.any(Function));
        // A spare warmed since then is not dropped for it either.
        warmPdfWorker();

        ports[0]!.dispatchEvent(new Event('error'));

        expect(pdfWorkerDestroy).not.toHaveBeenCalled();
        expect(terminate).not.toHaveBeenCalled();
        createPdfWorker();
        expect(ports).toHaveLength(2);
    });
});
