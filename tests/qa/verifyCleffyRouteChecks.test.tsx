import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { AppRoutes } from '@/app/routes';
import { features } from '@/lib/features';

import { FUNCTION_CONTRACTS } from './featureContracts';

const claims = FUNCTION_CONTRACTS.flatMap((fn) =>
    (fn.signedOutRoutes ?? []).map((check) => ({ name: fn.name, ...check })),
);

describe('QA signed-out route checks', () => {
    it('runs on the lane build, where Share v2 is off', () => {
        expect(features.shareV2).toBe(false);
    });

    it('covers both public entry points', () => {
        expect(claims.map(({ route }) => route).sort()).toEqual(['/cancel', '/invite']);
    });

    it.each(claims)('$name: $route renders expected copy when signed out', async ({ route, texts }) => {
        render(
            <MemoryRouter initialEntries={[route]}>
                <AppRoutes />
            </MemoryRouter>,
        );
        for (const text of texts) {
            expect(await screen.findByText(text)).toBeInTheDocument();
        }
    });
});
