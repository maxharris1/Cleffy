import { act, cleanup, fireEvent, render as renderWithoutSurface, screen, within } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerCallSurface } from '@/features/call/callSurface';
import { CallWindow } from '@/features/call/CallWindow';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { setStandTarget } from '@/features/viewer/stand/standMode';
import { useViewerStore } from '@/state/store';

const Surface = ({ children }: { children: ReactNode }) => <div ref={registerCallSurface}>{children}</div>;
const render = (ui: ReactElement) => renderWithoutSurface(ui, { wrapper: Surface });

const inset = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const pill = () => screen.getByRole('group', { name: 'Lesson call' });
const windowRegion = () => screen.getByRole('region', { name: 'Lesson call' });

const connectedCall = (): UseLessonCallResult => ({
    state: { status: 'connected' },
    remoteStream: Object.assign(new EventTarget(), {
        getVideoTracks: () => [Object.assign(new EventTarget(), { readyState: 'live', enabled: true })],
        getAudioTracks: () => [],
    }) as unknown as MediaStream,
    relay: false,
    teacherInCall: true,
    remoteMuted: null,
    remoteCameraOff: null,
    start: vi.fn(),
    join: vi.fn(),
    leave: vi.fn(),
    end: vi.fn(),
    setLocalStream: vi.fn(),
    setMediaState: vi.fn(),
});

beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise(() => undefined) } });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return DOMRect.fromRect({ width: parseFloat(this.style.width) || 1440, height: 900 });
    });
});

afterEach(() => {
    cleanup();
    useViewerStore.getState().setStandMode(false);
    window.localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('collapse turns the window into the pill and clears the right inset, then expand restores the dock', async () => {
    const mic = { kind: 'audio', enabled: true, stop: vi.fn() };
    const stream = { getTracks: () => [mic] };
    const call = connectedCall();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    render(<CallWindow call={call} role="teacher" remoteName="Ana Lopez" remoteCameraOff />);
    await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledWith(stream));
    const region = windowRegion();
    expect(inset()).toBe('336px');
    click('Collapse call window');
    expect(region).not.toBeVisible();
    expect(inset()).toBe('');
    expect(within(pill()).getByText('Ana')).toBeVisible();
    expect(within(pill()).getByText('AL')).toBeVisible();
    click('Mute');
    expect(mic.enabled).toBe(false);
    expect(within(pill()).getByRole('button', { name: 'Unmute' })).toBeVisible();
    click('Expand call window');
    expect(windowRegion()).toBeVisible();
    expect(inset()).toBe('336px');
    expect(within(region).getByRole('button', { name: 'Unmute' })).toBeVisible();
});

it('expand restores the previous floating placement and size', () => {
    render(<CallWindow call={connectedCall()} role="student" remoteName="Clara" />);
    const handle = screen.getByRole('button', { name: 'Call window, docked' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    const position = { left: '1088px', top: '32px', width: '304px' };
    expect(windowRegion()).toHaveStyle(position);
    click('Collapse call window');
    click('Expand call window');
    expect(windowRegion()).toHaveStyle(position);
    expect(inset()).toBe('');
});

it('counts from connection even while expanded and keeps time through reconnection', () => {
    vi.useFakeTimers();
    const call = connectedCall();
    const view = (status: 'ringing' | 'connected' | 'reconnecting') => (
        <CallWindow role="teacher" remoteName="Ana Lopez" call={{ ...call, state: { status } }} />
    );
    const { rerender } = render(view('ringing'));
    click('Collapse call window');
    expect(within(pill()).getByText('Ringing')).toBeVisible();
    act(() => vi.advanceTimersByTime(5000));
    click('Expand call window');
    rerender(view('connected'));
    act(() => vi.advanceTimersByTime(62000));
    click('Collapse call window');
    expect(pill()).toHaveTextContent('1:02');
    rerender(view('reconnecting'));
    act(() => vi.advanceTimersByTime(1000));
    expect(pill()).toHaveTextContent('1:03');
});

it('keeps one unmuted remote video attached across collapse, expand and stand mode', () => {
    const call = connectedCall();
    render(
        <>
            <CallWindow call={call} role="student" remoteName="Clara" />
            <div ref={setStandTarget} data-stand-mode />
        </>,
    );
    const remote = windowRegion().querySelector('video')!;
    const checkAudio = () => {
        expect(remote).toBeInTheDocument();
        expect(remote.srcObject).toBe(call.remoteStream);
        expect([...document.querySelectorAll('video')].filter((video) => !video.muted)).toEqual([remote]);
    };
    click('Collapse call window');
    expect(pill().querySelector('video')?.muted).toBe(true);
    checkAudio();
    click('Expand call window');
    checkAudio();
    act(() => useViewerStore.getState().setStandMode(true));
    expect(pill().querySelector('video')?.muted).toBe(true);
    checkAudio();
    click('Expand call window');
    expect(screen.getByRole('dialog', { name: 'Lesson call video' }).querySelector('video')?.muted).toBe(true);
    checkAudio();
    act(() => useViewerStore.getState().setStandMode(false));
    checkAudio();
});
