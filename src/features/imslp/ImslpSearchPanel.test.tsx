import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import * as api from '@/features/imslp/imslpApi';
import type { ImslpSearchResponse } from '@/features/imslp/imslpApi';
import { ImslpSearchPanel } from '@/features/imslp/ImslpSearchPanel';

const PLACEHOLDER = 'Beethoven moonlight, bolero, Chopin nocturne…';

const searchOk = (overrides: Partial<ImslpSearchResponse> = {}): ImslpSearchResponse => ({
    results: [
        {
            title: 'Piano Sonata No.14, Op.27 No.2 (Beethoven, Ludwig van)',
            pageid: 1458,
            snippet: '',
            composer: 'Beethoven, Ludwig van',
            imslpUrl: 'https://imslp.org/wiki/1458',
        },
    ],
    filterRelaxed: false,
    relaxed: [],
    total: 1,
    hasMore: false,
    indexReady: true,
    period: null,
    mode: 'search',
    notReady: [],
    ...overrides,
});

const deferred = () => {
    let resolve!: (value: ImslpSearchResponse) => void;
    const promise = new Promise<ImslpSearchResponse>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

const signalOf = (spy: MockInstance<typeof api.searchImslp>, call: number) => {
    const opts = spy.mock.calls[call]?.[1];
    if (typeof opts !== 'object' || !opts.signal) {
        throw new Error(`searchImslp call ${call} had no signal`);
    }
    return opts.signal;
};

const renderPanel = () => {
    render(<ImslpSearchPanel onSelectTitle={vi.fn()} />);
    return screen.getByPlaceholderText<HTMLInputElement>(PLACEHOLDER);
};

const startInFlightSearch = async () => {
    const pending = deferred();
    const spy = vi.spyOn(api, 'searchImslp').mockReturnValue(pending.promise);
    const input = renderPanel();
    await userEvent.type(input, 'be');
    await waitFor(() => {
        expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Piano · Searching scores…')).toBeInTheDocument();
    return { spy, input, pending };
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('ImslpSearchPanel Escape', () => {
    it('keeps the query and the default action while an IME composition is active', async () => {
        vi.spyOn(api, 'searchImslp').mockReturnValue(new Promise(() => {}));
        const input = renderPanel();
        await userEvent.type(input, 'beethoven');

        const ev = createEvent.keyDown(input, { key: 'Escape', isComposing: true });
        fireEvent(input, ev);

        expect(input.value).toBe('beethoven');
        expect(ev.defaultPrevented).toBe(false);
    });

    it('clears the query and prevents default outside composition', async () => {
        vi.spyOn(api, 'searchImslp').mockReturnValue(new Promise(() => {}));
        const input = renderPanel();
        await userEvent.type(input, 'beethoven');

        const ev = createEvent.keyDown(input, { key: 'Escape' });
        fireEvent(input, ev);

        expect(input.value).toBe('');
        expect(ev.defaultPrevented).toBe(true);
    });
});

describe('ImslpSearchPanel clear', () => {
    it.each([
        ['the Clear search button', () => fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))],
        ['Escape', () => fireEvent.keyDown(screen.getByPlaceholderText(PLACEHOLDER), { key: 'Escape' })],
    ])('aborts the in-flight search and shows Popular at once via %s', async (_, clear) => {
        const { spy, pending } = await startInFlightSearch();

        clear();

        expect(signalOf(spy, 0).aborted).toBe(true);
        expect(screen.queryByText(/Searching scores…/)).not.toBeInTheDocument();
        expect(screen.getByText(/^Piano · Popular · \d+ scores$/)).toBeInTheDocument();

        pending.resolve(searchOk());
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.getByText(/^Piano · Popular · \d+ scores$/)).toBeInTheDocument();
    });

    it('drops the period a previous query inferred while the next one is in flight', async () => {
        const second = deferred();
        const spy = vi
            .spyOn(api, 'searchImslp')
            .mockResolvedValueOnce(searchOk({ period: { eraIds: ['romantic'], source: 'query' } }))
            .mockReturnValueOnce(second.promise);
        const input = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Era' }));

        await userEvent.type(input, 'romantic');
        expect(await screen.findByText('Piano · Romantic · 1 result')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Romantic' })).toHaveAttribute('aria-pressed', 'true');

        await userEvent.type(input, 's');
        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(2);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

        expect(signalOf(spy, 1).aborted).toBe(true);
        expect(screen.getByRole('button', { name: 'Romantic' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText(/^Piano · Popular · \d+ scores$/)).toBeInTheDocument();
    });

    it.each([
        ['the Clear search button', () => fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))],
        ['Escape', () => fireEvent.keyDown(screen.getByPlaceholderText(PLACEHOLDER), { key: 'Escape' })],
    ])('replaces an in-flight browse when the trimmed query is unchanged via %s', async (_, clear) => {
        const first = deferred();
        const second = deferred();
        const spy = vi.spyOn(api, 'searchImslp').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const input = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Beethoven' }));
        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(1);
        });
        expect(spy.mock.calls[0]?.[0]).toBe('');

        fireEvent.change(input, { target: { value: ' ' } });
        clear();

        expect(signalOf(spy, 0).aborted).toBe(true);
        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(2);
        });
        expect(spy.mock.calls[1]?.[0]).toBe('');
        expect(signalOf(spy, 1).aborted).toBe(false);

        second.resolve(
            searchOk({
                mode: 'browse',
                results: [
                    {
                        title: 'Unique Browse Result',
                        pageid: 9001,
                        snippet: '',
                        composer: null,
                        imslpUrl: 'https://imslp.org/wiki/9001',
                    },
                ],
            }),
        );
        expect(await screen.findByText('Unique Browse Result')).toBeInTheDocument();
        expect(screen.queryByText(/Searching scores…/)).not.toBeInTheDocument();
    });

    it('drops the stale hits and starts a fresh browse when a composer filter stays active', async () => {
        const first = deferred();
        const spy = vi
            .spyOn(api, 'searchImslp')
            .mockResolvedValueOnce(searchOk({ mode: 'browse' }))
            .mockReturnValueOnce(first.promise)
            .mockReturnValue(new Promise(() => {}));
        const input = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Beethoven' }));
        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(1);
        });
        expect(await screen.findByText('Piano Sonata No.14, Op.27 No.2')).toBeInTheDocument();

        await userEvent.type(input, 'be');
        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(2);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

        expect(signalOf(spy, 1).aborted).toBe(true);
        expect(screen.queryByText('Piano Sonata No.14, Op.27 No.2')).not.toBeInTheDocument();

        await waitFor(() => {
            expect(spy).toHaveBeenCalledTimes(3);
        });
        expect(spy.mock.calls[2]?.[0]).toBe('');
        expect(spy.mock.calls[2]?.[1]).toEqual(
            expect.objectContaining({
                filters: expect.objectContaining({ composerCategory: 'Beethoven, Ludwig van' }),
            }),
        );
        expect(signalOf(spy, 2).aborted).toBe(false);
    });
});
