import type { Session } from '@supabase/supabase-js';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RequireGuest, RequireRegistered, RequireStudent } from '@/features/auth/AuthGates';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';

const useSession = vi.fn();
const standalone = vi.hoisted(() => ({ value: false }));

// Partial mock: isRegisteredSession and userTypeOf ARE the rules under test, so
// only the hook that reaches Supabase is replaced.
vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => useSession(),
}));

vi.mock('@/features/install/installSurface', () => ({
    isStandaloneDisplay: () => standalone.value,
}));

/** Only the fields the gates read — the rest of Session is never touched. */
const sessionOf = ({ anonymous = false, userType }: { anonymous?: boolean; userType?: string } = {}): Session =>
    ({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        token_type: 'bearer',
        user: {
            id: 'user-1',
            is_anonymous: anonymous,
            app_metadata: userType ? { user_type: userType } : {},
            user_metadata: {},
        },
    }) as unknown as Session;

const settled = (session: Session | null): SessionState => ({ session, loading: false, lastEvent: null });

const Landmark = ({ label }: { label: string }) => <p>{label}</p>;

const StudentLogin = () => <Landmark label={`student login${useLocation().search}`} />;

const renderGate = (gate: ReactNode, entry = '/gated') =>
    render(
        <MemoryRouter initialEntries={[entry]}>
            <Routes>
                <Route path="/gated" element={gate} />
                <Route path="/" element={<Landmark label="landing" />} />
                <Route path="/login" element={<Landmark label="login" />} />
                <Route path="/library" element={<Landmark label="library" />} />
                <Route path="/assignments" element={<Landmark label="assignments" />} />
                <Route path="/student" element={<StudentLogin />} />
            </Routes>
        </MemoryRouter>,
    );

const registeredGate = (fallback?: string) => (
    <RequireRegistered fallback={fallback}>
        {(session) => <Landmark label={`teacher ${session.user.id}`} />}
    </RequireRegistered>
);

const studentGate = () => (
    <RequireStudent>{(session) => <Landmark label={`student ${session.user.id}`} />}</RequireStudent>
);

beforeEach(() => {
    vi.clearAllMocks();
    standalone.value = false;
    useSession.mockReturnValue(settled(null));
});

afterEach(() => {
    cleanup();
});

describe('RequireRegistered', () => {
    it('hands the session to its children for a registered teacher', () => {
        useSession.mockReturnValue(settled(sessionOf()));
        renderGate(registeredGate());
        expect(screen.getByText('teacher user-1')).toBeInTheDocument();
    });

    it('waits for bootstrap rather than bouncing a signed-in teacher to the fallback', () => {
        useSession.mockReturnValue({ session: null, loading: true, lastEvent: null });
        renderGate(registeredGate());
        expect(screen.getByText('Loading…')).toBeInTheDocument();
        expect(screen.queryByText('landing')).not.toBeInTheDocument();
    });

    it('redirects an anonymous session to the fallback', () => {
        useSession.mockReturnValue(settled(sessionOf({ anonymous: true })));
        renderGate(registeredGate('/'));
        expect(screen.getByText('landing')).toBeInTheDocument();
        expect(screen.queryByText('teacher user-1')).not.toBeInTheDocument();
    });

    it('sends a standalone guest to login, not the marketing landing', () => {
        standalone.value = true;
        renderGate(registeredGate());
        expect(screen.getByText('login')).toBeInTheDocument();
        expect(screen.queryByText('landing')).not.toBeInTheDocument();
    });

    it('sends a provisioned student to their assignments, not the teacher chrome', () => {
        useSession.mockReturnValue(settled(sessionOf({ userType: 'student' })));
        renderGate(registeredGate());
        expect(screen.getByText('assignments')).toBeInTheDocument();
        expect(screen.queryByText('teacher user-1')).not.toBeInTheDocument();
    });
});

describe('RequireStudent', () => {
    it('hands the session to its children for a provisioned student', () => {
        useSession.mockReturnValue(settled(sessionOf({ userType: 'student' })));
        renderGate(studentGate());
        expect(screen.getByText('student user-1')).toBeInTheDocument();
    });

    it('sends a teacher back to the library', () => {
        useSession.mockReturnValue(settled(sessionOf()));
        renderGate(studentGate());
        expect(screen.getByText('library')).toBeInTheDocument();
        expect(screen.queryByText('student user-1')).not.toBeInTheDocument();
    });

    it('sends a signed-out visitor to the code-entry page', () => {
        renderGate(studentGate());
        expect(screen.getByText('student login')).toBeInTheDocument();
        expect(screen.queryByText('student user-1')).not.toBeInTheDocument();
    });

    it('keeps the call join link through student sign-in', () => {
        renderGate(studentGate(), '/gated?call=join');
        expect(screen.getByText('student login?call=join')).toBeInTheDocument();
    });
});

describe('an expired session still being refreshed', () => {
    beforeEach(() => {
        vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1:54321');
        vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-for-tests');
    });
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('paints a teacher and a student at once', () => {
        useSession.mockReturnValue({ ...settled(sessionOf()), loading: true });
        renderGate(registeredGate());
        expect(screen.getByText('teacher user-1')).toBeInTheDocument();
        cleanup();
        useSession.mockReturnValue({ ...settled(sessionOf({ userType: 'student' })), loading: true });
        renderGate(studentGate());
        expect(screen.getByText('student user-1')).toBeInTheDocument();
    });

    it('does not leave a sign-in page for it until the refresh has answered', () => {
        useSession.mockReturnValue({ ...settled(sessionOf()), loading: true });
        const gate = <RequireGuest next="/gift">sign-in form</RequireGuest>;
        renderGate(gate);
        expect(screen.getByText('Loading…')).toBeInTheDocument();
        cleanup();
        useSession.mockReturnValue(settled(null));
        renderGate(gate);
        expect(screen.getByText('sign-in form')).toBeInTheDocument();
    });
});
