import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JoinPage } from '@/features/share/JoinPage';

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({ session: null, loading: false }),
    isRegisteredSession: () => false,
    signInAnonymouslyWithName: vi.fn(),
}));

vi.mock('@/features/share/shareService', () => ({
    peekShareLink: () => Promise.resolve({ valid: true, role: 'editor' }),
    redeemShareLink: vi.fn(),
}));

vi.mock('@/features/account/accountDeletion', () => ({
    requestAccountDeletion: vi.fn(),
    forgetLocalSession: vi.fn(),
}));

const script = readFileSync(resolve(__dirname, '../../live-e2e.mjs'), 'utf8');
const joinStart = script.indexOf('await student.goto(');
const joinEnd = script.indexOf('await student.waitForURL(', joinStart);
const joinSteps = script.slice(joinStart, joinEnd);

const selectors = [...joinSteps.matchAll(/student\.(?:waitForSelector|selectOption|fill)\('([^']+)'/g)].map(
    ([, selector = '']) => selector,
);
const buttons = [...joinSteps.matchAll(/student\.getByRole\('button', \{ name: '([^']+)'/g)].map(
    ([, name = '']) => name,
);

afterEach(cleanup);

describe('live-e2e.mjs student join steps', () => {
    it('finds the join steps between the link visit and the score', () => {
        expect(joinStart).toBeGreaterThan(-1);
        expect(joinEnd).toBeGreaterThan(joinStart);
        expect(selectors.length).toBeGreaterThan(0);
        expect(buttons.length).toBeGreaterThan(0);
    });

    it('drives only fields and buttons the join form renders for a live link', async () => {
        render(
            <MemoryRouter initialEntries={['/join/tok']}>
                <Routes>
                    <Route path="/join/:token" element={<JoinPage />} />
                </Routes>
            </MemoryRouter>,
        );
        await screen.findByLabelText('Your name');
        expect(selectors.filter((selector) => document.querySelector(selector) === null)).toEqual([]);
        await waitFor(() =>
            expect(buttons.filter((name) => screen.queryByRole('button', { name }) === null)).toEqual([]),
        );
    });
});
