import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import * as session from '@/features/auth/session';
import { IDLE_LESSON_CALL_CONTEXT, useLessonCallContext } from '@/features/call/lessonCallContext';
import type * as Features from '@/lib/features';
import * as supabase from '@/lib/supabase';

vi.mock('@/lib/features', async (importOriginal) => {
    const { features } = await importOriginal<typeof Features>();
    return { features: { ...features, lessonCall: true } };
});
vi.mock('@/features/student/AssignmentsPage', () => ({
    AssignmentsPage: () => (
        <p>{useLessonCallContext() === IDLE_LESSON_CALL_CONTEXT ? 'No provider' : 'Calls enabled'}</p>
    ),
}));

describe('App', () => {
    beforeEach(() => {
        // Force local-only mode so the smoke test is deterministic regardless
        // of .env contents (no network, no auth loading states).
        vi.stubEnv('VITE_SUPABASE_URL', '');
        vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');
    });

    afterEach(() => {
        vi.restoreAllMocks();
        window.history.replaceState(null, '', '/');
        vi.unstubAllEnvs();
    });

    it('renders the landing page on /', async () => {
        render(<App />);
        // The storefront is a lazy route: it arrives after the shell bundle.
        expect(await screen.findByText('Annotate scores on this device')).toBeInTheDocument();
        expect(screen.getAllByText('Cleffy').length).toBeGreaterThan(0);
        expect(screen.getByText('Open a score')).toBeInTheDocument();
    });

    it('provides lesson calls to the assignments route when enabled', async () => {
        vi.spyOn(supabase, 'isSupabaseConfigured').mockReturnValue(true);
        vi.spyOn(session, 'useSession').mockReturnValue({ session: null, loading: false, lastEvent: null });
        window.history.replaceState(null, '', '/assignments');
        render(<App />);
        expect(await screen.findByText('Calls enabled')).toBeInTheDocument();
    });

    it('mounts Vercel Web Analytics', () => {
        render(<App />);
        expect(document.head.querySelector('script[data-sdkn="@vercel/analytics/react"]')).not.toBeNull();
    });
});
