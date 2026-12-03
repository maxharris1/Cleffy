import { render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { CancelPage } from '@/features/billing/CancelPage';
import { LinkUnavailable } from '@/features/share/ShareLinkPage';
import { features } from '@/lib/features';

import { FUNCTION_CONTRACTS } from './featureContracts';

const SIGNED_OUT_PAGES: Record<'/cancel' | '/invite', ComponentType> = {
    '/cancel': CancelPage,
    '/invite': LinkUnavailable,
};

const claims = FUNCTION_CONTRACTS.flatMap((fn) =>
    (fn.signedOutRoutes ?? []).map((check) => ({ name: fn.name, ...check })),
);

describe('QA signed-out route checks', () => {
    it('runs on the lane build, where Share v2 is off', () => {
        expect(features.shareV2).toBe(false);
    });

    it('checks at least one signed-out route', () => {
        expect(claims.length).toBeGreaterThan(0);
    });

    it.each(claims)('$name: $route renders expected copy when signed out', async ({ route, texts }) => {
        const Page = SIGNED_OUT_PAGES[route];
        render(
            <MemoryRouter initialEntries={[route]}>
                <Routes>
                    <Route path={route} element={<Page />} />
                </Routes>
            </MemoryRouter>,
        );
        for (const text of texts) {
            expect(await screen.findByText(text)).toBeInTheDocument();
        }
    });
});
