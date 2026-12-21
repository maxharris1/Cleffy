// @vitest-environment node
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

interface LessonTrace {
    build: { start: BuildProbe; end: BuildProbe };
    doctor: boolean;
    teacher: { attempts: TeacherAttempt[] };
    freeOwner: AbsenceCheck & { plan: string };
    member: AbsenceCheck & { membershipConfirmed: boolean };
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
    callOnly: string;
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
            callOnly: 'needs-human-check',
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
        expect(lessonVerdict({})).toMatchObject({ overall: 'BLOCKED', callOnly: 'needs-human-check' });
    });
});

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

    it('probes the live Vite for the served flag and checkout without printing its keys', async () => {
        const config = join(lane, 'vite.config.mjs');
        writeFileSync(config, `loadConfigFromFile(env, undefined, ${JSON.stringify(repo)});`);
        const vite = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--config', config]);
        const served = { VITE_FEATURE_LESSON_CALL: '1', VITE_SUPABASE_ANON_KEY: 'anon-key-value' };
        const app = createServer((request, response) => {
            response.end(request.url === '/src/lib/features.ts' ? `import.meta.env = ${JSON.stringify(served)};` : '');
        });
        await new Promise<void>((ready) => app.listen(0, '127.0.0.1', ready));
        const probe = async (cwd: string): Promise<unknown> => {
            const { stdout } = await promisify(execFile)('bash', ['-c', guideBlock('bash', 'vite.pid')], {
                cwd,
                env: {
                    ...process.env,
                    CLEFFY_QA_LANE_DIR: lane,
                    CLEFFY_QA_APP_PORT: String((app.address() as AddressInfo).port),
                },
            });
            expect(stdout).not.toContain('anon-key-value');
            return JSON.parse(stdout);
        };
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

    it('keeps the four idle steps', () => {
        const steps = guideSection('Playwright steps')
            .split(/^(?=\d+\. )/m)
            .filter((step) => /^\d+\. /.test(step));
        const actions = [
            ['qa-gift@cleffy.test', 'Open a student’s copy of this score to call them.', '/join/<token>'],
            ['qa-new@cleffy.test', 'no button named `Lesson call`', 'Create link & copy'],
            ['`qa-gift` context', 'none named `Join call`'],
            ['`qa-new` context', 'exact `/doc/<id>` URL', 'started a lesson call'],
        ];
        actions.forEach((texts, index) => {
            texts.forEach((text) => expect(steps[index]).toContain(text));
        });
    });

    it('lists every invitation and active-call check as a human check', () => {
        const [, list = ''] = guideSection('Gotchas').split('**Needs an actual invitation or active call.**');
        expect(list).toContain('needs a human check');
        expect(list).toContain('An idle screen never counts as proof');
        const checks = list.split('\n').filter((line) => line.startsWith('- '));
        const expected = [
            'Call <student>',
            'Join call',
            'started a lesson call',
            'remote video',
            'In call · 2',
            'End call',
            'second, non-invited student',
        ];
        expect(checks).toHaveLength(expected.length);
        expected.forEach((text, index) => expect(checks[index]).toContain(text));
    });
});
