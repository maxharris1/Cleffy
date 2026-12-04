import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registeredGuestPath } from '@/features/auth/authRedirect';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import { useViewerStore } from '@/state/store';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { useViewport } from '@/test/touchLayout';

const PEN_UNSELECTED_SELECTOR = 'button[aria-label="Pen"][aria-pressed="false"]';

afterEach(() => {
    cleanup();
    useViewerStore.setState(useViewerStore.getInitialState());
    vi.unstubAllGlobals();
});

describe('viewer toolbar drawing selector contract', () => {
    it('targets Pen only when it needs selecting', () => {
        useViewport({ width: 1280, coarse: false });
        useViewerStore.setState(useViewerStore.getInitialState());
        render(<Toolbar store={new AnnotationStore(new ScribblerDb('verify-cleffy-guides'), 'guide-score')} />);
        const pen = screen.getByRole('button', { name: 'Pen' });
        expect(pen).toHaveAttribute('aria-pressed', 'true');
        expect(document.querySelector(PEN_UNSELECTED_SELECTOR)).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Eraser' }));
        expect(Array.from(document.querySelectorAll(PEN_UNSELECTED_SELECTOR))).toEqual([pen]);
        fireEvent.click(pen);
        expect(pen).toHaveAttribute('aria-pressed', 'true');
    });
});

describe('signed-out library redirect contract', () => {
    it.each([
        ['browser tab', false, '/'],
        ['standalone', true, '/login?next=%2Flibrary'],
    ] as const)('resolves the signed-out destination in a %s', (_mode, standalone, expected) => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: standalone && query === '(display-mode: standalone)',
        }));
        expect(registeredGuestPath('/')).toBe(expected);
    });
});
