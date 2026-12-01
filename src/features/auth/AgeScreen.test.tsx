import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ageCheckBlocked, ageGateFor, isCertainlyAtLeast, rememberAgeCheckRefusal } from '@/features/auth/ageCheck';
import { AgeScreen } from '@/features/auth/AgeScreen';
import { passAgeScreen } from '@/test/ageScreen';

/** Release flags (src/lib/features.ts), flipped per test; read at render. */
const flags = vi.hoisted(() => ({ shareV2: false }));
vi.mock('@/lib/features', () => ({ features: flags }));

const REFUSAL_SUBTITLE = 'Cleffy accounts are for people who meet the minimum age where they live.';
const REFUSAL_BODY = /^If your teacher uses Cleffy, ask them to show your score on their screen\.$/;

/** Attributes that carry words a reader or a screen reader can meet, besides aria-*. */
const WORDED_ATTRIBUTES = ['title', 'alt', 'placeholder', 'value', 'data-testid'];

/**
 * Every string on the page someone could read: its text, and each worded
 * attribute as `name="value"`. Styling attributes (class, svg geometry) are
 * left out, they are not copy.
 */
const readableStrings = (): string[] => [
    document.body.textContent ?? '',
    ...[...document.body.querySelectorAll('*')].flatMap((element) =>
        [...element.attributes]
            .filter(({ name }) => name.startsWith('aria-') || WORDED_ATTRIBUTES.includes(name))
            .map(({ name, value }) => `${name}="${value}"`),
    ),
];

afterEach(() => {
    cleanup();
    window.localStorage.clear();
    flags.shareV2 = false;
});

describe('isCertainlyAtLeast', () => {
    const now = new Date(2026, 9, 21); // 21 October 2026

    it('passes once the birthday month is over', () => {
        expect(isCertainlyAtLeast(2013, 9, 13, now)).toBe(true); // September 2013
        expect(isCertainlyAtLeast(1990, 1, 16, now)).toBe(true);
    });

    it('refuses in the birthday month itself, when the day is unknown', () => {
        expect(isCertainlyAtLeast(2013, 10, 13, now)).toBe(false);
    });

    it('refuses before the birthday month', () => {
        expect(isCertainlyAtLeast(2013, 11, 13, now)).toBe(false);
        expect(isCertainlyAtLeast(2011, 1, 16, now)).toBe(false);
    });
});

describe('ageGateFor', () => {
    it('keeps the country and its age, nothing about the birthday', () => {
        expect(ageGateFor('de')).toEqual({ country: 'DE', min_age: 16, source: 'self', v: 1 });
        expect(ageGateFor('US')).toEqual({ country: 'US', min_age: 13, source: 'self', v: 1 });
    });
});

describe('the refusal memory', () => {
    it('lasts a day', () => {
        const at = Date.UTC(2026, 9, 21);
        rememberAgeCheckRefusal(at);
        expect(ageCheckBlocked(at + 60_000)).toBe(true);
        expect(ageCheckBlocked(at + 25 * 60 * 60 * 1000)).toBe(false);
    });

    it('forgets quietly when storage throws', () => {
        const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('denied');
        });
        expect(ageCheckBlocked()).toBe(false);
        spy.mockRestore();
    });
});

describe('AgeScreen', () => {
    const renderScreen = (purpose: 'register' | 'join' = 'register') => {
        const onPass = vi.fn();
        render(
            <MemoryRouter>
                <AgeScreen purpose={purpose} onPass={onPass} />
            </MemoryRouter>,
        );
        return onPass;
    };

    it('sets Continue at 52px beside art on the split layout, and at the stock size in the centred column', () => {
        render(
            <MemoryRouter>
                <AgeScreen purpose="register" onPass={vi.fn()} art={<p>art</p>} />
            </MemoryRouter>,
        );
        expect(screen.getByRole('main')).toHaveClass('safe-split-pane');
        expect(screen.getByRole('button', { name: 'Continue' })).toHaveClass('min-h-13', 'text-base');
        cleanup();

        renderScreen();
        expect(screen.getByRole('main')).not.toHaveClass('safe-split-pane');
        expect(screen.getByRole('button', { name: 'Continue' })).not.toHaveClass('min-h-13');
    });

    it('asks for all three answers before checking anything', () => {
        const onPass = renderScreen();
        fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
        expect(screen.getByText('Choose your country, birth month and birth year.')).toBeInTheDocument();
        expect(onPass).not.toHaveBeenCalled();
    });

    it('hands on only the country and its age', async () => {
        const onPass = renderScreen();
        await passAgeScreen('FR', '1990');
        expect(onPass).toHaveBeenCalledExactlyOnceWith({ country: 'FR', min_age: 15, source: 'self', v: 1 });
    });

    it('refuses with a neutral message that names no age, and remembers it', async () => {
        const onPass = renderScreen();
        await passAgeScreen('DE', String(new Date().getFullYear() - 14));
        expect(onPass).not.toHaveBeenCalled();
        expect(screen.getByText(REFUSAL_SUBTITLE)).toBeInTheDocument();
        expect(screen.getByText(REFUSAL_BODY)).toBeInTheDocument();
        expect(document.body.textContent).not.toMatch(/\b1[3-6]\b/);
        expect(ageCheckBlocked()).toBe(true);

        // A fresh visit within the day shows the same refusal, not the questions.
        cleanup();
        renderScreen();
        expect(screen.queryByLabelText('Where do you live?')).not.toBeInTheDocument();
        expect(screen.getByText(REFUSAL_SUBTITLE)).toBeInTheDocument();
    });

    it.each(['register', 'join'] as const)('shows the same refusal for %s', async (purpose) => {
        renderScreen(purpose);
        await passAgeScreen('US', String(new Date().getFullYear() - 5));
        expect(screen.getByRole('heading', { level: 1, name: 'Sorry' })).toBeInTheDocument();
        expect(screen.getByText(REFUSAL_SUBTITLE)).toBeInTheDocument();
        expect(screen.getByText(REFUSAL_BODY)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to home' })).toHaveAttribute('href', '/');
        expect(document.body.textContent).not.toMatch(/view link/i);
    });

    it.each([
        ['register', false],
        ['join', false],
        ['register', true],
        ['join', true],
    ] as const)('puts no digit in the refusal for %s, view links on: %s', async (purpose, viewLinks) => {
        flags.shareV2 = viewLinks;
        renderScreen(purpose);
        await passAgeScreen('US', String(new Date().getFullYear() - 5));
        expect(screen.getByRole('heading', { level: 1, name: 'Sorry' })).toBeInTheDocument();
        // No age, number or year, in the text or in an attribute (aria-*, title,
        // data-testid…): nothing on the refusal hints at what would pass.
        const strings = readableStrings();
        expect(strings.length).toBeGreaterThan(1);
        for (const text of strings) {
            expect(text).not.toMatch(/\d/);
        }
    });

    it('offers a view link only when view links are switched on', async () => {
        flags.shareV2 = true;
        renderScreen();
        await passAgeScreen('US', String(new Date().getFullYear() - 5));
        expect(
            screen.getByText(
                'If your teacher uses Cleffy, ask them to show your score on their screen or send you a view link.',
            ),
        ).toBeInTheDocument();
    });

    it('lets a 15-year-old through where the age is 13', async () => {
        const onPass = renderScreen();
        await passAgeScreen('US', String(new Date().getFullYear() - 15));
        expect(onPass).toHaveBeenCalledWith(expect.objectContaining({ country: 'US', min_age: 13 }));
    });
});
