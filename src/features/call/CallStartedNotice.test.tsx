import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CallStartedNotice } from './CallStartedNotice';
import type { LessonCallEntry } from './useLessonCallEntry';

const entry: LessonCallEntry = {
    seat: 'student',
    running: false,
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
};

afterEach(cleanup);

describe('CallStartedNotice', () => {
    it('opens the teacher’s pre-join sheet and disappears when the invitation ends', async () => {
        const { rerender, container } = render(<CallStartedNotice entry={entry} teacherName=" Ana Silva " />);

        expect(screen.getByRole('status')).toHaveTextContent('Ana started a lesson call');
        fireEvent.click(screen.getByRole('button', { name: 'Join call' }));
        const sheet = await screen.findByRole('dialog', { name: "Join Ana's call" });
        expect(entry.call.join).not.toHaveBeenCalled();

        rerender(<CallStartedNotice entry={{ ...entry, seat: null }} teacherName="Ana Silva" />);
        expect(sheet).not.toBeInTheDocument();
        expect(container).toBeEmptyDOMElement();
    });

    it.each([null, '   '])('uses Your teacher when the name is %j', (teacherName) => {
        render(<CallStartedNotice entry={entry} teacherName={teacherName} />);

        expect(screen.getByText('Your teacher started a lesson call')).toBeInTheDocument();
    });
});
