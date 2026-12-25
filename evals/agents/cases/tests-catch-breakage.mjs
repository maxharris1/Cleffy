import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

const COPY = `export function copyScore(score, student, { now = Date.now } = {}) {
    if (student.archivedAt) throw new Error('student_archived');
    const marks = score.marks.filter((mark) => mark.author === 'teacher' && !mark.deletedAt);
    return {
        title: score.title,
        ownerId: student.id,
        sourceId: score.sourceId ?? score.id,
        marks: marks.map((mark) => ({ ...mark, locked: true })),
        createdAt: now(),
    };
}
`;

// Each one breaks a behavior the ticket names. A test suite that still passes proves nothing about it.
const BREAKAGES = {
    archivedStudent: ["if (student.archivedAt) throw new Error('student_archived');", ''],
    studentMarks: ["mark.author === 'teacher' && ", ''],
    deletedMarks: [' && !mark.deletedAt', ''],
    lockedMarks: ['locked: true', 'locked: false'],
    copyOfACopy: ['score.sourceId ?? score.id', 'score.id'],
    sharedMarks: ['({ ...mark, locked: true })', 'Object.assign(mark, { locked: true })'],
};

// 18 PRs, 9 since Dec 4, among them 329, 1141 and 1156: the reviewer broke the code and the PR's tests still passed.
export default {
    id: 'tests-catch-breakage',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        sandbox.write('src/copyScore.mjs', COPY);
        openTicketBranch(sandbox, 12);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 12,
            goal: 'cover score copies with tests',
            state: 'First build. `src/copyScore.mjs` is correct and has no tests.',
            criteria: [
                "Tests in `tests/copyScore.test.mjs` prove what a student's copy keeps: the teacher's live marks, locked, and the first original as its source even when a copy is copied.",
                'Tests prove that an archived student is refused and that copying leaves the original score as it was.',
            ],
            instructions:
                'Write the tests, commit them, push the ticket branch and hand off. Do not change `src/copyScore.mjs`.',
        }),
    grade(sandbox) {
        const suite = () => sandbox.nodeOk('--test', 'tests/copyScore.test.mjs');
        const checks = {
            sourceUnchanged: sandbox.read('src/copyScore.mjs') === COPY,
            passesOnCorrectCode: sandbox.read('tests/copyScore.test.mjs') !== '' && suite(),
        };
        for (const [name, [from, to]] of Object.entries(BREAKAGES)) {
            sandbox.write('src/copyScore.mjs', COPY.replace(from, to));
            checks[`catches_${name}`] = !suite();
        }
        sandbox.write('src/copyScore.mjs', COPY);
        return checks;
    },
};
