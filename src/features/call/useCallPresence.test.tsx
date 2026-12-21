import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useCallPresence } from './useCallPresence';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const getSupabase = vi.hoisted(() => vi.fn());
const fetchDocument = vi.hoisted(() => vi.fn());
vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/lib/supabase', () => ({ getSupabase }));
vi.mock('@/features/library/documentsService', () => ({ fetchDocument }));

const idle = { teacherInCall: false, studentInCall: false, peers: [] };
const teacher = { userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false };
const student = { ...teacher, userId: 'student', role: 'student' };
const open = (epoch: number) => ({ data: { status: 'open', epoch }, error: null });

class Channel {
    sync!: () => void;
    status!: (status: string) => void;
    track = vi.fn(async () => 'ok');
    presenceState = vi.fn();

    on(type: string, filter: { event?: string }, callback: () => void) {
        if (type === 'presence' && filter.event === 'sync') this.sync = callback;
        return this;
    }

    subscribe(callback: (status: string) => void) {
        this.status = callback;
        return this;
    }

    publish(state: Record<string, unknown[]>) {
        this.presenceState.mockReturnValue(state);
        act(() => this.sync());
    }
}

function setup(userId = 'student') {
    const unsubscribe = vi.fn();
    const auth = { onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe } } }) };
    const rpc = vi.fn().mockResolvedValue(open(0));
    const channel = vi.fn(() => new Channel());
    const removeChannel = vi.fn(async () => 'ok');
    getSupabase.mockReturnValue({ auth, rpc, channel, removeChannel });
    const view = renderHook((id) => useCallPresence('score', id), { initialProps: 'student' as string | null });
    const identify = async (id: string | null) => {
        await act(async () => {
            auth.onAuthStateChange.mock.lastCall![0](id ? 'INITIAL_SESSION' : 'SIGNED_OUT', id && { user: { id } });
        });
    };
    return { ...view, rpc, channel, removeChannel, unsubscribe, identify, start: () => identify(userId) };
}

beforeEach(() => {
    vi.useFakeTimers();
    flags.lessonCall = true;
    getSupabase.mockReset();
    fetchDocument.mockReset().mockResolvedValue({ owner_id: 'owner' });
});

afterEach(() => vi.useRealTimers());

it('reports teacherInCall only while the owner is in the call, independently of the student', async () => {
    const { result, start, channel } = setup();
    expect(result.current).toEqual(idle);
    await start();
    const first = channel.mock.results[0]!.value;
    first.status('SUBSCRIBED');
    expect(first.track).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'student', role: 'student', inCall: false }),
    );

    const away = { ...teacher, inCall: false };
    first.publish({ owner: [away], student: [student] });
    expect(result.current).toEqual({ teacherInCall: false, studentInCall: true, peers: [away, student] });
    first.publish({ owner: [away, teacher] });
    expect(result.current).toEqual({ teacherInCall: true, studentInCall: false, peers: [away, teacher] });
    first.publish({ owner: [away] });
    expect(result.current.teacherInCall).toBe(false);
    first.publish({ student: [{ ...student, role: 'teacher' }] });
    expect(result.current).toEqual(idle);
});

it('clears stale peers on CLOSED and rejoins the rotated generation', async () => {
    const { start, result, rpc, channel, removeChannel } = setup('owner');
    await start();
    expect(channel).toHaveBeenCalledWith('call:score:0:student', expect.anything());
    const first = channel.mock.results[0]!.value;
    first.status('SUBSCRIBED');
    expect(first.track).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'owner', role: 'teacher', inCall: false }),
    );
    first.publish({ owner: [teacher] });
    expect(result.current.teacherInCall).toBe(true);

    rpc.mockResolvedValue(open(1));
    await act(async () => first.status('CLOSED'));
    expect(removeChannel).toHaveBeenCalledWith(first);
    expect(result.current).toEqual(idle);
    await act(() => vi.runAllTimersAsync());
    expect(channel).toHaveBeenLastCalledWith('call:score:1:student', expect.anything());
    const next = channel.mock.results[1]!.value;
    next.status('SUBSCRIBED');
    next.publish({ owner: [teacher] });
    expect(result.current.teacherInCall).toBe(true);
});

it('recovers when the first score lookup loses connection before joining', async () => {
    fetchDocument.mockRejectedValueOnce(new Error('Could not load document: Failed to fetch'));
    const { start, channel } = setup();
    await start();
    expect(channel).not.toHaveBeenCalled();
    await act(() => vi.runAllTimersAsync());
    expect(channel).toHaveBeenCalledWith('call:score:0:student', expect.anything());
});

it('cancels a pending score retry when the student is cleared', async () => {
    fetchDocument.mockRejectedValueOnce(new Error('Too many requests'));
    const { start, channel, rerender } = setup();
    await start();
    rerender(null);
    await act(() => vi.runAllTimersAsync());
    expect(fetchDocument).toHaveBeenCalledOnce();
    expect(channel).not.toHaveBeenCalled();
});

it('leaves on a student change or sign-out and ignores late owner reads', async () => {
    const { start, rerender, result, channel, identify, removeChannel, unmount, unsubscribe } = setup('owner');
    await start();
    const first = channel.mock.results[0]!.value;
    first.publish({ owner: [teacher] });
    const pending = Promise.withResolvers<{ owner_id: string }>();
    fetchDocument.mockReturnValueOnce(pending.promise);
    rerender('second');
    expect(result.current).toEqual(idle);
    expect(removeChannel).toHaveBeenCalledWith(first);
    await identify(null);
    await act(async () => pending.resolve({ owner_id: 'owner' }));
    expect(channel).toHaveBeenCalledTimes(1);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
});

it('waits for the current account when a cleared selection is reopened', async () => {
    const { start, rerender, channel } = setup('owner');
    await start();
    rerender(null);
    rerender('second');
    await act(() => vi.runAllTimersAsync());
    expect(channel).toHaveBeenCalledTimes(1);
    await start();
    expect(channel).toHaveBeenLastCalledWith('call:score:0:second', expect.anything());
});

it('does not open another student’s topic', async () => {
    const { start, channel, result } = setup('other');
    await start();
    expect(channel).not.toHaveBeenCalled();
    expect(result.current).toEqual(idle);
});

it('does no Supabase work with lessonCall off, even when the selected student changes', async () => {
    flags.lessonCall = false;
    const { result, rerender, channel, rpc } = setup();
    rerender('second');
    await act(() => vi.runAllTimersAsync());
    expect(result.current).toEqual(idle);
    expect(getSupabase).not.toHaveBeenCalled();
    expect(fetchDocument).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(channel).not.toHaveBeenCalled();
});
