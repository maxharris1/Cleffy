import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KeyboardEvent } from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LimitReachedError } from '@/features/billing/limitErrors';
import * as api from '@/features/imslp/imslpApi';
import { ImslpSearchPanel } from '@/features/imslp/ImslpSearchPanel';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { SearchPage } from '@/features/library/SearchPage';
import { indexCssHidesNativeSearchCancel } from '@/test/nativeSearchCancel';

vi.mock('@/features/imslp/ImslpBrowser', () => ({ ImslpBrowser: () => null }));

const renderSearch = (quotaUpgradeHint: boolean) => {
    const context = {
        uploading: false,
        onUpload: vi.fn(),
        onImportImslp: vi.fn(),
        openPricing: vi.fn(),
        quotaExhausted: true,
        importLimit: 3,
        quotaUpgradeHint,
        limitNotice: new LimitReachedError({ code: 'limit_reached', metric: 'cloud_scores', limit: 3, tier: 'free' }),
    } as unknown as LibraryOutletContext;
    render(
        <MemoryRouter initialEntries={['/search']}>
            <Routes>
                <Route element={<Outlet context={context} />}>
                    <Route path="/search" element={<SearchPage />} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );
};

describe('SearchPage at the free plan’s score limit', () => {
    it.each([
        ['with the way to the plans', true],
        ['as the plain sentence', false],
    ])('keeps the amber notice, not the library’s outlined panel, %s', (_case, upgradeHint) => {
        renderSearch(upgradeHint);

        const notice = screen.getByRole('status');
        expect(notice).toHaveClass('border-amber-300/70', 'bg-amber-50/70');
        expect(notice).not.toHaveClass('border-panel-line');
    });
});

describe('SearchPage search field', () => {
    beforeEach(() => {
        vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co');
        vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-anon-key');
        vi.spyOn(api, 'searchImslp').mockImplementation(() => new Promise(() => {}));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    const renderPanel = (onKeyDown?: (e: KeyboardEvent) => void) => {
        render(
            <MemoryRouter initialEntries={['/search']}>
                <div onKeyDown={onKeyDown}>
                    <ImslpSearchPanel onSelectTitle={vi.fn()} />
                </div>
            </MemoryRouter>,
        );
        return screen.getByRole('searchbox', { name: 'Search scores by composer or piece' });
    };

    it('ac-1: Escape clears the query and keeps focus in the field', async () => {
        const user = userEvent.setup();
        const input = renderPanel();

        await user.type(input, 'bolero');
        await user.keyboard('{Escape}');

        expect(input).toHaveValue('');
        expect(input).toHaveFocus();
    });

    it('ac-2: shows a Clear search button only while there is a query, and it clears and refocuses', async () => {
        const user = userEvent.setup();
        const input = renderPanel();

        expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();

        await user.type(input, 'chopin');
        await user.click(screen.getByRole('button', { name: 'Clear search' }));

        expect(input).toHaveValue('');
        expect(input).toHaveFocus();
        expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    });

    it('hides the native search clear button, which the Clear search button replaces', () => {
        expect(indexCssHidesNativeSearchCancel(renderPanel())).toBe(true);
    });

    it('leaves Escape on an empty field to outer handlers and claims it on a non-empty one', async () => {
        const user = userEvent.setup();
        const prevented: boolean[] = [];
        const input = renderPanel((e) => {
            if (e.key === 'Escape') prevented.push(e.defaultPrevented);
        });

        input.focus();
        await user.keyboard('{Escape}');
        expect(prevented).toEqual([false]);

        await user.type(input, 'ravel');
        await user.keyboard('{Escape}');
        expect(prevented).toEqual([false, true]);
    });
});
