import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallState } from '@/features/call/peerConnection';
import type { UseLessonCallOptions, UseLessonCallResult } from '@/features/call/useLessonCall';
import type { EffectiveTier, Entitlements } from '@/types/database';

import { LessonCallButton, LessonCallNotice } from './LessonCallButton';
import { useLessonCallEntry, type LessonCallEntryOptions } from './useLessonCallEntry';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const plan = vi.hoisted(() => ({ entitlements: null as Entitlements | null, askedFor: [] as (string | null)[] }));
const call = vi.hoisted(() => ({
    options: [] as UseLessonCallOptions[],
    state: { status: 'idle' } as CallState,
    teacherInCall: false,
    start: vi.fn(),
    join: vi.fn(),
    end: vi.fn(),
}));

vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/features/billing/useEntitlements', () => ({
    useEntitlements: (userId: string | null) => {
        plan.askedFor.push(userId);
        return { entitlements: userId ? plan.entitlements : null };
    },
}));
vi.mock('@/features/call/useLessonCall', () => ({
    useLessonCall: (options: UseLessonCallOptions): Partial<UseLessonCallResult> => {
        call.options.push(options);
        return {
            state: call.state,
            teacherInCall: call.teacherInCall,
            start: call.start,
            join: call.join,
            end: call.end,
        };
    },
}));

const onPlan = (tier: EffectiveTier, source: Entitlements['source'] = 'subscription') => {
    plan.entitlements = { user_id: 'teacher-1', tier, source } as Entitlements;
};

const OWNER: LessonCallEntryOptions = { scoreId: 'score-1', userId: 'teacher-1', owner: true, studentId: 'student-1' };
const STUDENT: LessonCallEntryOptions = { scoreId: 'score-1', userId: 'student-1', owner: false, studentId: null };

const Header = (props: LessonCallEntryOptions) => {
    const entry = useLessonCallEntry(props);
    return (
        <>
            <LessonCallButton entry={entry} studentName="Ana Lopez" />
            <LessonCallNotice entry={entry} teacherName="Maria Keller" />
        </>
    );
};

beforeEach(() => {
    flags.lessonCall = true;
    plan.entitlements = null;
    plan.askedFor = [];
    call.options = [];
    call.state = { status: 'idle' };
    call.teacherInCall = false;
    vi.clearAllMocks();
});

afterEach(cleanup);

describe('LessonCallButton for the score owner', () => {
    it.each<EffectiveTier>(['free', 'personal'])('shows no Lesson call on the %s plan and opens no call', (tier) => {
        onPlan(tier);
        render(<Header {...OWNER} />);

        expect(screen.queryByRole('button', { name: /Lesson call/ })).not.toBeInTheDocument();
        expect(call.options.at(-1)?.studentId).toBeNull();
    });

    it('shows Lesson call on an Academy seat and calls the student from the sheet', async () => {
        onPlan('academy', 'studio_member');
        render(<Header {...OWNER} />);

        fireEvent.click(screen.getByRole('button', { name: 'Lesson call' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Call Ana Lopez' }));

        expect(call.start).toHaveBeenCalledTimes(1);
        expect(call.options.at(-1)).toEqual({ scoreId: 'score-1', studentId: 'student-1', role: 'teacher' });
    });

    it('shows Lesson call on the Teacher plan, and the count while the call runs', () => {
        onPlan('teacher');
        const { rerender } = render(<Header {...OWNER} />);
        expect(screen.getByRole('button', { name: 'Lesson call' })).toBeInTheDocument();

        call.state = { status: 'connected' };
        rerender(<Header {...OWNER} />);
        expect(screen.getByRole('button', { name: 'In call · 2' })).toBeInTheDocument();
    });

    it('renders nothing and reads no plan with lesson calls off', () => {
        flags.lessonCall = false;
        onPlan('teacher');
        const { container } = render(<Header {...OWNER} />);

        expect(container).toBeEmptyDOMElement();
        expect(plan.askedFor).toEqual([null]);
    });
});

describe('LessonCallButton for the student', () => {
    it('shows nothing until the teacher calls', () => {
        const { container } = render(<Header {...STUDENT} />);

        expect(container).toBeEmptyDOMElement();
        expect(call.options.at(-1)).toEqual({ scoreId: 'score-1', studentId: 'student-1', role: 'student' });
    });

    it('offers Join call and the notice while the teacher’s call runs, and joins', () => {
        call.teacherInCall = true;
        render(<Header {...STUDENT} />);

        expect(screen.getByText('Maria started a lesson call')).toBeInTheDocument();
        const joins = screen.getAllByRole('button', { name: 'Join call' });
        expect(joins).toHaveLength(2);
        fireEvent.click(joins[0]!);
        expect(call.join).toHaveBeenCalledTimes(1);
    });

    it('drops Join call and the notice once the student is in the call', () => {
        call.teacherInCall = true;
        call.state = { status: 'connecting' };
        const { container } = render(<Header {...STUDENT} />);

        expect(container).toBeEmptyDOMElement();
    });
});
