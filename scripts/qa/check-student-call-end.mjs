// Ends a connected lesson call from the teacher's page and checks the student's
// window through dismissal. Steps 1-10 of
// .claude/skills/verify-cleffy/features/lesson-calls.md prepare the two pages.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { errors } from 'playwright';

const SAMPLE_GAP_MS = 700;

// includeHidden: a collapsed window is hidden but its call is still running.
const callWindow = (page) => page.getByRole('region', { name: 'Lesson call', exact: true, includeHidden: true });

const happened = async (action) => {
    try {
        await action;
        return true;
    } catch (error) {
        if (error instanceof errors.TimeoutError) return false;
        throw error;
    }
};

const readRemoteVideo = (page) =>
    callWindow(page).evaluateAll((windows) => {
        const video = windows[0]?.querySelector('video');
        return video
            ? {
                  paused: video.paused,
                  readyState: video.readyState,
                  videoWidth: video.videoWidth,
                  currentTime: video.currentTime,
              }
            : null;
    });

const measureConnection = async (page) => {
    const first = await readRemoteVideo(page);
    await page.waitForTimeout(SAMPLE_GAP_MS);
    const second = await readRemoteVideo(page);
    const connected =
        (await callWindow(page)
            .getByRole('img', { name: /^Connected/ })
            .count()) === 1;
    const advancing =
        first !== null &&
        second !== null &&
        !second.paused &&
        second.readyState >= 2 &&
        second.videoWidth > 0 &&
        second.currentTime > first.currentTime;
    return { connected, advancing, samples: [first, second] };
};

const names = (locator) =>
    locator.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('aria-label') ?? element.textContent.trim()),
    );

/**
 * Status is BLOCKED when the call was not connected, so nothing was ended.
 * `teacherName` is the name the student sees; leave it out when the account has none.
 */
export const checkStudentCallEnd = async ({
    teacher,
    student,
    teacherName = 'Your teacher',
    pageControl,
    pageResult,
    evidenceDir,
    timeout = 20_000,
}) => {
    mkdirSync(evidenceDir, { recursive: true });
    const screenshot = (name) => student.screenshot({ path: join(evidenceDir, name), animations: 'disabled' });
    const finish = (result) => {
        writeFileSync(join(evidenceDir, 'student-call-end.json'), `${JSON.stringify(result, null, 2)}\n`);
        return result;
    };

    const [teacherSide, studentSide] = await Promise.all([measureConnection(teacher), measureConnection(student)]);
    const connection = { teacher: teacherSide, student: studentSide };
    await screenshot('student-connected.png');
    const notConnected = Object.entries(connection)
        .filter(([, side]) => !side.connected || !side.advancing)
        .map(([side]) => `${side} is not connected with an advancing remote video`);
    if (notConnected.length > 0) return finish({ status: 'BLOCKED', problems: notConnected, connection });

    await callWindow(teacher).getByRole('button', { name: 'Leave', exact: true }).click({ timeout });
    await teacher.getByRole('menuitem', { name: 'End call for both', exact: true }).click({ timeout });

    const problems = [];
    const teacherWindowGone = await happened(callWindow(teacher).waitFor({ state: 'detached', timeout }));
    if (!teacherWindowGone) problems.push('the teacher window stayed open');

    const studentWindow = callWindow(student);
    const notice = studentWindow.getByText(/ended the call\.$/);
    const noticeShown = await happened(notice.waitFor({ timeout }));
    const ended = {
        message: noticeShown ? (await notice.textContent()).trim() : null,
        videoCount: await studentWindow.locator('video').count(),
        buttons: await names(studentWindow.getByRole('button')),
        links: await names(studentWindow.getByRole('link')),
    };
    await screenshot('student-ended.png');
    const expected = `${teacherName} ended the call.`;
    if (ended.message !== expected)
        problems.push(`the notice reads ${JSON.stringify(ended.message)}, not "${expected}"`);
    if (ended.videoCount > 0) problems.push(`${ended.videoCount} video left in the student window`);
    const actions = [...ended.buttons, ...ended.links];
    if (actions.length !== 1 || ended.buttons[0] !== 'Close') {
        problems.push(`the student window offers ${JSON.stringify(actions)}, not only a Close button`);
    }

    const close = studentWindow.getByRole('button', { name: 'Close', exact: true });
    const closePressed = await happened(close.click({ timeout }));
    const studentWindowGoneAfterClose =
        closePressed && (await happened(studentWindow.waitFor({ state: 'detached', timeout })));
    await screenshot('student-closed.png');
    if (!studentWindowGoneAfterClose) problems.push('the student window stayed open after Close');

    const pageUsable =
        (await happened(pageControl.click({ timeout }))) && (await happened(pageResult.waitFor({ timeout })));
    if (!pageUsable) problems.push('the page under the student window did not respond');

    return finish({
        status: problems.length > 0 ? 'FAIL' : 'PASS',
        problems,
        connection,
        ended,
        end: { teacherWindowGone, studentEndedNotice: ended.message === expected, studentWindowGoneAfterClose },
        pageUsable,
    });
};
