import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SignInArt } from '@/features/marketing/SignInArt';
import { SplitBrandShell } from '@/ui/BrandShell';

const WIDE = '(min-width: 64rem)';

const loadFont = vi.fn(() => Promise.resolve([]));

/** A window that is or is not wide enough for the art, and can be resized. */
const stubScreen = (startsWide: boolean) => {
    let wide = startsWide;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() {
            return query === WIDE && wide;
        },
        media: query,
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }));
    return {
        resize: (nextWide: boolean) =>
            act(() => {
                wide = nextWide;
                listeners.forEach((listener) => listener());
            }),
    };
};

const renderShell = () =>
    render(
        <MemoryRouter>
            <SplitBrandShell art={<SignInArt />} title="Log in">
                <input aria-label="Email" />
            </SplitBrandShell>
        </MemoryRouter>,
    );

describe('SplitBrandShell art', () => {
    beforeEach(() => {
        loadFont.mockClear();
        Object.defineProperty(document, 'fonts', {
            configurable: true,
            value: { check: () => false, load: loadFont },
        });
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(document, 'fonts');
    });

    it('requests neither the image nor the font on a narrow screen', async () => {
        stubScreen(false);
        const { container } = renderShell();
        await act(async () => {});

        expect(screen.getByRole('heading', { name: 'Log in' })).toBeInTheDocument();
        expect(container.querySelector('aside')).toBeNull();
        expect(container.querySelector('img')).toBeNull();
        expect(loadFont).not.toHaveBeenCalled();
    });

    it('draws the art as decoration on a wide screen', async () => {
        stubScreen(true);
        const { container } = renderShell();
        await act(async () => {});

        const aside = container.querySelector('aside');
        expect(aside).toHaveAttribute('aria-hidden', 'true');
        expect(aside).toHaveAttribute('inert');
        expect(aside).toHaveClass('hidden', 'lg:flex');
        expect(aside?.querySelector('img')).not.toBeNull();
        expect(loadFont).toHaveBeenCalled();
    });

    it('mounts the art when the window becomes wide, and keeps what was typed', async () => {
        const viewport = stubScreen(false);
        const { container } = renderShell();
        const email = screen.getByLabelText<HTMLInputElement>('Email');
        email.value = 'ada@example.test';

        viewport.resize(true);
        await act(async () => {});
        expect(container.querySelector('aside img')).not.toBeNull();
        expect(screen.getByLabelText('Email')).toBe(email);
        expect(email).toHaveValue('ada@example.test');

        viewport.resize(false);
        expect(container.querySelector('aside')).toBeNull();
    });
});
