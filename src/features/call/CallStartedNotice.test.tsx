import type { Session } from '@supabase/supabase-js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as sessionModule from '@/features/auth/session';
import { LessonCallContext, type LessonCallContextValue } from '@/features/call/lessonCallContext';
import type { CallState } from '@/features/call/peerConnection';
import { IDLE_FOLLOW } from '@/features/call/useFollowTeacher';
import type * as lessonCallModule from '@/features/call/useLessonCall';
import type * as supabaseModule from '@/lib/supabase';

import { CallStartedNotice } from './CallStartedNotice';

const auth = vi.hoisted(() => ({ session: null as Session | null, configured: true }));
const callState = vi.hoisted(() => ({ teacherInCall: false, state: { status: 'idle' } as CallState }));

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => {
        if (!auth.configured) throw new Error('Supabase is not configured');
        return { session: auth.session, loading: false, lastEvent: null };
    },
}));

vi.mock('@/features/call/useLessonCall', async (importOriginal) => {
    const actual = await importOriginal<typeof lessonCallModule>();
    return {
        ...actual,
        useLessonCallSession: () => ({
            call: {
                state: callState.state,
                teacherInCall: callState.teacherInCall,
                remoteMuted: null,
                remoteCameraOff: null,
                remoteStream: null,
                relay: false,
                start: vi.fn(),
                join: vi.fn(),
                leave: vi.fn(),
                end: vi.fn(),
                setLocalStream: vi.fn(),
                setMediaState: vi.fn(),
            },
            rosterId: null,
            remoteName: 'Ana Silva',
            isRunning: () => false,
            hasPendingStart: () => false,
            requestStart: vi.fn(),
        }),
    };
});

vi.mock('@/lib/features', () => ({ features: { lessonCall: true } }));
vi.mock('@/lib/supabase', async (importOriginal) => ({
    ...(await importOriginal<typeof supabaseModule>()),
    isSupabaseConfigured: () => auth.configured,
}));

const { LessonCallProvider } = await import('./LessonCallProvider');

const sessionAs = (userType: 'student' | null) =>
    ({
        access_token: 'token',
        user: {
            id: 'user-1',
            is_anonymous: false,
            app_metadata: userType ? { user_type: userType } : {},
            user_metadata: {},
        },
    }) as unknown as Session;

const Page = ({ route }: { route: string }) => (
    <main>
        <h1>{route}</h1>
        <CallStartedNotice />
    </main>
);

beforeEach(() => {
    auth.session = sessionAs('student');
    auth.configured = true;
    callState.teacherInCall = false;
    callState.state = { status: 'idle' };
});

afterEach(cleanup);

describe('CallStartedNotice', () => {
    it('invites a signed-in student while their teacher is in a call and opens the pre-join sheet', async () => {
        const { rerender, container } = render(
            <LessonCallProvider>
                <Page route="/assignments" />
            </LessonCallProvider>,
            { wrapper: MemoryRouter },
        );
        expect(screen.queryByRole('status')).not.toBeInTheDocument();

        callState.teacherInCall = true;
        rerender(
            <LessonCallProvider>
                <Page route="/assignments" />
            </LessonCallProvider>,
        );
        expect(screen.getByRole('status')).toHaveTextContent('Ana started a lesson call');
        expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Join call' }));
        expect(await screen.findByRole('dialog', { name: "Join Ana's call" })).toBeInTheDocument();

        callState.teacherInCall = false;
        rerender(
            <LessonCallProvider>
                <Page route="/assignments" />
            </LessonCallProvider>,
        );
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('keeps Later across route changes until the teacher starts a new call', () => {
        callState.teacherInCall = true;
        const { rerender } = render(
            <LessonCallProvider>
                <Page route="/assignments" />
            </LessonCallProvider>,
            { wrapper: MemoryRouter },
        );
        act(() => fireEvent.click(screen.getByRole('button', { name: 'Later' })));
        expect(screen.queryByText('Ana started a lesson call')).not.toBeInTheDocument();

        rerender(
            <LessonCallProvider>
                <Page route="/scores/doc-1" />
            </LessonCallProvider>,
        );
        expect(screen.getByRole('heading', { name: '/scores/doc-1' })).toBeInTheDocument();
        expect(screen.queryByText('Ana started a lesson call')).not.toBeInTheDocument();

        callState.teacherInCall = false;
        rerender(
            <LessonCallProvider>
                <Page route="/scores/doc-1" />
            </LessonCallProvider>,
        );
        callState.teacherInCall = true;
        rerender(
            <LessonCallProvider>
                <Page route="/scores/doc-1" />
            </LessonCallProvider>,
        );
        expect(screen.getByText('Ana started a lesson call')).toBeInTheDocument();
    });

    it.each<[string, () => void]>([
        ['a teacher', () => (auth.session = sessionAs(null))],
        ['a signed-out visitor', () => (auth.session = null)],
        ['a student already in the call', () => (callState.state = { status: 'connecting' })],
    ])('shows nothing to %s', (_, arrange) => {
        callState.teacherInCall = true;
        arrange();
        render(
            <LessonCallProvider>
                <Page route="/assignments" />
            </LessonCallProvider>,
            { wrapper: MemoryRouter },
        );

        expect(screen.queryByText('Ana started a lesson call')).not.toBeInTheDocument();
    });

    it('renders nothing, without reading the session, where Supabase is not configured', () => {
        auth.configured = false;
        callState.teacherInCall = true;
        render(
            <LessonCallProvider>
                <Page route="/doc/duet" />
            </LessonCallProvider>,
            { wrapper: MemoryRouter },
        );

        expect(screen.getByRole('heading', { name: '/doc/duet' })).toBeInTheDocument();
        expect(screen.queryByText(/started a lesson call/)).not.toBeInTheDocument();
    });

    it('uses Your teacher when the call has no teacher name', () => {
        const value: LessonCallContextValue = {
            state: { status: 'idle' },
            call: {
                state: { status: 'idle' },
                teacherInCall: true,
                remoteMuted: null,
                remoteCameraOff: null,
                remoteStream: null,
                relay: false,
                start: vi.fn(),
                join: vi.fn(),
                leave: vi.fn(),
                end: vi.fn(),
                setLocalStream: vi.fn(),
                setMediaState: vi.fn(),
            },
            role: 'student',
            rosterId: null,
            remoteName: '   ',
            start: vi.fn(),
            join: vi.fn(),
            leave: vi.fn(),
            end: vi.fn(),
            noticeDismissed: false,
            dismissNotice: vi.fn(),
            awaitingCall: false,
            reportViewing: vi.fn(),
            announceViewing: vi.fn(),
            follow: IDLE_FOLLOW,
        };
        render(
            <LessonCallContext.Provider value={value}>
                <CallStartedNotice />
            </LessonCallContext.Provider>,
            { wrapper: MemoryRouter },
        );

        expect(screen.getByText('Your teacher started a lesson call')).toBeInTheDocument();
    });
});
