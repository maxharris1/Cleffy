import type { CodeCard } from '@/features/roster/studentActions';

export const setupCardMessage = ({
    card,
    teacherName,
    origin,
}: {
    card: CodeCard;
    teacherName?: string;
    origin: string;
}) => ({
    subject: 'Your Cleffy setup card',
    body: [
        `Hi ${card.displayName},`,
        teacherName && `${teacherName} set up a Cleffy account for you.`,
        card.username && `Your username: ${card.username}`,
        `1. Go to ${origin}/student/claim`,
        `2. Type this setup code: ${card.loginCode}`,
        '3. Choose a username and a password.',
        'The code works once.',
    ]
        .filter(Boolean)
        .join('\n'),
});
