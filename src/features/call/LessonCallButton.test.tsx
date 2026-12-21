import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IDLE_LESSON_CALL_CONTEXT, LessonCallContext } from '@/features/call/lessonCallContext';
import type { CallState } from '@/features/call/peerConnection';
import type { EffectiveTier, Entitlements } from '@/types/database';

import { CallStartedNotice } from './CallStartedNotice';
import { LessonCallButton } from './LessonCallButton';
import { useLessonCallEntry, type LessonCallEntryOptions } from './useLessonCallEntry';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const plan = vi.hoisted(() => ({ entitlements: null as Entitlements | null, askedFor: [] as (string | null)[] }));
const call = {
    state: { status: 'idle' } as CallState,
    teacherInCall: false,
    start: vi.fn(),
    join: vi.fn(),
    end: vi.fn(),
};

vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/features/billing/useEntitlements', () => ({
    useEntitlements: (userId: string | null) => {
        plan.askedFor.push(userId);
        return { entitlements: userId ? plan.entitlements : null };
    },
}));

const onPlan = (tier: EffectiveTier, source: Entitlements['source'] = 'subscription') => {
    plan.entitlements = { user_id: 'teacher-1', tier, source } as Entitlements;
};

const OWNER: LessonCallEntryOptions = { userId: 'teacher-1', owner: true, rosterId: 'roster-1' };
const STUDENT: LessonCallEntryOptions = { userId: 'student-1', owner: false, rosterId: null };

const Header = (props: LessonCallEntryOptions) => (
    <LessonCallContext.Provider
        value={{
            ...IDLE_LESSON_CALL_CONTEXT,
            ...call,
            call: { ...IDLE_LESSON_CALL_CONTEXT.call, state: call.state, teacherInCall: call.teacherInCall },
        }}
    >
        <HeaderActions {...props} />
    </LessonCallContext.Provider>
);

const HeaderActions = (props: LessonCallEntryOptions) => {
    const entry = useLessonCallEntry(props);
    return (
        <>
            <LessonCallButton entry={entry} studentName="Ana Lopez" />
            <CallStartedNotice entry={entry} teacherName="Ana Silva" />
        </>
    );
};

beforeEach(() => {
    flags.lessonCall = true;
    plan.entitlements = null;
    plan.askedFor = [];
    call.state = { status: 'idle' };
    call.teacherInCall = false;
    vi.clearAllMocks();
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe('LessonCallButton for the score owner', () => {
    it.each<EffectiveTier>(['free', 'personal'])('shows no Lesson call on the %s plan and opens no call', (tier) => {
        onPlan(tier);
        render(<Header {...OWNER} />);

        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(call.start).not.toHaveBeenCalled();
    });

    it('shows Lesson call on an Academy seat and calls the student from the sheet', async () => {
        const stream = { getTracks: () => [], getVideoTracks: () => [], getAudioTracks: () => [] };
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
        onPlan('academy', 'studio_member');
        render(<Header {...OWNER} />);

        fireEvent.click(screen.getByRole('button', { name: 'Lesson call' }));
        await userEvent.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        const primary = screen.getByRole('button', { name: 'Call Ana' });
        await waitFor(() => expect(primary).toHaveFocus());
        expect(call.start).not.toHaveBeenCalled();
        await userEvent.click(primary);

        expect(call.start).toHaveBeenCalledExactlyOnceWith('roster-1', stream);
    });

    it('lets a Teacher end a connected call even on a score without a student copy', async () => {
        onPlan('teacher');
        const { rerender } = render(<Header {...OWNER} />);
        expect(screen.getByRole('button', { name: 'Lesson call' })).toBeInTheDocument();

        call.state = { status: 'connected' };
        rerender(<Header {...OWNER} rosterId={null} />);
        fireEvent.click(screen.getByRole('button', { name: 'In call · 2' }));
        fireEvent.click(await screen.findByRole('button', { name: 'End call' }));
        expect(call.end).toHaveBeenCalledTimes(1);
        expect(call.start).not.toHaveBeenCalled();
    });

    it('renders nothing and reads no plan with lesson calls off', () => {
        flags.lessonCall = false;
        call.state = { status: 'connected' };
        onPlan('teacher');
        const { container } = render(<Header {...OWNER} />);

        expect(container).toBeEmptyDOMElement();
        expect(plan.askedFor).toEqual([null]);
        expect(call.start).not.toHaveBeenCalled();
        expect(call.end).not.toHaveBeenCalled();
    });
});

describe('LessonCallButton for the student', () => {
    it.each([
        { viewer: 'an edit-link guest', userId: 'guest-1', registered: false },
        { viewer: 'a signed-out viewer', userId: null },
    ])('never offers a call to $viewer, even with stale presence', ({ userId, registered }) => {
        call.teacherInCall = true;
        const { container } = render(<Header {...STUDENT} userId={userId} registered={registered} />);

        expect(container).toBeEmptyDOMElement();
        expect(plan.askedFor).toEqual([null]);
        expect(call.join).not.toHaveBeenCalled();
    });

    it('shows nothing for another member whose own channel has no teacher in call', () => {
        const { container } = render(<Header {...STUDENT} userId="other-member" />);

        expect(container).toBeEmptyDOMElement();
        expect(call.join).not.toHaveBeenCalled();
    });

    it('shows Join call and the notice from the start to the end of the teacher’s call', async () => {
        const { container, rerender } = render(<Header {...STUDENT} />);
        expect(container).toBeEmptyDOMElement();

        call.teacherInCall = true;
        rerender(<Header {...STUDENT} />);
        expect(screen.getByText('Ana started a lesson call')).toBeInTheDocument();
        const joins = screen.getAllByRole('button', { name: 'Join call' });
        expect(joins).toHaveLength(2);
        fireEvent.click(joins[0]!);
        const sheet = await screen.findByRole('dialog', { name: "Join your teacher's call" });
        expect(call.join).not.toHaveBeenCalled();

        call.teacherInCall = false;
        rerender(<Header {...STUDENT} />);
        expect(sheet).not.toBeInTheDocument();
        expect(container).toBeEmptyDOMElement();
    });

    it('drops Join call and the notice once the student is in the call', () => {
        call.teacherInCall = true;
        call.state = { status: 'connecting' };
        const { container } = render(<Header {...STUDENT} />);

        expect(container).toBeEmptyDOMElement();
    });
});
