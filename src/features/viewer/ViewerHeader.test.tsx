import { readFileSync } from 'node:fs';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ViewerHeader } from '@/features/viewer/ViewerHeader';
import { useViewerStore } from '@/state/store';
import { useGhostVariant } from '@/ui/onInk';

beforeEach(() => {
    useViewerStore.setState({ penSeen: false, touchSeen: false });
});

afterEach(() => {
    cleanup();
    useViewerStore.setState({ penSeen: false, touchSeen: false });
});

const renderHeader = () =>
    render(
        <MemoryRouter>
            <ViewerHeader backTo="/library" backLabel="Back to library" title="Nocturne (Chopin)">
                <button type="button">Import marks</button>
                <button type="button">History</button>
                <button type="button">Notes</button>
                <button type="button">Export</button>
                <button type="button">Share</button>
            </ViewerHeader>
        </MemoryRouter>,
    );

describe('ViewerHeader', () => {
    it('renders the back link, title, and actions', () => {
        renderHeader();
        expect(screen.getByRole('link', { name: 'Back to library' })).toHaveAttribute('href', '/library');
        expect(screen.getByText('Nocturne (Chopin)')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
    });

    it('shows a disabled Back button, not a link, while the destination is unknown', () => {
        const label = 'Back to student (waiting for student details)';
        render(
            <MemoryRouter>
                <ViewerHeader backTo={null} backLabel={label} title="Nocturne (Chopin)" />
            </MemoryRouter>,
        );
        const back = screen.getByRole('button', { name: label });
        expect(back).toBeDisabled();
        expect(back).toHaveAttribute('title', label);
        expect(screen.queryByRole('link', { name: /^Back to / })).not.toBeInTheDocument();
    });

    it('lets the action cluster wrap instead of clipping off the viewport', () => {
        renderHeader();
        const nav = screen.getByRole('navigation', { name: 'Score' });
        expect(nav).toHaveClass('flex-wrap');
        expect(nav).toHaveClass('min-w-0');
        expect(nav).toHaveClass('flex-[1_1_100%]');
        expect(nav).toHaveClass('justify-start');
        expect(nav.className).toMatch(/lg:flex-\[0_1_auto\]/);
        expect(nav.className).toMatch(/lg:justify-end/);
    });

    it('caps each score control at the row width, so a wide presence group wraps inside the viewport', () => {
        renderHeader();
        const nav = screen.getByRole('navigation', { name: 'Score' });
        expect(nav.className).toMatch(/\[&>\*\]:max-w-full/);
        expect(nav.className).not.toMatch(/\[&>\*\]:shrink-0/);
    });

    it('keeps wrapped rows of touch targets apart on a coarse pointer, so a chip never steals a tap meant for the row above', () => {
        renderHeader();
        const nav = screen.getByRole('navigation', { name: 'Score' });
        expect(nav).toHaveClass('pointer-coarse:gap-y-2');
    });

    it('spaces the score controls 4px apart below lg, so the sync status and four actions share one phone row', () => {
        renderHeader();
        const nav = screen.getByRole('navigation', { name: 'Score' });
        expect(nav).toHaveClass('gap-x-1', 'lg:gap-x-1.5');
    });

    it('sets the piece name in italic when the title reads "Composer — Piece"', () => {
        render(
            <MemoryRouter>
                <ViewerHeader backTo="/library" backLabel="Back to library" title="Beethoven — Für Elise" />
            </MemoryRouter>,
        );
        const title = screen.getByRole('button', { name: 'Beethoven — Für Elise' });
        expect(title.querySelector('em')).toHaveTextContent(/^Für Elise$/);
    });

    it('leaves any other title upright', () => {
        renderHeader();
        expect(screen.getByRole('button', { name: 'Nocturne (Chopin)' }).querySelector('em')).toBeNull();
    });

    it('keeps the primary action last in focus order, after the score actions', () => {
        render(
            <MemoryRouter>
                <ViewerHeader
                    backTo="/library"
                    backLabel="Back to library"
                    title="Nocturne"
                    primary={<button type="button">Share</button>}
                >
                    <button type="button">Export</button>
                </ViewerHeader>
            </MemoryRouter>,
        );
        const names = screen.getAllByRole('button').map((button) => button.textContent);
        expect(names).toEqual(['Nocturne', 'Export', 'Share']);
    });

    it('tells the controls inside it that they sit on ink', () => {
        const Probe = () => <span>{useGhostVariant()}</span>;
        render(
            <MemoryRouter>
                <Probe />
                <ViewerHeader backTo="/library" backLabel="Back to library" title="Nocturne">
                    <Probe />
                </ViewerHeader>
            </MemoryRouter>,
        );
        expect(screen.getByText('ghost')).toBeInTheDocument();
        expect(screen.getByText('inkGhost')).toBeInTheDocument();
    });

    it('gives its controls the shared on-ink focus ring the ink top bar uses', () => {
        const style = document.createElement('style');
        style.textContent = readFileSync(`${process.cwd()}/src/index.css`, 'utf8');
        document.head.append(style);
        try {
            const shellBarRing = [...style.sheet!.cssRules]
                .flatMap((rule) => (rule instanceof CSSMediaRule ? [...rule.cssRules] : [rule]))
                .filter(
                    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === '.shell-bar',
                )
                .map((rule) => rule.style.getPropertyValue('--focus-ring').trim())
                .find(Boolean);
            expect(shellBarRing).toBe('var(--color-ink-rule)');

            renderHeader();
            const notes = screen.getByRole('button', { name: 'Notes' });
            notes.focus();
            expect(getComputedStyle(notes).getPropertyValue('--focus-ring').trim()).toBe(shellBarRing);
        } finally {
            style.remove();
        }
    });
});

describe('ViewerHeader, the pointers seen in the viewer', () => {
    const title = () => screen.getByRole('button', { name: 'Nocturne (Chopin)' });

    it('records a pen press on the title while no score viewport is mounted', () => {
        renderHeader();
        fireEvent.pointerDown(title(), { pointerType: 'pen' });
        expect(useViewerStore.getState()).toMatchObject({ penSeen: true, touchSeen: false });
    });

    it('records a touch once its tap has clicked', () => {
        renderHeader();
        fireEvent.pointerDown(document.body, { pointerType: 'touch' });
        fireEvent.pointerUp(document.body, { pointerType: 'touch' });
        expect(useViewerStore.getState().touchSeen).toBe(false);
        fireEvent(document.body, new PointerEvent('click', { bubbles: true, pointerType: 'touch' }));
        expect(useViewerStore.getState()).toMatchObject({ penSeen: false, touchSeen: true });
    });

    it('stops recording once the header unmounts', () => {
        const { unmount } = renderHeader();
        unmount();
        fireEvent.pointerDown(document.body, { pointerType: 'pen' });
        expect(useViewerStore.getState().penSeen).toBe(false);
    });
});
