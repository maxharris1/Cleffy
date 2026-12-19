import { describe, expect, it } from 'vitest';

import { setupCardMessage } from '@/features/roster/setupCardMessage';

describe('setupCardMessage', () => {
    const card = { displayName: 'Leo Martin', loginCode: 'K7QM-2HXP-9RTD', username: null };
    const origin = 'https://studio.example';

    it('gives a new student the teacher’s name and the exact code from the card', () => {
        expect(setupCardMessage({ card, teacherName: 'Ms. Davis', origin })).toEqual({
            subject: 'Your Cleffy setup card',
            body: [
                'Hi Leo Martin,',
                'Ms. Davis set up a Cleffy account for you.',
                '1. Go to https://studio.example/student/claim',
                '2. Type this setup code: K7QM-2HXP-9RTD',
                '3. Choose a username and a password.',
                'The code works once.',
            ].join('\n'),
        });
    });

    it('includes the existing username before the steps on a reset card', () => {
        const resetCard = { displayName: 'Zoë & Sam', loginCode: 'R3TN-7WHA-6XQP', username: 'duet42' };

        expect(setupCardMessage({ card: resetCard, teacherName: 'Mr. Li', origin: 'http://localhost:5173' })).toEqual({
            subject: 'Your Cleffy setup card',
            body: [
                'Hi Zoë & Sam,',
                'Mr. Li set up a Cleffy account for you.',
                'Your username: duet42',
                '1. Go to http://localhost:5173/student/claim',
                '2. Type this setup code: R3TN-7WHA-6XQP',
                '3. Choose a username and a password.',
                'The code works once.',
            ].join('\n'),
        });
    });

    it('goes straight to the steps when the teacher has no display name', () => {
        const { body } = setupCardMessage({ card, teacherName: undefined, origin });

        expect(body.split('\n').slice(0, 2)).toEqual([
            'Hi Leo Martin,',
            '1. Go to https://studio.example/student/claim',
        ]);
    });
});
