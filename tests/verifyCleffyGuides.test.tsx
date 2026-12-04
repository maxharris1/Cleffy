import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registeredGuestPath } from '@/features/auth/authRedirect';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import { useViewerStore } from '@/state/store';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { useViewport } from '@/test/touchLayout';

import { readRepoFile, SKILL_DIR } from './qa/featureMapRows';

const guide = (name: string) => readRepoFile(`${SKILL_DIR}/features/${name}.md`);

afterEach(() => {
    cleanup();
    useViewerStore.setState(useViewerStore.getInitialState());
    vi.unstubAllGlobals();
});

describe.each(['app-shell', 'landing-and-demo'])('%s drawing steps', (name) => {
    it('targets Pen only when it needs selecting', () => {
        const selector = guide(name).match(/page\.locator\('([^']*Pen[^']*)'\)/)?.[1] ?? '';
        expect(selector, 'the documented locator for the Pen click').not.toBe('');
        useViewport({ width: 1280, coarse: false });
        useViewerStore.setState(useViewerStore.getInitialState());
        render(<Toolbar store={new AnnotationStore(new ScribblerDb('verify-cleffy-guides'), 'guide-score')} />);
        const pen = screen.getByRole('button', { name: 'Pen' });
        expect(pen).toHaveAttribute('aria-pressed', 'true');
        expect(document.querySelector(selector)).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Eraser' }));
        expect(Array.from(document.querySelectorAll(selector))).toEqual([pen]);
        fireEvent.click(pen);
        expect(pen).toHaveAttribute('aria-pressed', 'true');
    });
});

describe.each(['How to get to it', 'Playwright steps'])('app-shell %s', (heading) => {
    it.each([
        ['browser tab', false],
        ['standalone', true],
    ] as const)('documents the signed-out library destination in a %s', (mode, standalone) => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: standalone && query === '(display-mode: standalone)',
        }));
        const section = guide('app-shell').split(heading)[1]?.split(/^#/m)[0] ?? '';
        const visit = section
            .split(/[.\n]/)
            .find((sentence) => sentence.toLowerCase().includes(mode) && sentence.includes('`/library`'));
        const routes = Array.from(visit?.matchAll(/`(\/[^`]*)`/g) ?? [], (match) => match[1]);
        expect(routes).toEqual(['/library', registeredGuestPath('/')]);
    });
});
