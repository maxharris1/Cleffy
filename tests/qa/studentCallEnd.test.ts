// @vitest-environment node
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { checkStudentCallEnd } from '../../scripts/qa/check-student-call-end.mjs';

/**
 * Stand-in pages: these show what the check accepts and rejects, not that
 * Cleffy's call ends properly, which needs the lesson-calls journey.
 * CallWindow.test.tsx pins the same names in the app.
 */

interface Defects {
    message?: string;
    extra?: string;
    keepsVideo?: boolean;
    closeDoesNothing?: boolean;
    closeOnlyHides?: boolean;
    teacherStays?: boolean;
    coversPage?: boolean;
    stillVideo?: boolean;
}

const PAGE = `<!doctype html>
<main><button id="menu">Assignments</button><h1 hidden>Your pieces.</h1></main>
<section aria-label="Lesson call" style="position:fixed;right:24px;bottom:24px;width:320px">
    <span role="img" aria-label="Connected directly"></span>
    <video autoplay muted playsinline></video>
    <button id="leave">Leave</button>
</section>
<div role="menu" hidden><button role="menuitem">End call for both</button></div>
<script>
    document.querySelector('#menu').onclick = () => { document.querySelector('h1').hidden = false; };
    document.querySelector('#leave').onclick = () => { document.querySelector('[role=menu]').hidden = false; };
</script>`;

const playRemoteVideo = (page: Page, still = false) =>
    page.evaluate(async (paused) => {
        const canvas = document.createElement('canvas');
        const paint = canvas.getContext('2d');
        let tick = 0;
        setInterval(() => {
            if (!paint) return;
            paint.fillStyle = tick++ % 2 ? 'red' : 'blue';
            paint.fillRect(0, 0, canvas.width, canvas.height);
        }, 50);
        const video = document.querySelector('video');
        if (!video) throw new Error('no video');
        video.srcObject = canvas.captureStream();
        await video.play();
        if (paused) video.pause();
    }, still);

const showEnded = (page: Page, defects: Defects) =>
    page.evaluate((fault) => {
        const section = document.querySelector('section');
        if (!section) throw new Error('no call window');
        const video = section.querySelector('video');
        section.innerHTML = `<div role="alert"><p>${fault.message ?? 'Your teacher ended the call.'}</p><button>Close</button>${fault.extra ?? ''}</div>`;
        if (fault.keepsVideo && video) section.append(video);
        section.querySelector('button')?.addEventListener('click', () => {
            if (fault.closeOnlyHides) section.hidden = true;
            else if (!fault.closeDoesNothing) section.remove();
            if (fault.coversPage) {
                document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>');
            }
        });
    }, defects);

// Undefined leaves the choice to Playwright, whose own headless build is installed beside executablePath().
const chrome = process.env.CLEFFY_UI_CHROMIUM || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const hasBrowser = !!chrome || existsSync(chromium.executablePath());

describe.skipIf(!hasBrowser && !process.env.CI)('checkStudentCallEnd', { timeout: 60_000 }, () => {
    let browser: Browser;
    let evidenceDir: string;

    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: chrome });
    }, 60_000);
    afterAll(async () => browser?.close());
    beforeEach(() => {
        evidenceDir = mkdtempSync(join(tmpdir(), 'student-call-end-'));
    });
    afterEach(async () => {
        await Promise.all(browser.contexts().map((context) => context.close()));
        rmSync(evidenceDir, { recursive: true, force: true });
    });

    const run = async (defects: Defects = {}, teacherName?: string) => {
        const openPage = async () => {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(PAGE);
            return page;
        };
        const [teacher, student] = await Promise.all([openPage(), openPage()]);
        await Promise.all([playRemoteVideo(teacher), playRemoteVideo(student, defects.stillVideo)]);
        await teacher.exposeFunction('endForStudent', () => showEnded(student, defects));
        await teacher.evaluate((stays) => {
            const { endForStudent } = window as unknown as { endForStudent: () => Promise<void> };
            document.querySelector('[role=menuitem]')?.addEventListener('click', () => {
                if (!stays) document.querySelector('section')?.remove();
                void endForStudent();
            });
        }, defects.teacherStays);
        return checkStudentCallEnd({
            teacher,
            student,
            teacherName,
            pageControl: student.getByRole('button', { name: 'Assignments', exact: true }),
            pageResult: student.getByRole('heading', { name: 'Your pieces.', exact: true }),
            evidenceDir,
            timeout: 2_000,
        });
    };

    it('accepts one message, no video and a Close button that dismisses the window', async () => {
        const result = await run();
        expect(result).toMatchObject({
            status: 'PASS',
            problems: [],
            connection: {
                teacher: { connected: true, advancing: true },
                student: { connected: true, advancing: true },
            },
            ended: { message: 'Your teacher ended the call.', videoCount: 0, buttons: ['Close'], links: [] },
            end: { teacherWindowGone: true, studentEndedNotice: true, studentWindowGoneAfterClose: true },
            pageUsable: true,
        });
        expect(JSON.parse(readFileSync(join(evidenceDir, 'student-call-end.json'), 'utf8'))).toEqual(result);
        expect(readdirSync(evidenceDir).sort()).toEqual([
            'student-call-end.json',
            'student-closed.png',
            'student-connected.png',
            'student-ended.png',
        ]);
    });

    it('accepts the teacher’s displayed name', async () => {
        expect(await run({ message: 'Clara ended the call.' }, 'Clara')).toMatchObject({ status: 'PASS' });
    });

    it.each<[string, Defects, string]>([
        ['an extra button', { extra: '<button>Try again</button>' }, 'offers ["Close","Try again"]'],
        ['an extra link', { extra: '<a href="/pricing">View plans</a>' }, 'offers ["Close","View plans"]'],
        ['a lingering video', { keepsVideo: true }, '1 video left in the student window'],
        ['a window that stays open after Close', { closeDoesNothing: true }, 'student window stayed open after Close'],
        ['a window that Close only hides', { closeOnlyHides: true }, 'student window stayed open after Close'],
        ['another name', { message: 'Ana ended the call.' }, 'the notice reads "Ana ended the call."'],
        ['another message', { message: 'The call dropped.' }, 'the notice reads null'],
        ['a teacher window that stays', { teacherStays: true }, 'the teacher window stayed open'],
        ['a page left covered', { coversPage: true }, 'the page under the student window did not respond'],
    ])('rejects %s', async (_name, defects, problem) => {
        const result = await run(defects);
        expect(result.status).toBe('FAIL');
        expect(result.problems).toEqual([expect.stringContaining(problem)]);
    });

    it('is blocked, and ends nothing, when a remote video does not advance', async () => {
        const result = await run({ stillVideo: true });
        expect(result.status).toBe('BLOCKED');
        expect(result.problems).toEqual(['student is not connected with an advancing remote video']);
        expect(result.ended).toBeUndefined();
    });
});
