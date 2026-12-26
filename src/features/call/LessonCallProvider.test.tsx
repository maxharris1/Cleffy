import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import type * as SessionModule from '@/features/auth/session';
import type { CallIceResult } from '@/features/call/callIceApi';
import { registerCallSurface } from '@/features/call/callSurface';
import type * as PeerConnectionModule from '@/features/call/peerConnection';
import type { CallPeerEngineOptions, CallPeerEngine as RealCallPeerEngine } from '@/features/call/peerConnection';
import { stubPeerConnections } from '@/test/stubPeerConnections';
import type { ManagedStudentRow } from '@/types/database';

import { CallStartedNotice } from './CallStartedNotice';
import { FollowNotice } from './FollowNotice';
import { useLessonCallContext, type LessonCallContextValue } from './lessonCallContext';
import { LessonCallProvider } from './LessonCallProvider';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const supabaseConfig = vi.hoisted(() => ({ configured: true }));
const getSupabase = vi.hoisted(() => vi.fn());
const findRosterStudent = vi.hoisted(() => vi.fn());
const listAssignmentsForStudent = vi.hoisted(() => vi.fn());
const fetchMyRosterProfile = vi.hoisted(() => vi.fn());
const fetchCallIce = vi.hoisted(() => vi.fn());
const sessionHook = vi.hoisted(() => ({
    useSession: vi.fn(),
}));
const engineSpyState = vi.hoisted(() => ({
    instances: [] as Array<{
        engine: RealCallPeerEngine;
        options: CallPeerEngineOptions;
        leave: ReturnType<typeof vi.fn>;
        start: ReturnType<typeof vi.fn>;
        setLocalStream: ReturnType<typeof vi.fn>;
    }>,
}));

vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/lib/supabase', () => ({
    getSupabase,
    isSupabaseConfigured: () => supabaseConfig.configured,
}));
vi.mock('@/features/auth/session', async (importOriginal) => {
    const actual = await importOriginal<typeof SessionModule>();
    return {
        ...actual,
        useSession: () => sessionHook.useSession(),
    };
});
vi.mock('@/features/roster/rosterService', () => ({ findRosterStudent, listAssignmentsForStudent }));
vi.mock('@/features/student/studentApi', () => ({ fetchMyRosterProfile }));
vi.mock('@/features/call/callIceApi', () => ({ fetchCallIce }));
vi.mock('./peerConnection', async (importOriginal) => {
    const actual = await importOriginal<typeof PeerConnectionModule>();
    class RecordingCallPeerEngine extends actual.CallPeerEngine {
        readonly leaveSpy = vi.fn();
        readonly startSpy = vi.fn();
        readonly setLocalStreamSpy = vi.fn();

        constructor(options: CallPeerEngineOptions) {
            super(options);
            engineSpyState.instances.push({
                engine: this,
                options,
                leave: this.leaveSpy,
                start: this.startSpy,
                setLocalStream: this.setLocalStreamSpy,
            });
        }

        override leave(): void {
            this.leaveSpy();
            super.leave();
        }

        override setLocalStream(stream: MediaStream | null): Promise<void> {
            this.setLocalStreamSpy(stream);
            return super.setLocalStream(stream);
        }

        override start(options?: Parameters<RealCallPeerEngine['start']>[0]): Promise<void> {
            this.startSpy();
            return super.start(options);
        }
    }
    return { ...actual, CallPeerEngine: RecordingCallPeerEngine };
});

const makeRow = (id: string, displayName: string): ManagedStudentRow => ({
    id,
    teacher_id: 'owner',
    student_user_id: `student-${id}`,
    display_name: displayName,
    parent_email: null,
    auth_method: 'code',
    username: null,
    student_email: null,
    claimed_at: null,
    archived_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    country: null,
    age_attested_at: null,
    age_attested_min_age: null,
});

const teacherSession = (displayName?: string) => ({
    user: {
        id: 'owner',
        is_anonymous: false,
        app_metadata: {},
        user_metadata: displayName === undefined ? {} : { display_name: displayName },
    },
});

const studentSession = (id = 'student-roster-1') => ({
    user: {
        id,
        is_anonymous: false,
        app_metadata: { user_type: 'student' },
        user_metadata: {},
    },
});

class FakeChannel {
    sync?: () => void;
    broadcast?: (msg: { event: string; payload: unknown }) => void;
    status?: (status: string) => void;
    track = vi.fn(async () => 'ok');
    send = vi.fn(async () => 'ok');
    presenceState = vi.fn((): Record<string, unknown[]> => ({}));

    on(type: string, filter: { event?: string }, callback: (...args: unknown[]) => void) {
        if (type === 'presence' && filter.event === 'sync') {
            this.sync = callback as () => void;
        } else if (type === 'broadcast') {
            this.broadcast = callback as (msg: { event: string; payload: unknown }) => void;
        }
        return this;
    }

    subscribe(callback: (status: string) => void) {
        this.status = callback;
        return this;
    }

    publishPresence(state: Record<string, unknown[]>) {
        this.presenceState.mockReturnValue(state);
        act(() => this.sync?.());
    }
}

function setupSupabase(initialSession: ReturnType<typeof teacherSession> | ReturnType<typeof studentSession> | null) {
    let currentSession = initialSession;
    const listeners = new Set<(event: string, session: unknown) => void>();
    const auth = {
        onAuthStateChange: vi.fn((listener: (event: string, session: unknown) => void) => {
            listeners.add(listener);
            listener(currentSession ? 'INITIAL_SESSION' : 'SIGNED_OUT', currentSession);
            return {
                data: {
                    subscription: {
                        unsubscribe: () => {
                            listeners.delete(listener);
                        },
                    },
                },
            };
        }),
    };
    const channels: FakeChannel[] = [];
    const channel = vi.fn(() => {
        const fake = new FakeChannel();
        channels.push(fake);
        return fake;
    });
    const removeChannel = vi.fn(async () => 'ok');
    getSupabase.mockReturnValue({ auth, channel, removeChannel });
    sessionHook.useSession.mockImplementation(() => ({
        session: currentSession,
        loading: false,
        lastEvent: null,
    }));

    const setSession = async (next: typeof currentSession) => {
        currentSession = next;
        await act(async () => {
            for (const listener of listeners) {
                listener(next ? 'SIGNED_IN' : 'SIGNED_OUT', next);
            }
        });
    };

    return { auth, channel, channels, removeChannel, setSession };
}

beforeAll(async () => {
    await import('@/features/call/CallWindow');
});

let peers: ReturnType<typeof stubPeerConnections>;

beforeEach(() => {
    flags.lessonCall = true;
    supabaseConfig.configured = true;
    getSupabase.mockReset();
    findRosterStudent.mockReset();
    fetchMyRosterProfile.mockReset();
    fetchCallIce.mockReset().mockResolvedValue({
        ok: true,
        iceServers: [],
        ttlSeconds: 600,
        relay: false,
    } satisfies CallIceResult);
    sessionHook.useSession.mockReset();
    engineSpyState.instances.length = 0;
    peers = stubPeerConnections();
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('keeps the call across routes with one connected peer and one engine', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 320 }));
    const firstRow = Promise.withResolvers<ManagedStudentRow | null>();
    findRosterStudent.mockImplementation((id: string) =>
        id === 'roster-1' ? firstRow.promise : Promise.resolve(makeRow(id, 'Leo Park')),
    );
    const { channel, channels } = setupSupabase(teacherSession('Ms. Clara'));

    let latest!: LessonCallContextValue;
    const Page = ({ label }: { label: string }) => {
        latest = useLessonCallContext();
        const navigate = useNavigate();
        const location = useLocation();
        return (
            <div>
                <p data-testid="route">
                    {label}:{location.pathname}
                </p>
                <button type="button" onClick={() => navigate('/students/roster-1')}>
                    Go to student
                </button>
                <button type="button" onClick={() => navigate('/doc/score-1')}>
                    Go to score
                </button>
            </div>
        );
    };

    render(
        <MemoryRouter initialEntries={['/doc/score-1']}>
            <LessonCallProvider>
                <Routes>
                    <Route
                        path="/doc/:id"
                        element={
                            <main ref={registerCallSurface}>
                                <Page label="score" />
                            </main>
                        }
                    />
                    <Route path="/students/:studentId" element={<Page label="student" />} />
                </Routes>
            </LessonCallProvider>
        </MemoryRouter>,
    );

    expect(screen.getByTestId('route')).toHaveTextContent('score:/doc/score-1');
    expect(latest.state).toEqual({ status: 'idle' });
    expect(latest.rosterId).toBeNull();
    expect(latest.remoteName).toBeNull();
    expect(findRosterStudent).not.toHaveBeenCalled();

    let firstStart!: Promise<void>;
    act(() => {
        firstStart = latest.start('roster-1');
        void latest.start('roster-1');
        void latest.start('roster-2');
    });

    await waitFor(() => expect(findRosterStudent).toHaveBeenCalledTimes(1));
    expect(findRosterStudent).toHaveBeenCalledWith('roster-1');
    expect(engineSpyState.instances).toHaveLength(0);

    await act(async () => {
        firstRow.resolve(makeRow('roster-1', 'Ana Lopez'));
        await firstStart;
    });

    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything());
    expect(engineSpyState.instances).toHaveLength(1);
    expect(engineSpyState.instances[0]!.start).toHaveBeenCalledTimes(1);
    expect(latest.state).toEqual({ status: 'ringing' });
    expect(latest.rosterId).toBe('roster-1');
    expect(latest.remoteName).toBe('Ana Lopez');

    const lessonChannel = channels[0]!;
    lessonChannel.status?.('SUBSCRIBED');
    expect(lessonChannel.track).toHaveBeenCalledWith({
        userId: 'owner',
        role: 'teacher',
        inCall: true,
        muted: true,
        cameraOff: true,
        name: 'Ms. Clara',
    });

    const callWindow = await screen.findByLabelText('Lesson call');
    expect(callWindow.tagName).toBe('SECTION');

    await act(async () => {
        await latest.start('roster-2');
    });
    expect(findRosterStudent).toHaveBeenCalledTimes(1);
    expect(engineSpyState.instances).toHaveLength(1);
    expect(latest.rosterId).toBe('roster-1');

    await act(async () => {
        lessonChannel.broadcast?.({
            event: 'call:offer',
            payload: { from: 'student-roster-1', callId: 'lesson-1', sdp: 'v=0\r\n' },
        });
    });
    expect(lessonChannel.send).toHaveBeenCalledWith(expect.objectContaining({ event: 'call:answer' }));
    act(() => peers[0]!.connect());

    const expectConnected = () => {
        expect(latest.state.status).toBe('connected');
        expect(engineSpyState.instances).toHaveLength(1);
        expect(engineSpyState.instances[0]!.leave).not.toHaveBeenCalled();
        expect(peers).toHaveLength(1);
        expect(peers[0]!.close).not.toHaveBeenCalled();
        expect(lessonChannel.send).toHaveBeenCalledTimes(1);
        return screen.getByRole('region', { name: 'Lesson call' });
    };
    const dockWidth = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');
    const expectDocked = () => {
        const region = expectConnected();
        expect(screen.getByRole('main')).toContainElement(region);
        expect(region).toHaveClass('absolute', 'top-4', 'right-4');
        expect(dockWidth()).toBe('336px');
    };
    expectDocked();

    fireEvent.click(screen.getByText('Go to student'));
    expect(screen.getByTestId('route')).toHaveTextContent('student:/students/roster-1');
    const floating = expectConnected();
    expect(floating.parentElement).toBe(document.body);
    expect(floating).toHaveClass('fixed', 'right-6', 'bottom-6');
    expect(dockWidth()).toBe('');

    fireEvent.click(screen.getByText('Go to score'));
    expect(screen.getByTestId('route')).toHaveTextContent('score:/doc/score-1');
    expectDocked();

    act(() => latest.end());
    expect(latest.state).toEqual({ status: 'ended' });
    expect(screen.queryByLabelText('Lesson call')).not.toBeInTheDocument();

    let secondStart!: Promise<void>;
    act(() => {
        secondStart = latest.start('roster-2');
    });
    await act(async () => {
        await secondStart;
    });
    expect(findRosterStudent).toHaveBeenCalledWith('roster-2');
    expect(engineSpyState.instances).toHaveLength(2);
    expect(latest.rosterId).toBe('roster-2');
    expect(latest.remoteName).toBe('Leo Park');
    expect(latest.state).toEqual({ status: 'ringing' });
});

it('tells a student on /assignments that their teacher is calling', async () => {
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channel, channels } = setupSupabase(studentSession('student-roster-1'));

    let latest!: LessonCallContextValue;
    const Assignments = () => {
        latest = useLessonCallContext();
        return (
            <div data-testid="status">
                {latest.call.teacherInCall ? `calling:${latest.remoteName ?? 'Your teacher'}` : 'quiet'}
            </div>
        );
    };

    render(
        <MemoryRouter initialEntries={['/assignments']}>
            <LessonCallProvider>
                <Routes>
                    <Route path="/assignments" element={<Assignments />} />
                </Routes>
            </LessonCallProvider>
        </MemoryRouter>,
    );

    await waitFor(() => expect(channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything()));
    expect(fetchMyRosterProfile).toHaveBeenCalledTimes(1);
    expect(latest.rosterId).toBe('roster-1');
    expect(latest.call.teacherInCall).toBe(false);
    expect(latest.remoteName).toBeNull();
    expect(screen.getByTestId('status')).toHaveTextContent('quiet');

    const activeChannel = channels[0]!;
    activeChannel.status?.('SUBSCRIBED');
    activeChannel.publishPresence({
        owner: [{ userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false, name: 'Ms. Clara' }],
    });
    expect(latest.call.teacherInCall).toBe(true);
    expect(latest.remoteName).toBe('Ms. Clara');
    expect(screen.getByTestId('status')).toHaveTextContent('calling:Ms. Clara');

    activeChannel.publishPresence({
        owner: [
            {
                userId: 'owner',
                role: 'teacher',
                inCall: true,
                muted: false,
                cameraOff: false,
                name: 'clara@school.edu',
            },
        ],
    });
    expect(latest.call.teacherInCall).toBe(true);
    expect(latest.remoteName).toBeNull();
    expect(screen.getByTestId('status')).toHaveTextContent('calling:Your teacher');

    activeChannel.publishPresence({
        owner: [{ userId: 'owner', role: 'teacher', inCall: false, muted: true, cameraOff: true, name: 'Ms. Clara' }],
    });
    expect(latest.call.teacherInCall).toBe(false);
    expect(latest.remoteName).toBeNull();
    expect(screen.getByTestId('status')).toHaveTextContent('quiet');
});

const teacherPresence = (inCall: boolean) => ({
    owner: [{ userId: 'owner', role: 'teacher', inCall, muted: !inCall, cameraOff: !inCall, name: 'Ms. Clara' }],
});

const stubGrantedPreview = () => {
    const { stream, states } = preJoinStream();
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia, enumerateDevices: async () => [] },
        permissions: { query: vi.fn().mockResolvedValue({ state: 'granted' }) },
    });
    return { getUserMedia, states };
};

const renderJoinLink = (path = '/assignments?call=join') => {
    const Assignments = () => {
        const location = useLocation();
        return (
            <>
                <p data-testid="url">{location.pathname + location.search}</p>
                <CallStartedNotice />
            </>
        );
    };
    const tree = () => (
        <MemoryRouter initialEntries={[path]}>
            <LessonCallProvider>
                <Routes>
                    <Route path="/assignments" element={<Assignments />} />
                </Routes>
            </LessonCallProvider>
        </MemoryRouter>
    );
    const view = render(tree());
    return { rerender: () => view.rerender(tree()) };
};

it('opens the pre-join check from the join link once the teacher is in the call', async () => {
    const { getUserMedia } = stubGrantedPreview();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channel, channels } = setupSupabase(studentSession('student-roster-1'));
    renderJoinLink();

    await waitFor(() => expect(channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything()));
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent('/assignments?call=join');

    channels[0]!.status?.('SUBSCRIBED');
    channels[0]!.publishPresence(teacherPresence(true));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/);
    await screen.findByText('You · mirrored');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it('keeps the join link pending through a channel retry and opens the pre-join check on the first real sync', async () => {
    const { getUserMedia } = stubGrantedPreview();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    const maybeSingle = vi.fn(async () => ({
        data: { id: 'roster-1', teacher_id: 'owner', student_user_id: 'student-roster-1', archived_at: null },
        error: null,
    }));
    const rpc = vi.fn(async () => ({ data: false, error: null }));
    const supabase = getSupabase();
    getSupabase.mockReturnValue({
        ...supabase,
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }),
        rpc,
    });
    renderJoinLink();

    await waitFor(() => expect(channels).toHaveLength(1));
    await act(async () => channels[0]!.status?.('TIMED_OUT'));

    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent('/assignments?call=join');

    await waitFor(() => expect(channels).toHaveLength(2), { timeout: 2000 });
    expect(rpc).toHaveBeenCalledWith('student_access_revoked');
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent('/assignments?call=join');

    channels[1]!.status?.('SUBSCRIBED');
    channels[1]!.publishPresence(teacherPresence(true));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/);
    await screen.findByText('You · mirrored');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it('says No call right now after a channel retry once a real sync shows no call', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    const maybeSingle = vi.fn(async () => ({
        data: { id: 'roster-1', teacher_id: 'owner', student_user_id: 'student-roster-1', archived_at: null },
        error: null,
    }));
    const supabase = getSupabase();
    getSupabase.mockReturnValue({
        ...supabase,
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }),
        rpc: vi.fn(async () => ({ data: false, error: null })),
    });
    renderJoinLink();

    await waitFor(() => expect(channels).toHaveLength(1));
    await act(async () => channels[0]!.status?.('TIMED_OUT'));
    await waitFor(() => expect(channels).toHaveLength(2), { timeout: 2000 });
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();

    channels[1]!.status?.('SUBSCRIBED');
    channels[1]!.publishPresence({});

    expect(await screen.findByText('No call right now')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/));
});

it('says No call right now once presence shows no call, then offers Join call and Later for a later call', async () => {
    const { getUserMedia } = stubGrantedPreview();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    renderJoinLink();

    await waitFor(() => expect(channels).toHaveLength(1));
    channels[0]!.status?.('SUBSCRIBED');
    channels[0]!.publishPresence(teacherPresence(false));

    expect(await screen.findByText('No call right now')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/));

    channels[0]!.publishPresence(teacherPresence(true));

    expect(await screen.findByText('Ms. started a lesson call')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Join call' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument();
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
});

it('closes the join-link pre-join check and stops its preview when the teacher leaves the call', async () => {
    const { getUserMedia, states } = stubGrantedPreview();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    renderJoinLink();

    await waitFor(() => expect(channels).toHaveLength(1));
    channels[0]!.status?.('SUBSCRIBED');
    channels[0]!.publishPresence(teacherPresence(true));
    await screen.findByText('You · mirrored');
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    channels[0]!.publishPresence(teacherPresence(false));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(states()).toEqual(['ended', 'ended']);
});

it('closes the join-link pre-join check on sign-out and does not reopen it for the next student', async () => {
    const { getUserMedia, states } = stubGrantedPreview();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels, setSession } = setupSupabase(studentSession('student-roster-1'));
    const { rerender } = renderJoinLink();

    await waitFor(() => expect(channels).toHaveLength(1));
    channels[0]!.status?.('SUBSCRIBED');
    channels[0]!.publishPresence(teacherPresence(true));
    await screen.findByText('You · mirrored');

    await setSession(null);
    rerender();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(states()).toEqual(['ended', 'ended']);
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/);

    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-2', 'Leo Park'));
    await setSession(studentSession('student-roster-2'));
    rerender();
    await waitFor(() => expect(channels).toHaveLength(2));
    channels[1]!.status?.('SUBSCRIBED');
    channels[1]!.publishPresence({});

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it('shows no join-link notice to a student who opened /assignments without the link', async () => {
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channel } = setupSupabase(studentSession('student-roster-1'));

    render(
        <MemoryRouter initialEntries={['/assignments']}>
            <LessonCallProvider>
                <CallStartedNotice />
            </LessonCallProvider>
        </MemoryRouter>,
    );

    await waitFor(() => expect(channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything()));
    expect(screen.queryByText('No call right now')).not.toBeInTheDocument();
});

it.each(['feature-flag', 'supabase-unconfigured'] as const)(
    'renders children and touches no session, roster or channel when %s disables calls',
    (reason) => {
        if (reason === 'feature-flag') flags.lessonCall = false;
        else supabaseConfig.configured = false;

        let latest!: LessonCallContextValue;
        const Child = () => {
            latest = useLessonCallContext();
            return <p>Library content</p>;
        };

        render(
            <MemoryRouter initialEntries={['/library']}>
                <LessonCallProvider>
                    <Child />
                </LessonCallProvider>
            </MemoryRouter>,
        );

        expect(screen.getByText('Library content')).toBeInTheDocument();
        expect(latest.state).toEqual({ status: 'idle' });
        expect(latest.call.teacherInCall).toBe(false);
        expect(latest.rosterId).toBeNull();
        expect(latest.remoteName).toBeNull();
        expect(sessionHook.useSession).not.toHaveBeenCalled();
        expect(getSupabase).not.toHaveBeenCalled();
        expect(findRosterStudent).not.toHaveBeenCalled();
        expect(fetchMyRosterProfile).not.toHaveBeenCalled();
    },
);

it.each(['leave', 'end', 'sign-out', 'refused-row'] as const)(
    'clears a pending start request on %s',
    async (interrupt) => {
        const pendingRow = Promise.withResolvers<ManagedStudentRow | null>();
        findRosterStudent.mockImplementation((id: string) =>
            id === 'roster-1' ? pendingRow.promise : Promise.resolve(makeRow(id, 'Leo Park')),
        );
        const { setSession } = setupSupabase(teacherSession('Ms. Clara'));

        let latest!: LessonCallContextValue;
        const Reader = () => {
            latest = useLessonCallContext();
            return null;
        };

        const view = render(
            <MemoryRouter initialEntries={['/students/roster-1']}>
                <LessonCallProvider>
                    <Reader />
                </LessonCallProvider>
            </MemoryRouter>,
        );

        let startPromise!: Promise<void>;
        act(() => {
            startPromise = latest.start('roster-1');
        });
        await waitFor(() => expect(findRosterStudent).toHaveBeenCalledWith('roster-1'));

        if (interrupt === 'leave') {
            act(() => latest.leave());
            await act(async () => {
                pendingRow.resolve(makeRow('roster-1', 'Ana Lopez'));
                await startPromise;
            });
        } else if (interrupt === 'end') {
            act(() => latest.end());
            await act(async () => {
                pendingRow.resolve(makeRow('roster-1', 'Ana Lopez'));
                await startPromise;
            });
        } else if (interrupt === 'sign-out') {
            await setSession(null);
            view.rerender(
                <MemoryRouter initialEntries={['/students/roster-1']}>
                    <LessonCallProvider>
                        <Reader />
                    </LessonCallProvider>
                </MemoryRouter>,
            );
            await act(async () => {
                pendingRow.resolve(makeRow('roster-1', 'Ana Lopez'));
                await startPromise;
            });
        } else {
            await act(async () => {
                pendingRow.resolve(null);
                await startPromise;
            });
        }

        expect(engineSpyState.instances).toHaveLength(0);
        expect(latest.state).toEqual({ status: 'idle' });

        if (interrupt === 'refused-row') {
            let retryStart!: Promise<void>;
            act(() => {
                retryStart = latest.start('roster-2');
            });
            await act(async () => {
                await retryStart;
            });
            expect(engineSpyState.instances).toHaveLength(1);
            expect(latest.rosterId).toBe('roster-2');
            expect(latest.state).toEqual({ status: 'ringing' });
        }
    },
);

const fakeTrack = (kind: 'audio' | 'video'): MediaStreamTrack => {
    let readyState: MediaStreamTrackState = 'live';
    return {
        kind,
        enabled: true,
        muted: false,
        get readyState() {
            return readyState;
        },
        stop: vi.fn(() => {
            readyState = 'ended';
        }),
    } as unknown as MediaStreamTrack;
};

const preJoinStream = () => {
    const tracks = [fakeTrack('audio'), fakeTrack('video')];
    const stream = {
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
        getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    } as unknown as MediaStream;
    return { stream, states: () => tracks.map((track) => track.readyState) };
};

const stubCallWindowEnvironment = () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    onTestFinished(() => {
        Reflect.deleteProperty(navigator, 'mediaDevices');
    });
    return { getUserMedia };
};

const renderReader = () => {
    const ref: { current: LessonCallContextValue } = { current: undefined as unknown as LessonCallContextValue };
    const Reader = () => {
        ref.current = useLessonCallContext();
        return null;
    };
    render(
        <MemoryRouter initialEntries={['/students/roster-1']}>
            <LessonCallProvider>
                <Reader />
            </LessonCallProvider>
        </MemoryRouter>,
    );
    return ref;
};

it("hands the teacher's pre-join stream to the engine and call window across the seat change", async () => {
    const { getUserMedia } = stubCallWindowEnvironment();
    const row = Promise.withResolvers<ManagedStudentRow | null>();
    findRosterStudent.mockReturnValue(row.promise);
    setupSupabase(teacherSession('Ms. Clara'));
    const latest = renderReader();
    const { stream, states } = preJoinStream();

    let started!: Promise<void>;
    act(() => {
        started = latest.current.start('roster-1', stream);
    });
    await waitFor(() => expect(findRosterStudent).toHaveBeenCalledWith('roster-1'));
    expect(states()).toEqual(['live', 'live']);

    await act(async () => {
        row.resolve(makeRow('roster-1', 'Ana Lopez'));
        await started;
    });

    expect(latest.current.state).toEqual({ status: 'ringing' });
    expect(await screen.findByLabelText('Lesson call')).toBeInTheDocument();
    await waitFor(() => expect(engineSpyState.instances[0]!.setLocalStream).toHaveBeenCalledWith(stream));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states()).toEqual(['live', 'live']);

    act(() => latest.current.end());
    expect(screen.queryByLabelText('Lesson call')).not.toBeInTheDocument();
    expect(states()).toEqual(['ended', 'ended']);
});

it("hands the student's pre-join stream to the engine and call window on join", async () => {
    const { getUserMedia } = stubCallWindowEnvironment();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    const latest = renderReader();
    await waitFor(() => expect(channels).toHaveLength(1));
    channels[0]!.status?.('SUBSCRIBED');
    channels[0]!.publishPresence({
        owner: [{ userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false, name: 'Ms. Clara' }],
    });
    const { stream, states } = preJoinStream();

    await act(async () => {
        await latest.current.join(stream);
    });

    expect(latest.current.state.status).not.toBe('idle');
    expect(await screen.findByLabelText('Lesson call')).toBeInTheDocument();
    await waitFor(() => expect(engineSpyState.instances[0]!.setLocalStream).toHaveBeenCalledWith(stream));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states()).toEqual(['live', 'live']);

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(states()).toEqual(['ended', 'ended']);
});

it('names the teacher in the student window even if presence clears before the hangup', async () => {
    stubCallWindowEnvironment();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(studentSession());
    const latest = renderReader();
    await waitFor(() => expect(channels).toHaveLength(1));
    const channel = channels[0]!;
    channel.status?.('SUBSCRIBED');
    channel.publishPresence(teacherPresence(true));
    const { stream, states } = preJoinStream();
    const callId = '75a91348-648f-4d3f-b8e8-d564922da92c';
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(callId);
    await act(() => latest.current.join(stream));
    expect(await screen.findByRole('region', { name: 'Lesson call' })).toBeVisible();
    channel.publishPresence(teacherPresence(false));
    await act(async () =>
        channel.broadcast?.({
            event: 'call:hangup',
            payload: { from: 'owner', callId, reason: 'ended' },
        }),
    );
    expect(states()).toEqual(['ended', 'ended']);
    const callWindow = within(screen.getByRole('region', { name: 'Lesson call' }));
    expect(callWindow.getByRole('alert')).toHaveTextContent('Ms. Clara ended the call.');
    fireEvent.click(callWindow.getByRole('button'));
    expect(screen.queryByRole('region', { name: 'Lesson call' })).toBeNull();
});

it('shows the plan refusal after releasing the pre-join stream', async () => {
    stubCallWindowEnvironment();
    findRosterStudent.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    fetchCallIce.mockResolvedValue({ ok: false, reason: 'plan' });
    setupSupabase(teacherSession('Ms. Clara'));
    const latest = renderReader();
    const { stream, states } = preJoinStream();
    let started!: Promise<void>;
    act(() => {
        started = latest.current.start('roster-1', stream);
    });
    await waitFor(() => expect(findRosterStudent).toHaveBeenCalled());
    await act(() => started);
    expect(states()).toEqual(['ended', 'ended']);
    expect(await screen.findByRole('alert')).toHaveTextContent('Lesson calls come with the Teacher plan.');
});

it('restarts a dropped call with a fresh camera on Try again', async () => {
    const { getUserMedia } = stubCallWindowEnvironment();
    const fresh = preJoinStream();
    getUserMedia.mockResolvedValue(fresh.stream);
    findRosterStudent.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(teacherSession('Ms. Clara'));
    const latest = renderReader();
    const { stream, states } = preJoinStream();
    let started!: Promise<void>;
    act(() => {
        started = latest.current.start('roster-1', stream);
    });
    await waitFor(() => expect(peers).toHaveLength(1));
    await act(() => started);
    await act(async () => {
        channels[0]!.status?.('SUBSCRIBED');
        channels[0]!.broadcast?.({
            event: 'call:offer',
            payload: { from: 'student-roster-1', callId: 'lesson-1', sdp: 'v=0\r\n' },
        });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    act(() => peers[0]!.connect());
    act(() => {
        peers[0]!.iceConnectionState = 'failed';
        peers[0]!.oniceconnectionstatechange?.();
        vi.advanceTimersByTime(30_000);
    });
    expect(latest.current.state).toEqual({ status: 'failed', reason: 'connection' });
    expect(await screen.findByRole('alert')).toHaveTextContent('The call dropped.');
    expect(states()).toEqual(['ended', 'ended']);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    expect(latest.current.state).toEqual({ status: 'ringing' });
    expect(peers).toHaveLength(2);
    await waitFor(() => expect(engineSpyState.instances[0]!.setLocalStream).toHaveBeenLastCalledWith(fresh.stream));
    expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['refused-row', 'leave-before-ready', 'join-without-teacher'] as const)(
    'stops a handed-off stream the call never used (%s)',
    async (path) => {
        const row = Promise.withResolvers<ManagedStudentRow | null>();
        findRosterStudent.mockReturnValue(row.promise);
        fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
        setupSupabase(path === 'join-without-teacher' ? studentSession('student-roster-1') : teacherSession());
        const latest = renderReader();
        const { stream, states } = preJoinStream();

        if (path === 'join-without-teacher') {
            await act(async () => {
                await latest.current.join(stream);
            });
        } else {
            let started!: Promise<void>;
            act(() => {
                started = latest.current.start('roster-1', stream);
            });
            await waitFor(() => expect(findRosterStudent).toHaveBeenCalled());
            if (path === 'leave-before-ready') {
                act(() => latest.current.leave());
                expect(states()).toEqual(['ended', 'ended']);
            }
            await act(async () => {
                row.resolve(path === 'refused-row' ? null : makeRow('roster-1', 'Ana Lopez'));
                await started;
            });
        }

        expect(latest.current.state).toEqual({ status: 'idle' });
        expect(states()).toEqual(['ended', 'ended']);
    },
);

const viewingSends = (channel: { send: ReturnType<typeof vi.fn> }) =>
    channel.send.mock.calls
        .map(([message]) => message as { event: string; payload: unknown })
        .filter(({ event }) => event === 'call:viewing')
        .map(({ payload }) => payload);

const studentPresence = (inCall: boolean) => ({
    'student-roster-1': [{ userId: 'student-roster-1', role: 'student', inCall, muted: true, cameraOff: true }],
});

it('teacher announces the open score, re-sends when the student joins, and sends nothing without a running call', async () => {
    stubCallWindowEnvironment();
    findRosterStudent.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    const { channels } = setupSupabase(teacherSession('Ms. Clara'));
    const latest = renderReader();
    const viewing = { documentId: 'original-1', title: 'Clair de lune' };

    act(() => latest.current.reportViewing(viewing));
    act(() => {
        void latest.current.start('roster-1', preJoinStream().stream);
    });
    await waitFor(() => expect(channels).toHaveLength(1));
    const channel = channels[0]!;
    channel.status?.('SUBSCRIBED');
    await waitFor(() => expect(latest.current.state.status).toBe('ringing'));
    expect(viewingSends(channel)).toEqual([]);

    channel.publishPresence(studentPresence(true));
    await waitFor(() => expect(viewingSends(channel)).toEqual([{ from: 'owner', ...viewing }]));

    const onPage = { documentId: 'original-1', lessonPageId: 'page-1', title: 'Clair de lune' };
    act(() => latest.current.reportViewing(onPage));
    act(() => latest.current.reportViewing(null));
    await waitFor(() => expect(viewingSends(channel)).toHaveLength(3));
    expect(viewingSends(channel).slice(1)).toEqual([
        { from: 'owner', ...onPage },
        { from: 'owner', documentId: null },
    ]);

    channel.publishPresence(studentPresence(false));
    act(() => latest.current.reportViewing(viewing));
    expect(viewingSends(channel)).toHaveLength(3);
    channel.publishPresence(studentPresence(true));
    await waitFor(() => expect(viewingSends(channel)).toHaveLength(4));
    expect(viewingSends(channel)[3]).toEqual({ from: 'owner', ...viewing });

    act(() => latest.current.announceViewing());
    await waitFor(() => expect(viewingSends(channel)).toHaveLength(5));

    act(() => latest.current.end());
    act(() => latest.current.reportViewing(onPage));
    act(() => latest.current.announceViewing());
    expect(viewingSends(channel)).toHaveLength(5);
});

const renderStudentInCall = async () => {
    stubCallWindowEnvironment();
    fetchMyRosterProfile.mockResolvedValue(makeRow('roster-1', 'Ana Lopez'));
    listAssignmentsForStudent.mockResolvedValue([
        {
            assignment: { id: 'a-1', document_id: 'copy-1', student_user_id: 'student-roster-1' },
            documentTitle: 'Clair de lune',
            copyOf: 'original-1',
        },
        {
            assignment: { id: 'a-2', document_id: 'copy-2', student_user_id: 'student-roster-1' },
            documentTitle: 'Arabesque',
            copyOf: 'original-2',
        },
    ]);
    const { channels } = setupSupabase(studentSession('student-roster-1'));
    const ref: { current: LessonCallContextValue } = { current: undefined as unknown as LessonCallContextValue };
    const Page = () => {
        ref.current = useLessonCallContext();
        const location = useLocation();
        return (
            <>
                <p data-testid="url">{location.pathname}</p>
                <FollowNotice />
            </>
        );
    };
    render(
        <MemoryRouter initialEntries={['/assignments']}>
            <LessonCallProvider>
                <Routes>
                    <Route path="*" element={<Page />} />
                </Routes>
            </LessonCallProvider>
        </MemoryRouter>,
    );
    await waitFor(() => expect(channels).toHaveLength(1));
    const channel = channels[0]!;
    channel.status?.('SUBSCRIBED');
    channel.publishPresence(teacherPresence(true));
    await act(async () => {
        await ref.current.join(preJoinStream().stream);
    });
    await screen.findByLabelText('Lesson call');
    return { channel, ref };
};

const announce = (channel: FakeChannel, documentId: string, title: string) =>
    act(async () => {
        channel.broadcast?.({ event: 'call:viewing', payload: { from: 'owner', documentId, title } });
    });

const expectNoFollow = () => {
    expect(screen.queryByText(/is on$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/opened$/)).not.toBeInTheDocument();
};

it("prompts a student in the call to open their copy of the teacher's score and shows where the teacher is", async () => {
    const { channel, ref } = await renderStudentInCall();

    await act(async () => {
        channel.broadcast?.({
            event: 'call:viewing',
            payload: { from: 'owner', documentId: 'original-1', title: 'Clair de lune' },
        });
    });
    expect(await screen.findByText(/Ms\. Clara opened/)).toHaveTextContent('Ms. Clara opened Clair de lune');
    expect(screen.getByText(/Ms\. Clara is on/)).toHaveTextContent('Ms. Clara is on Clair de lune');
    expect(screen.getByTestId('url')).toHaveTextContent('/assignments');
    expect(listAssignmentsForStudent).toHaveBeenCalledWith('student-roster-1');

    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    expect(screen.getByTestId('url')).toHaveTextContent('/doc/copy-1');
    act(() => ref.current.reportViewing({ documentId: 'copy-1', title: 'Clair de lune' }));
    expect(screen.queryByText(/Ms\. Clara is on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Ms\. Clara opened/)).not.toBeInTheDocument();

    await act(async () => {
        channel.broadcast?.({ event: 'call:viewing', payload: { from: 'owner', documentId: 'not-mine', title: 'X' } });
        channel.broadcast?.({
            event: 'call:viewing',
            payload: { from: 'student-roster-1', documentId: 'original-1', title: 'Spoofed' },
        });
    });
    expect(screen.queryByText(/opened|is on/)).not.toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent('/doc/copy-1');
});

it('forgets where the teacher was when the student leaves and rejoins the call', async () => {
    const { channel, ref } = await renderStudentInCall();
    act(() => ref.current.reportViewing({ documentId: 'copy-2', title: 'Arabesque' }));
    await announce(channel, 'original-1', 'Clair de lune');
    expect(await screen.findByText(/Ms\. Clara is on/)).toHaveTextContent('Ms. Clara is on Clair de lune');

    act(() => ref.current.leave());
    await act(async () => {
        await ref.current.join(preJoinStream().stream);
    });
    await screen.findByLabelText('Lesson call');
    expectNoFollow();

    await announce(channel, 'copy-2', 'Arabesque');
    expectNoFollow();

    await announce(channel, 'original-1', 'Clair de lune');
    expect(await screen.findByText(/Ms\. Clara is on/)).toHaveTextContent('Ms. Clara is on Clair de lune');
    fireEvent.click(screen.getByRole('button', { name: 'Go there' }));
    expect(screen.getByTestId('url')).toHaveTextContent('/doc/copy-1');
});

it('forgets where the teacher was when the lesson channel drops, but not on a presence sync', async () => {
    const { channel } = await renderStudentInCall();
    await announce(channel, 'original-1', 'Clair de lune');
    expect(await screen.findByText(/Ms\. Clara is on/)).toBeInTheDocument();

    channel.publishPresence({ ...teacherPresence(true), ...studentPresence(true) });
    expect(screen.getByText(/Ms\. Clara is on/)).toHaveTextContent('Ms. Clara is on Clair de lune');

    await act(async () => channel.status?.('CHANNEL_ERROR'));
    expect(screen.getByLabelText('Lesson call')).toBeInTheDocument();
    expectNoFollow();
});
