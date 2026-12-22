import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerCallSurface } from '@/features/call/callSurface';
import { CallWindow } from '@/features/call/CallWindow';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { computeDocumentLayout, pageFitView } from '@/features/viewer/geometry';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { exitStandMode } from '@/features/viewer/stand/standMode';
import { StandModeButton } from '@/features/viewer/stand/StandOverlay';
import { useViewerStore } from '@/state/store';

const pages = [
    { width: 612, height: 792 },
    { width: 612, height: 792 },
];
vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes: pages, status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({
    PageView: ({ pageIndex }: { pageIndex: number }) => <div data-testid="page" data-page={pageIndex} />,
}));
vi.mock('@/features/viewer/toolbar/Toolbar', () => ({ Toolbar: () => null }));

beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1440);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return DOMRect.fromRect({ width: this.getAttribute('aria-label') === 'Lesson call' ? 320 : 1440, height: 900 });
    });
    useViewerStore.getState().resetView({ scale: 1, scrollX: 0, scrollY: 0 });
});

afterEach(() => {
    exitStandMode();
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const renderCall = async (state: UseLessonCallResult['state'] = { status: 'connected' }) => {
    const call: UseLessonCallResult = {
        state,
        remoteStream: null,
        teacherInCall: true,
        remoteMuted: null,
        remoteCameraOff: null,
        relay: false,
        start: vi.fn(),
        join: vi.fn(),
        end: vi.fn(),
        leave: vi.fn(),
        setLocalStream: vi.fn(),
        setMediaState: vi.fn(),
    };
    const ready = vi.fn();
    render(
        <div ref={registerCallSurface}>
            <StandModeButton />
            <CallWindow call={call} role="teacher" remoteName="Ana Lopez" />
            <PdfViewport docId="stand-call" onStoreReady={ready} />
        </div>,
    );
    await waitFor(() => expect(ready).toHaveBeenCalledWith(expect.anything()));
    await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));
};

const tap = (element: HTMLElement, clientX: number) => {
    const pointer = { pointerType: 'touch', pointerId: 1, clientX, clientY: 40 };
    fireEvent.pointerDown(element, pointer);
    fireEvent.pointerUp(element, pointer);
    fireEvent.click(element);
};
const shownPage = () => Number(screen.getByTestId('page').dataset.page);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const inset = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');

it('a tap on the stand pill opens the floating video without changing the page and the right zone still turns', async () => {
    await renderCall();
    expect(inset()).toBe('336px');
    click('Full screen');
    const surface = document.querySelector<HTMLElement>('[data-stand-mode]')!;
    const pill = within(surface).getByRole('group', { name: 'Lesson call' });
    expect(pill).toHaveClass('left-1/2', '-translate-x-1/2', 'top-[calc(1rem+var(--safe-top))]', 'max-w-[30%]');
    expect(inset()).toBe('');
    await waitFor(() =>
        expect(useViewerStore.getState().view).toEqual(
            pageFitView(computeDocumentLayout(pages, 1, false), 0, 1440, 900),
        ),
    );
    expect(shownPage()).toBe(0);
    tap(within(pill).getByText('Ana'), 720);
    const video = within(surface).getByRole('dialog', { name: 'Lesson call video' });
    expect(shownPage()).toBe(0);
    expect(screen.getByRole('toolbar', { name: 'Full screen controls' })).toBeVisible();
    tap(video, 1300);
    expect(shownPage()).toBe(0);
    tap(within(video).getByRole('button', { name: 'Collapse call window' }), 1300);
    expect(within(surface).getByText('Ana')).toBeVisible();
    expect(shownPage()).toBe(0);
    tap(surface, 1300);
    expect(shownPage()).toBe(1);
});

it.each(['docked', 'floating'])('leaving stand mode restores the earlier %s placement', async (mode) => {
    await renderCall();
    if (mode === 'floating') {
        fireEvent.keyDown(screen.getByRole('button', { name: 'Call window, docked' }), { key: 'ArrowLeft' });
    }
    const region = screen.getByRole('region', { name: 'Lesson call' });
    const before = region.style.cssText;
    click('Full screen');
    expect(region).not.toBeVisible();
    click('Expand call window');
    click('Exit');
    expect(region).toBeVisible();
    expect(region.style.cssText).toBe(before);
    expect(inset()).toBe(mode === 'docked' ? '336px' : '');
    expect(screen.getByRole('button', { name: 'Call window, ' + mode })).toBeVisible();
    click('Full screen');
    expect(screen.getByRole('group', { name: 'Lesson call' })).toBeVisible();
});

it('shows a dropped call over the page in stand mode', async () => {
    await renderCall({ status: 'failed', reason: 'connection' });
    click('Full screen');
    const surface = document.querySelector<HTMLElement>('[data-stand-mode]')!;
    const callWindow = within(surface).getByRole('region', { name: 'Lesson call' });
    expect(within(callWindow).getByRole('alert')).toHaveTextContent('The call dropped.');
    expect(within(callWindow).getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(inset()).toBe('');
});

it('shows a media failure over the page in stand mode and restarts the camera on Try again', async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    await renderCall();
    click('Full screen');
    const surface = document.querySelector<HTMLElement>('[data-stand-mode]')!;
    const alert = await screen.findByRole('alert');
    expect(surface).toContainElement(alert);
    expect(alert).toHaveTextContent('Your browser is blocking the camera.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(shownPage()).toBe(0);
});
