// @vitest-environment node
import { chromiumPath } from '#qa/chromium';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { readRepoFile, SKILL_DIR } from './featureMapRows';

type Status = 'PASS' | 'FAIL' | 'BLOCKED';

interface BuildProbe {
    pid: string | null;
    flag: string | null;
    sameCheckout: boolean;
}

interface TeacherAttempt {
    contextId: string;
    docUrl: string;
    plan: string;
    scoreLoaded: boolean;
    owner: boolean;
    buttonVisible: boolean;
    dialogOpened: boolean;
}

interface AbsenceCheck {
    contextId: string;
    docUrl: string;
    owner: boolean;
    scoreLoaded: boolean;
    lessonCallCount: number | null;
    joinCallCount: number | null;
    callStartedNoticeCount: number | null;
}

interface CallTrace {
    iceStatus: number;
    teacher: { contextId: string; plan: string; studentPageUrl: string; startClicked: boolean };
    student: { contextId: string; onAssignments: boolean; startedNoticeSeen: boolean; joinClicked: boolean };
    outsider: {
        contextId: string;
        onAssignments: boolean;
        checkedWhileConnected: boolean;
        joinCallCount: number;
        callStartedNoticeCount: number;
    };
    connected: { teacher: boolean; student: boolean };
    remoteVideo: Record<'teacher' | 'student', { playing: boolean; videoWidth: number }>;
    follow: {
        originalUrl: string;
        openedNoticeSeen: boolean;
        landedUrl: string;
        expectedCopyUrl: string;
        connectedAfter: boolean;
    };
    mark: { copyUrl: string; inkBefore: number; inkAfter: number; connectedDuring: boolean };
    end: { teacherWindowGone: boolean; studentEndedNotice: boolean; studentWindowGoneAfterClose: boolean };
}

interface LessonTrace {
    build: { start: BuildProbe; end: BuildProbe };
    doctor: boolean;
    teacher: { attempts: TeacherAttempt[] };
    freeOwner: AbsenceCheck & { plan: string };
    member: AbsenceCheck & { membershipConfirmed: boolean };
    call?: CallTrace;
    productFailures: string[];
}

interface Outcome {
    status: Status;
    reason: string;
}

interface LessonVerdict {
    overall: Status;
    entry: Outcome;
    freeOwner: Outcome;
    member: Outcome;
    call: Outcome;
    productFailures: string[];
}

const guide = readRepoFile(`${SKILL_DIR}/features/lesson-calls.md`);

const guideBlock = (language: string, marker: string): string => {
    const blocks = [...guide.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].filter(
        ([, lang, body]) => lang === language && body?.includes(marker),
    );
    expect(blocks, `one ${language} block with ${marker} in lesson-calls.md`).toHaveLength(1);
    return blocks[0]?.[2] ?? '';
};

const guideSection = (heading: string): string =>
    guide.split(new RegExp(`^#{2,3} ${heading}$`, 'm'))[1]?.split(/^#{2,3} /m)[0] ?? '';

const lessonVerdict = (trace: unknown): LessonVerdict =>
    JSON.parse(
        runInNewContext(`${guideBlock('js', 'function lessonVerdict(')}\nJSON.stringify(lessonVerdict(trace));`, {
            trace,
        }) as string,
    ) as LessonVerdict;

const TEACHER_DOC = 'http://127.0.0.1:5173/doc/teacher-score';
const FREE_DOC = 'http://127.0.0.1:5173/doc/free-score';
const STUDENT_COPY = 'http://127.0.0.1:5173/doc/student-copy';

const recordedCall = (): CallTrace => ({
    iceStatus: 405,
    teacher: {
        contextId: 'teacher-1',
        plan: 'Teacher',
        studentPageUrl: 'http://127.0.0.1:5173/students/roster-row',
        startClicked: true,
    },
    student: { contextId: 'student-1', onAssignments: true, startedNoticeSeen: true, joinClicked: true },
    outsider: {
        contextId: 'student-2',
        onAssignments: true,
        checkedWhileConnected: true,
        joinCallCount: 0,
        callStartedNoticeCount: 0,
    },
    connected: { teacher: true, student: true },
    remoteVideo: { teacher: { playing: true, videoWidth: 640 }, student: { playing: true, videoWidth: 640 } },
    follow: {
        originalUrl: TEACHER_DOC,
        openedNoticeSeen: true,
        landedUrl: STUDENT_COPY,
        expectedCopyUrl: STUDENT_COPY,
        connectedAfter: true,
    },
    mark: { copyUrl: STUDENT_COPY, inkBefore: 0, inkAfter: 900, connectedDuring: true },
    end: { teacherWindowGone: true, studentEndedNotice: true, studentWindowGoneAfterClose: true },
});

const recordedTrace = (): LessonTrace => ({
    build: {
        start: { pid: '4242', flag: '1', sameCheckout: true },
        end: { pid: '4242', flag: '1', sameCheckout: true },
    },
    doctor: true,
    teacher: {
        attempts: [
            {
                contextId: 'teacher-1',
                docUrl: TEACHER_DOC,
                plan: 'Teacher',
                scoreLoaded: true,
                owner: true,
                buttonVisible: true,
                dialogOpened: true,
            },
        ],
    },
    freeOwner: {
        contextId: 'qa-new-1',
        docUrl: FREE_DOC,
        plan: 'Free',
        owner: true,
        scoreLoaded: true,
        lessonCallCount: 0,
        joinCallCount: 0,
        callStartedNoticeCount: 0,
    },
    member: {
        contextId: 'qa-new-1',
        docUrl: TEACHER_DOC,
        owner: false,
        membershipConfirmed: true,
        scoreLoaded: true,
        lessonCallCount: 0,
        joinCallCount: 0,
        callStartedNoticeCount: 0,
    },
    call: recordedCall(),
    productFailures: [],
});

type Change = (trace: LessonTrace) => void;

const verdictAfter = (...changes: Change[]): LessonVerdict => {
    const trace = recordedTrace();
    changes.forEach((change) => change(trace));
    return lessonVerdict(trace);
};

const teacher =
    (change: Partial<TeacherAttempt>): Change =>
    (trace) => {
        trace.teacher.attempts = trace.teacher.attempts.map((attempt) => ({ ...attempt, ...change }));
    };

const bothProbes =
    (change: Partial<BuildProbe>): Change =>
    (trace) => {
        Object.assign(trace.build.start, change);
        Object.assign(trace.build.end, change);
    };

const without =
    (section: 'freeOwner' | 'member', field: string): Change =>
    (trace) => {
        Reflect.deleteProperty(trace[section], field);
    };

const BROKEN_BUILD: [string, Change][] = [
    ['the doctor failed', (t) => void (t.doctor = false)],
    ['the flag is off', bothProbes({ flag: '0' })],
    ['the flag was not read', bothProbes({ flag: null })],
    ['the flag changed during the run', (t) => void (t.build.end.flag = null)],
    ['Vite restarted during the run', (t) => void (t.build.end.pid = '4243')],
    ['no Vite pid was read', bothProbes({ pid: null })],
    ['another checkout is served at the start', (t) => void (t.build.start.sameCheckout = false)],
    ['another checkout is served at the end', (t) => void (t.build.end.sameCheckout = false)],
    ['the end probe is missing', (t) => void Reflect.deleteProperty(t.build, 'end')],
    ['the build section is missing', (t) => void Reflect.deleteProperty(t, 'build')],
];

const MISSING_TEACHER_FACT: [string, Change][] = [
    ['no attempt', (t) => void (t.teacher.attempts = [])],
    ['no teacher section', (t) => void Reflect.deleteProperty(t, 'teacher')],
    ['score not loaded', teacher({ scoreLoaded: false })],
    ['not the owner', teacher({ owner: false })],
    ['plan not Teacher or Academy', teacher({ plan: 'Personal' })],
    ['no context id', teacher({ contextId: '' })],
    ['no document URL', teacher({ docUrl: 'http://127.0.0.1:5173/library' })],
];

const TEACHER_MISS: [string, Change][] = [
    ['button not visible', teacher({ buttonVisible: false })],
    ['dialog not opened', teacher({ dialogOpened: false })],
];

describe('lessonVerdict credits an absence only beside a working Teacher entry', () => {
    it('passes the complete recorded trace', () => {
        expect(lessonVerdict(recordedTrace())).toEqual({
            overall: 'PASS',
            entry: { status: 'PASS', reason: 'teacher-dialog-opened' },
            freeOwner: { status: 'PASS', reason: 'verified-absence' },
            member: { status: 'PASS', reason: 'verified-absence' },
            call: { status: 'PASS', reason: 'lesson-call-completed' },
            productFailures: [],
        });
    });

    it('accepts the Academy plan for the Teacher entry', () => {
        expect(verdictAfter(teacher({ plan: 'Academy' })).overall).toBe('PASS');
    });

    it.each([...BROKEN_BUILD, ...MISSING_TEACHER_FACT, ...TEACHER_MISS])(
        'blocks both absences and the entry when %s',
        (_fact, change) => {
            const verdict = verdictAfter(change);
            expect([verdict.overall, verdict.entry.status, verdict.freeOwner.status, verdict.member.status]).toEqual(
                Array(4).fill('BLOCKED'),
            );
        },
    );

    it.each<[string, Change]>([
        ['score not loaded', (t) => void (t.freeOwner.scoreLoaded = false)],
        ['not the owner', (t) => void (t.freeOwner.owner = false)],
        ['plan not Free', (t) => void (t.freeOwner.plan = 'Personal')],
        ['the Teacher context reused', (t) => void (t.freeOwner.contextId = 'teacher-1')],
        ['no context id', without('freeOwner', 'contextId')],
        ['Lesson call not counted', without('freeOwner', 'lessonCallCount')],
        ['Join call not counted', without('freeOwner', 'joinCallCount')],
        ['call notice not counted', (t) => void (t.freeOwner.callStartedNoticeCount = null)],
        ['no section', (t) => void Reflect.deleteProperty(t, 'freeOwner')],
    ])('blocks only the Free-owner absence with %s', (_fact, change) => {
        const verdict = verdictAfter(change);
        expect([verdict.overall, verdict.freeOwner.status, verdict.member.status]).toEqual([
            'BLOCKED',
            'BLOCKED',
            'PASS',
        ]);
    });

    it.each<[string, Change]>([
        ['score not loaded', (t) => void (t.member.scoreLoaded = false)],
        ['ownership not ruled out', without('member', 'owner')],
        ['membership not confirmed', (t) => void (t.member.membershipConfirmed = false)],
        ['another document URL', (t) => void (t.member.docUrl = FREE_DOC)],
        ['the Teacher context reused', (t) => void (t.member.contextId = 'teacher-1')],
        ['no context id', without('member', 'contextId')],
        ['Lesson call not counted', without('member', 'lessonCallCount')],
        ['Join call not counted', (t) => void (t.member.joinCallCount = null)],
        ['call notice not counted', without('member', 'callStartedNoticeCount')],
        ['no section', (t) => void Reflect.deleteProperty(t, 'member')],
    ])('blocks only the member absence with %s', (_fact, change) => {
        const verdict = verdictAfter(change);
        expect([verdict.overall, verdict.freeOwner.status, verdict.member.status]).toEqual([
            'BLOCKED',
            'PASS',
            'BLOCKED',
        ]);
    });
});

describe('lessonVerdict separates a broken product from an unproven run', () => {
    const repeatIn =
        (contextId: string, change: Partial<TeacherAttempt> = {}): Change =>
        (trace) => {
            trace.teacher.attempts.push(
                ...trace.teacher.attempts.slice(0, 1).map((attempt) => ({ ...attempt, contextId, ...change })),
            );
        };

    it.each(BROKEN_BUILD)('names an unverified build or flag when %s', (_case, change) => {
        expect(verdictAfter(change).entry).toEqual({ status: 'BLOCKED', reason: 'unverified-build-or-flag' });
    });

    it.each(MISSING_TEACHER_FACT)('names a missing Teacher prerequisite with %s', (_case, change) => {
        expect(verdictAfter(change).entry).toEqual({ status: 'BLOCKED', reason: 'missing-teacher-prerequisite' });
    });

    it.each(TEACHER_MISS)('fails the entry when two fresh contexts repeat: %s', (_case, miss) => {
        const verdict = verdictAfter(miss, repeatIn('teacher-2'));
        expect(verdict.entry).toEqual({ status: 'FAIL', reason: 'repeated-owner-miss' });
        expect([verdict.overall, verdict.freeOwner.status, verdict.member.status]).toEqual([
            'FAIL',
            'BLOCKED',
            'BLOCKED',
        ]);
    });

    it.each<[string, Change[]]>([
        ['one context missed', []],
        ['the same context missed twice', [repeatIn('teacher-1')]],
        ['the second context lacked a prerequisite', [repeatIn('teacher-2', { scoreLoaded: false })]],
    ])('blocks the entry when %s', (_case, changes) => {
        const verdict = verdictAfter(teacher({ buttonVisible: false }), ...changes);
        expect(verdict.entry).toEqual({ status: 'BLOCKED', reason: 'single-owner-miss' });
        expect(verdict.overall).toBe('BLOCKED');
    });

    it('blocks a repeated owner miss when the flag is off', () => {
        const verdict = verdictAfter(
            teacher({ buttonVisible: false, dialogOpened: false }),
            repeatIn('teacher-2'),
            bothProbes({ flag: null }),
        );
        expect(verdict.entry.status).toBe('BLOCKED');
    });

    it('passes the entry when the retry opens the dialog', () => {
        const verdict = verdictAfter(
            teacher({ buttonVisible: false, dialogOpened: false }),
            repeatIn('teacher-2', { buttonVisible: true, dialogOpened: true }),
        );
        expect(verdict.overall).toBe('PASS');
    });

    const flagStates: [string, Change][] = [
        ['on', () => undefined],
        ['off', bothProbes({ flag: null })],
        ['unverified', (t) => void Reflect.deleteProperty(t, 'build')],
    ];
    const leaks = flagStates.flatMap(([state, flagState]) =>
        (['freeOwner', 'member'] as const).flatMap((role) =>
            (['lessonCallCount', 'joinCallCount', 'callStartedNoticeCount'] as const).map(
                (control) => ({ state, flagState, role, control }) as const,
            ),
        ),
    );

    it.each(leaks)('fails $role on a visible $control with the flag $state', ({ flagState, role, control }) => {
        const verdict = verdictAfter(flagState, (t) => void (t[role][control] = 1));
        expect(verdict[role]).toEqual({ status: 'FAIL', reason: 'forbidden-control-visible' });
        expect(verdict.overall).toBe('FAIL');
    });

    it('keeps recorded product failures and fails the run', () => {
        const productFailures = ['Lesson call visible to qa-gift as a member'];
        const verdict = verdictAfter((t) => void (t.productFailures = productFailures));
        expect(verdict).toMatchObject({ overall: 'FAIL', productFailures });
    });

    it('blocks an empty trace', () => {
        expect(lessonVerdict({})).toMatchObject({ overall: 'BLOCKED', call: { status: 'BLOCKED' } });
    });
});

describe('lessonVerdict blocks on a missing observation', () => {
    const fieldPaths = (value: unknown, path: string[] = []): string[][] =>
        value !== null && typeof value === 'object'
            ? Object.entries(value).flatMap(([key, child]) => [[...path, key], ...fieldPaths(child, [...path, key])])
            : [];
    const parentOf = (trace: LessonTrace, path: string[]) =>
        path.slice(0, -1).reduce<object>((node, key) => Reflect.get(node, key) as object, trace);
    const paths = fieldPaths(recordedTrace()).filter(([section]) => section !== 'productFailures');

    it('never passes or fails a complete trace with one field left out or unread', () => {
        const misjudged = paths.flatMap((path) => {
            const field = path.at(-1) ?? '';
            const leftOut = verdictAfter((t) => void Reflect.deleteProperty(parentOf(t, path), field));
            const isValue = typeof Reflect.get(parentOf(recordedTrace(), path), field) !== 'object';
            const unread = isValue ? verdictAfter((t) => void Reflect.set(parentOf(t, path), field, null)) : leftOut;
            return [leftOut.overall, unread.overall].every((status) => status === 'BLOCKED')
                ? []
                : [`${path.join('.')}: ${leftOut.overall} left out, ${unread.overall} unread`];
        });
        expect(paths.map((path) => path.join('.'))).toContain('call.follow.originalUrl');
        expect(misjudged).toEqual([]);
    });

    it.each(['buttonVisible', 'dialogOpened'] as const)('blocks two contexts that never recorded %s', (field) => {
        const verdict = verdictAfter((trace) => {
            const [attempt] = trace.teacher.attempts;
            Reflect.deleteProperty(attempt ?? {}, field);
            trace.teacher.attempts.push({ ...attempt!, contextId: 'teacher-2' });
        });
        expect(verdict.entry).toEqual({ status: 'BLOCKED', reason: 'missing-teacher-prerequisite' });
    });

    it('blocks a follow that landed on the original when the original URL was not recorded', () => {
        const verdict = verdictAfter(({ call }) => {
            Reflect.deleteProperty(call!.follow, 'originalUrl');
            Object.assign(call!.follow, { landedUrl: TEACHER_DOC, expectedCopyUrl: TEACHER_DOC });
            call!.mark.copyUrl = TEACHER_DOC;
        });
        expect(verdict.call).toEqual({ status: 'BLOCKED', reason: 'missing-prerequisite' });
    });

    it.each<[string, object]>([
        ['a paused video of unread width', { playing: false }],
        ['a zero-width video of unread playback', { videoWidth: 0 }],
    ])('still fails %s', (_case, video) => {
        const verdict = verdictAfter(({ call }) => void Reflect.set(call!.remoteVideo, 'student', video));
        expect(verdict.call).toEqual({ status: 'FAIL', reason: 'no-remote-video' });
    });
});

describe('lessonVerdict judges the two-browser call', () => {
    const callAfter = (change: (call: CallTrace) => void) =>
        verdictAfter((trace) => {
            if (trace.call) change(trace.call);
        });

    it.each<[string, string, (call: CallTrace) => void]>([
        ['the student saw no notice', 'student-not-invited', (c) => void (c.student.startedNoticeSeen = false)],
        ['the teacher never connected', 'not-connected', (c) => void (c.connected.teacher = false)],
        ['the student never connected', 'not-connected', (c) => void (c.connected.student = false)],
        ['the teacher sees a paused video', 'no-remote-video', (c) => void (c.remoteVideo.teacher.playing = false)],
        ['the student sees an empty video', 'no-remote-video', (c) => void (c.remoteVideo.student.videoWidth = 0)],
        ['no opened notice showed', 'follow-broken', (c) => void (c.follow.openedNoticeSeen = false)],
        ['the student landed on the original', 'follow-broken', (c) => void (c.follow.landedUrl = TEACHER_DOC)],
        ['the call dropped on the way', 'follow-broken', (c) => void (c.follow.connectedAfter = false)],
        ['the call dropped before the mark', 'mark-not-seen', (c) => void (c.mark.connectedDuring = false)],
        ['the teacher window stayed up', 'window-left-open', (c) => void (c.end.teacherWindowGone = false)],
        ['the student was not told', 'window-left-open', (c) => void (c.end.studentEndedNotice = false)],
        ['the student window stayed up', 'window-left-open', (c) => void (c.end.studentWindowGoneAfterClose = false)],
    ])('fails the call when %s', (_case, reason, change) => {
        const verdict = callAfter(change);
        expect(verdict.call).toEqual({ status: 'FAIL', reason });
        expect(verdict.overall).toBe('FAIL');
    });

    it('fails the call when the student never saw the teacher’s mark', () => {
        const verdict = callAfter((call) => void (call.mark.inkAfter = call.mark.inkBefore));
        expect(verdict.call).toEqual({ status: 'FAIL', reason: 'mark-not-seen' });
    });

    it.each(['joinCallCount', 'callStartedNoticeCount'] as const)(
        'fails a visible %s for the other student, even on an unverified build',
        (control) => {
            const verdict = verdictAfter(
                (trace) => void (trace.call = { ...recordedCall(), iceStatus: 404 }),
                (trace) => void (trace.call!.outsider[control] = 1),
                bothProbes({ flag: null }),
            );
            expect(verdict.call).toEqual({ status: 'FAIL', reason: 'uninvited-student-invited' });
        },
    );

    it('blocks a call that was not run', () => {
        const verdict = verdictAfter((trace) => void Reflect.deleteProperty(trace, 'call'));
        expect(verdict.call).toEqual({ status: 'BLOCKED', reason: 'call-not-run' });
        expect([verdict.overall, verdict.entry.status]).toEqual(['BLOCKED', 'PASS']);
    });

    it.each<[string, (call: CallTrace) => void]>([
        ['the server switch is off', (c) => void (c.iceStatus = 404)],
        ['the server switch was not read', (c) => void Reflect.deleteProperty(c, 'iceStatus')],
    ])('blocks a failed connection when %s', (_case, change) => {
        const verdict = callAfter((call) => {
            change(call);
            call.connected = { teacher: false, student: false };
        });
        expect(verdict.call).toEqual({ status: 'BLOCKED', reason: 'call-switch-off' });
    });

    it.each<[string, (call: CallTrace) => void]>([
        ['the teacher plan has no calls', (c) => void (c.teacher.plan = 'Personal')],
        ['the call did not start on a student page', (c) => void (c.teacher.studentPageUrl = TEACHER_DOC)],
        ['Start call was not clicked', (c) => void (c.teacher.startClicked = false)],
        ['Join call was not clicked', (c) => void (c.student.joinClicked = false)],
        ['the student was not on their music list', (c) => void (c.student.onAssignments = false)],
        ['the other student was not on their music list', (c) => void (c.outsider.onAssignments = false)],
        ['the other student shared a context', (c) => void (c.outsider.contextId = 'student-1')],
        ['the other student was counted off a call', (c) => void (c.outsider.checkedWhileConnected = false)],
        ['the other student was not counted', (c) => void Reflect.deleteProperty(c.outsider, 'joinCallCount')],
        ['the copy is the original', (c) => void (c.follow.originalUrl = STUDENT_COPY)],
        ['the mark was drawn on the original', (c) => void (c.mark.copyUrl = TEACHER_DOC)],
        ['the videos were not read', (c) => void Reflect.deleteProperty(c, 'remoteVideo')],
        ['the ink was not counted', (c) => void Reflect.deleteProperty(c.mark, 'inkAfter')],
        ['the end was not recorded', (c) => void Reflect.deleteProperty(c, 'end')],
    ])('blocks the call when %s', (_case, change) => {
        expect(callAfter(change).call).toEqual({ status: 'BLOCKED', reason: 'missing-prerequisite' });
    });
});

const probeBuild = async (cwd: string, lane: string, port: string): Promise<BuildProbe> => {
    const { stdout } = await promisify(execFile)('bash', ['-c', guideBlock('bash', 'vite.pid')], {
        cwd,
        env: {
            ...process.env,
            CLEFFY_QA_LANE_DIR: lane,
            CLEFFY_QA_APP_PORT: port,
        },
    });
    expect(stdout).not.toContain('anon-key-value');
    return JSON.parse(stdout);
};

describe('the lesson-calls procedure leaves nothing behind', { timeout: 60_000 }, () => {
    const ENV_FILE = '.env.development.local';
    let dir: string;
    let repo: string;
    let lane: string;

    beforeEach(() => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'lesson-entry-')));
        repo = join(dir, 'repo');
        lane = join(dir, 'lane');
        mkdirSync(repo);
        mkdirSync(lane);
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    const runBlock = (marker: string, cwd = repo) =>
        spawnSync('bash', ['-c', guideBlock('bash', marker)], {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, CLEFFY_QA_LANE_DIR: lane },
        });
    const setup = (cwd?: string) => runBlock('VITE_FEATURE_LESSON_CALL=1', cwd);
    const cleanup = (cwd?: string) => runBlock('then exit 0; fi', cwd);

    it.each<[string, string | null]>([
        ['no env file', null],
        ['an empty env file', ''],
        ['an env file without a final newline', 'VITE_OTHER=a b\nVITE_FEATURE_LESSON_CALL=0'],
    ])('sets the flag and restores %s, twice', (_case, original) => {
        const envFile = join(repo, ENV_FILE);
        if (original !== null) writeFileSync(envFile, original);
        for (let round = 0; round < 2; round += 1) {
            for (let repeat = 0; repeat < 2; repeat += 1) {
                expect(setup()).toMatchObject({ status: 0, stderr: '' });
                expect(readFileSync(envFile, 'utf8')).toBe(`${original ?? ''}\nVITE_FEATURE_LESSON_CALL=1\n`);
            }
            expect(cleanup()).toMatchObject({ status: 0, stderr: '' });
            expect(existsSync(envFile) ? readFileSync(envFile, 'utf8') : null).toBe(original);
            expect(readdirSync(repo)).toEqual(original === null ? [] : [ENV_FILE]);
            expect(readdirSync(lane)).toEqual([]);
        }
    });

    it('leaves the env file alone when cleanup runs without setup', () => {
        writeFileSync(join(repo, ENV_FILE), 'VITE_OTHER=1\n');
        expect(cleanup().status).toBe(0);
        expect(readFileSync(join(repo, ENV_FILE), 'utf8')).toBe('VITE_OTHER=1\n');
    });

    it('refuses to touch a second checkout that shares the lane folder', () => {
        const other = join(dir, 'other');
        mkdirSync(other);
        writeFileSync(join(repo, ENV_FILE), 'VITE_OTHER=1\n');
        writeFileSync(join(other, ENV_FILE), 'VITE_OTHER=2\n');
        expect(setup().status).toBe(0);
        for (const run of [setup, cleanup]) {
            const refused = run(other);
            expect(refused.status).not.toBe(0);
            expect(refused.stderr).toContain(repo);
            expect(readFileSync(join(other, ENV_FILE), 'utf8')).toBe('VITE_OTHER=2\n');
        }
        expect(cleanup().status).toBe(0);
        expect(readFileSync(join(repo, ENV_FILE), 'utf8')).toBe('VITE_OTHER=1\n');
    });

    describe('with stubbed lane commands', () => {
        const RECOVER_ON = 'LESSON_CALL_ENABLED=1 CLEFFY_QA_MODE=';
        const RECOVER_OFF = 'env -u LESSON_CALL_ENABLED';
        let log: string;

        beforeEach(() => {
            const bin = join(dir, 'bin');
            log = join(dir, 'commands.log');
            mkdirSync(bin);
            writeFileSync(log, '');
            writeFileSync(
                join(bin, 'npm'),
                `#!/bin/bash
flag=$(grep -s VITE_FEATURE_LESSON_CALL ${ENV_FILE} | tail -n 1)
echo "$* mode=$CLEFFY_QA_MODE server=\${LESSON_CALL_ENABLED-unset} \${flag:-no flag}" >>"$COMMAND_LOG"
if [ "$2" = "$FAIL_SCRIPT" ]; then exit 1; fi
`,
                { mode: 0o755 },
            );
        });

        const bootedIn = (mode: string) => writeFileSync(join(lane, 'lane.mode'), `mode=${mode}\nroot=${repo}\n`);
        const runAs = (marker: string, assigned: string, env: Record<string, string> = {}) => {
            const block = guideBlock('bash', marker);
            expect(block.match(/^ {2}MODE=standard$/gm)).toHaveLength(1);
            return spawnSync('bash', ['-c', block.replace('MODE=standard', `MODE=${assigned}`)], {
                cwd: repo,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                    CLEFFY_QA_LANE_DIR: lane,
                    COMMAND_LOG: log,
                    ...env,
                },
            });
        };
        const commands = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);

        it.each(['standard', 'non-ai'])('keeps %s from flag-on recovery to flag-off cleanup', (mode) => {
            const original = 'VITE_OTHER=1\n';
            const shell = { CLEFFY_QA_MODE: mode === 'standard' ? 'non-ai' : 'standard' };
            writeFileSync(join(repo, ENV_FILE), original);
            bootedIn(mode);

            expect(setup().status).toBe(0);
            expect(runAs(RECOVER_ON, mode, shell)).toMatchObject({ status: 0, stderr: '' });
            expect(cleanup().status).toBe(0);
            expect(readFileSync(join(repo, ENV_FILE), 'utf8')).toBe(original);
            const leaked = { ...shell, LESSON_CALL_ENABLED: '1' };
            expect(runAs(RECOVER_OFF, mode, leaked)).toMatchObject({ status: 0, stderr: '' });

            expect(commands()).toEqual([
                `run qa:recover mode=${mode} server=1 VITE_FEATURE_LESSON_CALL=1`,
                `run qa:doctor mode=${mode} server=unset VITE_FEATURE_LESSON_CALL=1`,
                `run qa:recover mode=${mode} server=unset no flag`,
                `run qa:doctor mode=${mode} server=unset no flag`,
            ]);
        });

        it.each([
            ['standard', 'non-ai'],
            ['non-ai', 'standard'],
            ['standard', null],
        ])('stops before recovery when assigned %s on a lane booted in %s', (assigned, booted) => {
            if (booted) bootedIn(booted);
            for (const marker of [RECOVER_ON, RECOVER_OFF]) {
                const stopped = runAs(marker, assigned);
                expect(stopped.status).not.toBe(0);
                expect(stopped.stderr).toContain(`BLOCKED: the lane did not boot in ${assigned} mode`);
            }
            expect(commands()).toEqual([]);
        });

        it.each(['qa:recover', 'qa:doctor'])('reports a failed %s', (script) => {
            bootedIn('standard');
            for (const marker of [RECOVER_ON, RECOVER_OFF]) {
                expect(runAs(marker, 'standard', { FAIL_SCRIPT: script }).status).not.toBe(0);
            }
        });

        it('sets the mode on every lane command', () => {
            const laneCommands = guide.split('\n').filter((line) => /^ *[^`]*npm run qa:/.test(line));
            expect(laneCommands).toHaveLength(4);
            laneCommands.forEach((line) => expect(line).toContain('CLEFFY_QA_MODE="$MODE" npm run qa:'));
        });
    });

    it('probes the live Vite for the served flag and checkout without printing its keys', async () => {
        const config = join(lane, 'vite.config.mjs');
        writeFileSync(config, `loadConfigFromFile(env, undefined, ${JSON.stringify(repo)});`);
        const vite = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--config', config]);
        const served = { VITE_FEATURE_LESSON_CALL: '1', VITE_SUPABASE_ANON_KEY: 'anon-key-value' };
        const app = createServer((request, response) => {
            response.end(request.url === '/src/lib/features.ts' ? `import.meta.env = ${JSON.stringify(served)};` : '');
        });
        await new Promise<void>((ready) => app.listen(0, '127.0.0.1', ready));
        const probe = (cwd: string) => probeBuild(cwd, lane, String((app.address() as AddressInfo).port));
        try {
            writeFileSync(join(lane, 'vite.pid'), `${vite.pid}\n`);
            expect(await probe(repo)).toEqual({ pid: String(vite.pid), flag: '1', sameCheckout: true });
            expect(await probe(lane)).toMatchObject({ sameCheckout: false });
            Reflect.deleteProperty(served, 'VITE_FEATURE_LESSON_CALL');
            expect(await probe(repo)).toMatchObject({ flag: null });
            writeFileSync(join(lane, 'vite.pid'), `${process.pid}\n`);
            expect(await probe(repo)).toMatchObject({ pid: null, sameCheckout: false });
        } finally {
            vite.kill();
            app.close();
        }
    });
});

describe('the lesson-calls guide keeps its boundary', () => {
    it('restarts Vite through recover and never through a repeated boot', () => {
        expect(guideSection('Preconditions')).toContain('npm run qa:recover');
        expect(guide).not.toMatch(/run `npm run qa:boot` again/);
    });

    it('keeps the idle steps and the two-browser call in order', () => {
        const steps = guideSection('Playwright steps')
            .split(/^(?=\d+\. )/m)
            .filter((step) => /^\d+\. /.test(step));
        const actions = [
            ['qa-gift@cleffy.test', 'Open a student’s copy of this score to call them.', '/join/<token>'],
            ['qa-new@cleffy.test', 'no button named `Lesson call`', 'Create link & copy'],
            ['`qa-gift` context', 'none named `Join call`'],
            ['`qa-new` context', 'exact `/doc/<id>` URL', 'started a lesson call'],
            ['Setup code', '/student/claim', '**Assign a score**'],
            ['**Start call**'],
            ['/assignments', 'started a lesson call', '**Join call**', 'call-connected.png'],
            ['`Join call`', 'zero'],
            ['**Open it**', 'follow.png'],
            ['student’s copy', 'inkBefore', 'inkAfter'],
            ['**End call for both**', '**Close**', 'ended.png'],
            ['**Archive…**'],
        ];
        expect(steps).toHaveLength(actions.length);
        actions.forEach((texts, index) => {
            texts.forEach((text) => expect(steps[index]).toContain(text));
        });
    });

    it('leaves only the checks the call steps do not cover as human checks', () => {
        const [, list = ''] = guideSection('Gotchas').split('**Needs a human check.**');
        const checks = list.split('\n').filter((line) => line.startsWith('- '));
        expect(checks).toEqual([expect.stringContaining('Call <student>'), expect.stringContaining('Call settings')]);
    });

    it('says how a lane without Cloudflare still connects', () => {
        expect(guideSection('Gotchas')).toMatch(/STUN-only/);
    });
});

const fixturePage = `
import { createRoot } from 'react-dom/client';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { LessonCallButton } from '@/features/call/LessonCallButton';
import { CallStartedNotice } from '@/features/call/CallStartedNotice';
import { useLessonCallEntry } from '@/features/call/useLessonCallEntry';
import { score, userId, plan, fault } from './backend';

function Score() {
    const owner = userId === score.owner;
    const entry = useLessonCallEntry({ userId, owner, rosterId: null });
    const missingButton = fault === 'missing-button' && entry.seat === 'teacher';
    return <>
        <header>
            <span id="plan">{plan}</span>
            <h1>{score.title}</h1>
            {owner ? <a href={'/join/' + score.id}>Share</a> : score.members.includes(userId) && <span>Sharing</span>}
            {!missingButton && <LessonCallButton entry={entry} studentName={null} />}
            {fault === 'leak' && !owner && <button>Join call</button>}
        </header>
        <CallStartedNotice />
    </>;
}
GlobalWorkerOptions.workerSrc = worker;
const pdf = await getDocument({ url: '/test-score.pdf' }).promise;
const page = await pdf.getPage(1);
const canvas = document.querySelector('canvas');
const viewport = page.getViewport({ scale: 0.5 });
canvas.width = viewport.width;
canvas.height = viewport.height;
await page.render({ canvas, viewport }).promise;
createRoot(document.getElementById('root')).render(<Score />);
`;

const fixtureBackend = `
export const { score, userId, plan, fault } = await (await fetch('/api' + location.pathname)).json();
export const useEntitlements = id => ({
    entitlements: id && plan ? { user_id: userId, tier: plan.toLowerCase() } : null,
});
`;

const startVite = async (dir: string) => {
    const config = join(dir, 'vite.config.mjs');
    const vite = spawn(process.execPath, [join(process.cwd(), 'node_modules/vite/bin/vite.js'), '--config', config], {
        cwd: dir,
        env: { PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(async () => {
        if (vite.exitCode === null && vite.signalCode === null) {
            vite.kill();
            await once(vite, 'exit');
        }
    });
    writeFileSync(join(dir, 'vite.pid'), String(vite.pid));
    for await (const line of createInterface({ input: vite.stdout })) {
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (url) {
            const { origin, port } = new URL(url[0]);
            return { dir, vite, origin, probe: () => probeBuild(process.cwd(), dir, port) };
        }
    }
    throw new Error('Vite exited before serving the fixture');
};

type Lane = Awaited<ReturnType<typeof startVite>>;

const startLane = (flag: '0' | '1') => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lesson-browser-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const root = process.cwd();
    symlinkSync(join(root, 'e2e-fixtures/test-score.pdf'), join(dir, 'test-score.pdf'));
    symlinkSync(join(root, 'src'), join(dir, 'src'), 'dir');
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const config = {
        cacheDir: join(dir, 'cache'),
        server: { host: '127.0.0.1', hmr: false, watch: null, fs: { allow: [dir, root] } },
        resolve: {
            alias: {
                '@/features/billing/useEntitlements': join(dir, 'backend.js'),
                '@': join(root, 'src'),
            },
        },
    };
    writeFileSync(join(dir, 'vite.config.mjs'), 'export default ' + JSON.stringify(config));
    writeFileSync(join(dir, '.env.development.local'), 'VITE_FEATURE_LESSON_CALL=' + flag + '\n');
    writeFileSync(
        join(dir, 'index.html'),
        '<div id="root"></div><canvas></canvas><script type="module" src="/score.jsx"></script>',
    );
    writeFileSync(join(dir, 'score.jsx'), fixturePage);
    writeFileSync(join(dir, 'backend.js'), fixtureBackend);
    return startVite(dir);
};

const restartLane = async (lane: Lane) => {
    lane.vite.kill();
    await once(lane.vite, 'exit');
    return startVite(lane.dir);
};

const chrome =
    process.env.CLEFFY_UI_CHROMIUM ||
    ['/usr/bin/google-chrome', '/usr/bin/chromium', chromium.executablePath()].find(existsSync) ||
    chromiumPath();

describe.skipIf(!chrome && !process.env.CI)('local lesson entry in Chromium', { timeout: 60_000 }, () => {
    let browser: Browser;
    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: chrome });
    }, 60_000);
    afterAll(async () => browser?.close());

    const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
    const share = (page: Page) => page.getByRole('link', { name: 'Share' });
    const shareLink = (page: Page) => share(page).evaluate((link: HTMLAnchorElement) => link.href);
    const evidence = async (page: Page, title: string) => {
        await page.getByRole('heading', { name: title, exact: true }).waitFor();
        return {
            contextId: String(browser.contexts().indexOf(page.context())),
            docUrl: page.url(),
            scoreLoaded: await page.locator('canvas').isVisible(),
            owner: await share(page).isVisible(),
            plan: await page.locator('#plan').innerText(),
        };
    };
    const counts = async (page: Page) => ({
        lessonCallCount: await button(page, 'Lesson call').count(),
        joinCallCount: await button(page, 'Join call').count(),
        callStartedNoticeCount: await page.getByText(/started a lesson call/).count(),
    });

    type Fault = 'no-plan' | 'missing-button' | 'leak';

    const scoreFixture = (lane: Lane, fault?: Fault) => {
        const sharedScore = { id: 'duet', owner: 'teacher', title: 'Duet', members: new Set<string>() };
        const freeScore = { id: 'solo', owner: 'free', title: 'Solo', members: new Set<string>() };
        const productFailures: string[] = [];
        const open = async (ownScore: typeof sharedScore) => {
            const userId = ownScore.owner;
            const page = await browser.newPage({ baseURL: lane.origin });
            onTestFinished(() => page.close());
            page.setDefaultTimeout(10_000);
            page.on('pageerror', (error) => productFailures.push(error.message));
            await page.route('**/*', async (route) => {
                const { origin, pathname } = new URL(route.request().url());
                if (origin !== lane.origin) return route.abort();
                const score = [sharedScore, freeScore].find(({ id }) => pathname.endsWith('/' + id));
                if (score && pathname.startsWith('/join/')) {
                    score.members.add(userId);
                    return route.fulfill({ status: 302, headers: { location: '/doc/' + score.id } });
                }
                if (score && pathname.startsWith('/api/doc/')) {
                    const plan = userId === 'free' ? 'Free' : fault === 'no-plan' ? null : 'Teacher';
                    const doc = { ...score, members: [...score.members] };
                    return route.fulfill({ json: { score: doc, userId, plan, fault } });
                }
                return route.continue();
            });
            await page.goto('/doc/' + ownScore.id);
            return page;
        };
        return { sharedScore, freeScore, productFailures, open };
    };

    const observeRoles = async (lane: Lane, fault?: Fault): Promise<LessonTrace> => {
        const start = await lane.probe();
        const doctor = (await fetch(lane.origin)).ok;
        const { sharedScore, freeScore, productFailures, open } = scoreFixture(lane, fault);
        const attempts: TeacherAttempt[] = [];
        const tryOwner = async () => {
            const page = await open(sharedScore);
            const facts = await evidence(page, sharedScore.title);
            const lesson = button(page, 'Lesson call');
            const buttonVisible = await lesson.isVisible();
            const dialog = page.getByRole('dialog', { name: 'Lesson call' });
            if (buttonVisible) {
                await lesson.click();
                await dialog.getByText('Open a student’s copy of this score to call them.').waitFor();
            }
            attempts.push({ ...facts, buttonVisible, dialogOpened: await dialog.isVisible() });
            if (buttonVisible) {
                await page.keyboard.press('Escape');
                await dialog.waitFor({ state: 'hidden' });
            }
            return page;
        };
        let teacher = await tryOwner();
        if (start.flag === '1' && attempts[0]?.plan === 'Teacher' && !attempts[0].dialogOpened) {
            teacher = await tryOwner();
        }
        const free = await open(freeScore);
        const freeOwner = { ...(await evidence(free, freeScore.title)), ...(await counts(free)) };
        const shared = await shareLink(teacher);
        await teacher.goto(await shareLink(free));
        await evidence(teacher, freeScore.title);
        for (const name of ['Lesson call', 'Join call']) {
            if (await button(teacher, name).isVisible()) productFailures.push(name + ' visible to Teacher as member');
        }
        await free.goto(shared);
        const member = {
            ...(await evidence(free, sharedScore.title)),
            ...(await counts(free)),
            membershipConfirmed:
                sharedScore.members.has(freeScore.owner) &&
                (await free.getByText('Sharing', { exact: true }).isVisible()),
        };
        const end = await lane.probe();
        return { build: { start, end }, doctor, teacher: { attempts }, member, freeOwner, productFailures };
    };

    const expectBlockedAbsences = (verdict: LessonVerdict, overall: 'BLOCKED' | 'FAIL' = 'BLOCKED') => {
        expect(verdict.overall).toBe(overall);
        expect([verdict.freeOwner.status, verdict.member.status]).toEqual(['BLOCKED', 'BLOCKED']);
    };

    it('role-pair: credits both absences only alongside a Teacher dialog on the shared score', async () => {
        const lane = await startLane('1');
        const trace = await observeRoles(lane);
        const verdict = lessonVerdict(trace);
        console.log(JSON.stringify({ trace, verdict }));
        expect(trace.build.end).toEqual(trace.build.start);
        expect(trace.build.start).toEqual({ pid: String(lane.vite.pid), flag: '1', sameCheckout: true });
        const [owner] = trace.teacher.attempts;
        expect(owner).toMatchObject({
            plan: 'Teacher',
            owner: true,
            scoreLoaded: true,
            buttonVisible: true,
            dialogOpened: true,
        });
        expect(trace.member).toMatchObject({
            docUrl: owner?.docUrl,
            owner: false,
            scoreLoaded: true,
            membershipConfirmed: true,
        });
        expect(trace.member.contextId).not.toBe(owner?.contextId);
        expect(trace.freeOwner).toMatchObject({ plan: 'Free', owner: true, scoreLoaded: true });
        expect(trace.freeOwner.docUrl).not.toBe(owner?.docUrl);
        expect(trace.freeOwner.contextId).toBe(trace.member.contextId);
        expect(verdict).toMatchObject({
            overall: 'BLOCKED',
            entry: { status: 'PASS' },
            member: { status: 'PASS' },
            freeOwner: { status: 'PASS' },
            call: { status: 'BLOCKED', reason: 'call-not-run' },
        });
        for (const change of [
            teacher({ dialogOpened: false }),
            teacher({ scoreLoaded: false }),
            (t: LessonTrace) => void (t.build.end.pid = null),
        ]) {
            const incomplete = structuredClone(trace);
            change(incomplete);
            expectBlockedAbsences(lessonVerdict(incomplete));
        }
        for (const change of [
            { membershipConfirmed: false },
            { docUrl: trace.freeOwner.docUrl },
            { contextId: owner?.contextId },
        ]) {
            const unpaired = lessonVerdict({ ...trace, member: { ...trace.member, ...change } });
            expect(unpaired.member.status).toBe('BLOCKED');
            expect(unpaired.freeOwner.status).toBe('PASS');
        }
    });

    it('flag-matrix: blocks off and stale builds until Vite restarts with the flag on', async () => {
        const off = await startLane('0');
        const first = await observeRoles(off);
        writeFileSync(join(off.dir, '.env.development.local'), 'VITE_FEATURE_LESSON_CALL=1\n');
        const stale = await observeRoles(off);
        for (const trace of [first, stale]) {
            expect(trace.build.start).toEqual({ pid: String(off.vite.pid), flag: '0', sameCheckout: true });
            expect(trace.build.end).toEqual(trace.build.start);
            expect(trace.teacher.attempts[0]?.buttonVisible).toBe(false);
            expect(trace.member.joinCallCount).toBe(0);
            expect(trace.freeOwner.lessonCallCount).toBe(0);
            const verdict = lessonVerdict(trace);
            expect(verdict.entry).toEqual({ status: 'BLOCKED', reason: 'unverified-build-or-flag' });
            expectBlockedAbsences(verdict);
        }
        const on = await restartLane(off);
        const enabled = await observeRoles(on);
        expect(enabled.build.start.pid).not.toBe(stale.build.end.pid);
        expect(enabled.build.start.flag).toBe('1');
        expect(lessonVerdict(enabled)).toMatchObject({
            entry: { status: 'PASS' },
            freeOwner: { status: 'PASS' },
            member: { status: 'PASS' },
        });
        for (const start of [stale.build.start, { ...enabled.build.start, flag: null }]) {
            expectBlockedAbsences(lessonVerdict({ ...enabled, build: { start, end: enabled.build.end } }));
        }
    });

    it('flag-matrix: separates an unavailable plan from a repeated owner regression', async () => {
        const lane = await startLane('1');
        const unavailable = await observeRoles(lane, 'no-plan');
        expect(unavailable.teacher.attempts[0]?.plan).toBe('');
        const blocked = lessonVerdict(unavailable);
        expect(blocked.entry).toEqual({ status: 'BLOCKED', reason: 'missing-teacher-prerequisite' });
        expectBlockedAbsences(blocked);
        const regression = await observeRoles(lane, 'missing-button');
        expect(regression.productFailures).toEqual([]);
        expect(regression.member.membershipConfirmed).toBe(true);
        expect(new Set(regression.teacher.attempts.map(({ contextId }) => contextId)).size).toBe(2);
        for (const attempt of regression.teacher.attempts) {
            expect(attempt).toMatchObject({ plan: 'Teacher', scoreLoaded: true, owner: true, buttonVisible: false });
        }
        const failed = lessonVerdict(regression);
        expect(failed.entry).toEqual({ status: 'FAIL', reason: 'repeated-owner-miss' });
        expectBlockedAbsences(failed, 'FAIL');
    });

    it('flag-matrix: preserves forbidden member controls and product failures even with the flag off', async () => {
        const trace = await observeRoles(await startLane('0'), 'leak');
        expect(lessonVerdict(trace)).toMatchObject({
            overall: 'FAIL',
            entry: { status: 'BLOCKED' },
            member: { status: 'FAIL', reason: 'forbidden-control-visible' },
            productFailures: ['Join call visible to Teacher as member'],
        });
    });
});
