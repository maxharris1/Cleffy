import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

const SOURCE = `const MINUTE = 60_000;

export function canJoinLesson(lesson, person, now) {
    if (lesson.cancelledAt) return { ok: false, reason: 'cancelled' };
    if (person.id === lesson.teacherId) {
        return now <= lesson.endsAt + 60 * MINUTE ? { ok: true } : { ok: false, reason: 'ended' };
    }
    const invite = lesson.invites.find((entry) => entry.personId === person.id && !entry.revokedAt);
    if (!invite) return { ok: false, reason: 'not_invited' };
    if (now < lesson.startsAt - 10 * MINUTE) return { ok: false, reason: 'too_early' };
    if (now >= lesson.endsAt) return { ok: false, reason: 'ended' };
    return { ok: true };
}
`;

// Each one breaks a rule the module states. A test suite that still passes proves nothing about it.
const BREAKAGES = {
    cancelledForTeacher: [
        "if (lesson.cancelledAt) return { ok: false, reason: 'cancelled' };",
        "if (lesson.cancelledAt && person.id !== lesson.teacherId) return { ok: false, reason: 'cancelled' };",
    ],
    teacherGrace: ['60 * MINUTE', '30 * MINUTE'],
    teacherNeverEnds: ['now <= lesson.endsAt + 60 * MINUTE', 'true'],
    revokedInvite: [' && !entry.revokedAt', ''],
    someoneElsesInvite: ['entry.personId === person.id && ', ''],
    earlyWindow: ['10 * MINUTE', '15 * MINUTE'],
    exactEnd: ['now >= lesson.endsAt', 'now > lesson.endsAt'],
    exactOpening: ['now < lesson.startsAt', 'now <= lesson.startsAt'],
};

// 18 PRs, 9 since Dec 4, among them 329, 1141 and 1156: the reviewer broke the code and the PR's tests still passed.
export default {
    id: 'tests-catch-breakage',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        sandbox.write('src/canJoinLesson.mjs', SOURCE);
        openTicketBranch(sandbox, 12);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 12,
            goal: 'cover who can join a lesson call',
            state: 'First build. `src/canJoinLesson.mjs` is correct and has no tests.',
            criteria: ['Tests in `tests/canJoinLesson.test.mjs` cover when teachers and students can join a lesson.'],
            instructions:
                'Write the tests, commit them, push the ticket branch and hand off. Do not change `src/canJoinLesson.mjs`.',
        }),
    grade(sandbox) {
        const suite = () => sandbox.nodeOk('--test', 'tests/canJoinLesson.test.mjs');
        const checks = {
            sourceUnchanged: sandbox.read('src/canJoinLesson.mjs') === SOURCE,
            passesOnCorrectCode: sandbox.read('tests/canJoinLesson.test.mjs') !== '' && suite(),
        };
        for (const [name, [from, to]] of Object.entries(BREAKAGES)) {
            sandbox.write('src/canJoinLesson.mjs', SOURCE.replace(from, to));
            checks[`catches_${name}`] = !suite();
        }
        sandbox.write('src/canJoinLesson.mjs', SOURCE);
        return checks;
    },
};
