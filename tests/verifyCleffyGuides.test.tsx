import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registeredGuestPath } from '@/features/auth/authRedirect';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import { useViewerStore } from '@/state/store';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { useViewport } from '@/test/touchLayout';

import { featureMapRows, readRepoFile, SKILL_DIR } from './qa/featureMapRows';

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

const REDIRECT_CLAIM = /redirect|returns you|takes you/i;

type DisplayMode = 'browser' | 'standalone';

const displayMode = (sentence: string): DisplayMode | 'missing' | 'both' => {
    const browser = /browser tab/i.test(sentence);
    const standalone = /standalone|installed|home screen/i.test(sentence);
    if (browser && standalone) {
        return 'both';
    }
    if (browser) {
        return 'browser';
    }
    if (standalone) {
        return 'standalone';
    }
    return 'missing';
};

const routesIn = (sentence: string): string[] =>
    Array.from(sentence.matchAll(/`(\/[^`]*)`/g), (match) => match[1] ?? '');

const redirectClaims = (markdown: string): string[] =>
    markdown
        .split(/[.\n]/)
        .map((sentence) => sentence.trim())
        .filter((sentence) => sentence.includes('`/library`') && REDIRECT_CLAIM.test(sentence));

const guestDestination = (standalone: boolean): string => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: standalone && query === '(display-mode: standalone)',
    }));
    return registeredGuestPath('/');
};

const skillMarkdown = (): { path: string; text: string }[] =>
    readdirSync(join(process.cwd(), SKILL_DIR), { recursive: true, encoding: 'utf8' })
        .filter((name): name is string => typeof name === 'string' && name.endsWith('.md'))
        .sort()
        .map((name) => {
            const path = `${SKILL_DIR}/${name}`;
            return { path, text: readRepoFile(path) };
        });

describe('signed-out /library redirects', () => {
    it('names registeredGuestPath for the display mode in every verify-cleffy sentence', () => {
        const browser = guestDestination(false);
        const installed = guestDestination(true);
        const fix = `Write signed-out /library redirects from registeredGuestPath. A browser tab goes to ${browser}. An installed Home Screen app goes to ${installed}. Name that display mode in the sentence.`;
        const problems: string[] = [];
        for (const { path, text } of skillMarkdown()) {
            for (const sentence of redirectClaims(text)) {
                const mode = displayMode(sentence);
                const routes = routesIn(sentence);
                const expected =
                    mode === 'browser' || mode === 'standalone'
                        ? ['/library', mode === 'browser' ? browser : installed]
                        : [];
                if (expected.length === 0 || routes.join('\n') !== expected.join('\n')) {
                    problems.push(`${path}: ${sentence}`);
                }
            }
        }
        const smoke = featureMapRows().find((row) => row.area === 'src/app')?.smokeCheck ?? '';
        const smokeModes = new Set(redirectClaims(smoke).map(displayMode));
        if (!smokeModes.has('browser') || !smokeModes.has('standalone')) {
            problems.push(`features/README.md src/app row must state both destinations (${browser} and ${installed})`);
        }
        expect(problems, fix).toEqual([]);
    });
});
