import assert from 'node:assert/strict';

import { createServer } from 'vite';

import { API, BASE, SHOTS, STUB_USER, close, login, open, stubApi } from './uifuzz.mjs';

const student = {
    id: '00000000-0000-4000-8000-000000000002',
    teacher_id: STUB_USER.id,
    student_user_id: '00000000-0000-4000-8000-000000000003',
    display_name: 'Leo Martin',
    auth_method: 'code',
    username: null,
    claimed_at: null,
    archived_at: null,
};
const codes = { create: 'K7QM-2HXP-9RTD', reset: 'R3TN-7WHA-6XQP' };
const failure = 'Could not share from this device. Copy the message, or use Email or Text.';

async function issue(page, kind) {
    const actions = [];
    await stubApi(page, {
        '/managed_students': () => (actions.length ? [student] : []),
        '/student-provision': (_, request) => {
            const { action } = request.postDataJSON();
            actions.push(action);
            return {
                student: { id: student.id, displayName: student.display_name, studentUserId: student.student_user_id },
                loginCode: codes[action],
            };
        },
    });
    await page.addInitScript(
        (name) => {
            window.writes = [];
            Object.defineProperty(navigator, 'clipboard', {
                value: { writeText: async (text) => window.writes.push(text) },
            });
            navigator.share = async ({ text }) => {
                window.shared = text;
                throw new window.DOMException('Share failed', name);
            };
        },
        kind === 'create' ? 'DataError' : 'NotAllowedError',
    );
    await login(page);
    await page.goto(BASE + '/students');
    await page.getByRole('button', { name: 'Add student' }).first().click();
    const form = page.getByRole('dialog', { name: 'Add a student' });
    await form.getByLabel('Student name').fill(student.display_name);
    await form.getByRole('radio', { name: /Setup code/ }).check();
    await form.getByRole('combobox').selectOption('US');
    await form.getByRole('checkbox').check();
    await form.getByRole('button', { name: 'Add student' }).click();
    const dialog = page.getByRole('dialog', { name: 'Setup card' });
    if (kind === 'reset') {
        await dialog.getByRole('button', { name: 'Done' }).click();
        await page.getByRole('link', { name: /Leo Martin/ }).click();
        await page.getByRole('button', { name: 'New setup code…' }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'New code' }).click();
    }
    await dialog.getByText(codes[kind], { exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    return { dialog, actions };
}

const bounds = (locator) =>
    locator.evaluate(async (element) => {
        const { boundingClientRect: box, intersectionRect: visible } = await new Promise((resolve) => {
            const observer = new window.IntersectionObserver(([entry]) => {
                observer.disconnect();
                resolve(entry);
            });
            observer.observe(element);
        });
        return {
            height: Math.round(box.height),
            visible: Math.round(visible.height),
            fits:
                box.width > 0 &&
                box.height > 0 &&
                visible.width >= box.width - 0.5 &&
                visible.height >= box.height - 0.5,
        };
    });

async function check(viewport, kind) {
    const { page, context } = await open(viewport);
    try {
        const { dialog, actions } = await issue(page, kind);
        const press = (name) => {
            const button = dialog.getByRole('button', { name, exact: true });
            return viewport === 'iphone-14' ? button.tap() : button.click();
        };
        await press('Share');
        const error = dialog.getByText(failure, { exact: true });
        await error.waitFor();
        const [message, copy] = await Promise.all([
            bounds(error),
            bounds(dialog.getByRole('button', { name: 'Copy' })),
        ]);
        const { width, height } = page.viewportSize();
        const label = `${width}x${height}-${kind}`;
        assert.equal(await page.evaluate(() => window.writes.length), 0);
        await error.evaluate((element) => Promise.all(element.getAnimations().map((a) => a.finished)));
        await page.screenshot({
            path: `${SHOTS}/${label}.png`,
            mask: [dialog.getByText(codes[kind], { exact: true })],
            scale: 'css',
        });
        await press('Copy');
        await dialog.getByRole('button', { name: 'Copied' }).waitFor();
        assert.equal(await error.count(), 0);
        assert.ok(
            await page.evaluate(
                (code) =>
                    window.shared.includes(code) && window.writes.length === 1 && window.writes[0] === window.shared,
                codes[kind],
            ),
        );
        assert.deepEqual(actions, kind === 'create' ? ['create'] : ['create', 'reset']);
        const fits = message.fits && copy.fits;
        console.log(
            `${label} error ${message.visible}/${message.height}px Copy ${copy.visible}/${copy.height}px ` +
                `writes 0 → 1 matching, Copied, issues ${actions.join('+')} ${fits ? 'PASS' : 'CLIPPED'}`,
        );
        return fits;
    } finally {
        await context.close();
    }
}

const { hostname, port } = new URL(BASE);
assert.ok(['127.0.0.1', 'localhost'].includes(hostname));
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(API).hostname));
process.env.VITE_SUPABASE_URL = API;
process.env.VITE_SUPABASE_ANON_KEY = 'synthetic';
const server = await createServer({ server: { host: hostname, port: Number(port), strictPort: true } });
try {
    await server.listen();
    for (const viewport of ['iphone-14', 'desktop-1440']) {
        for (const kind of ['create', 'reset']) {
            if (!(await check(viewport, kind))) process.exitCode = 1;
        }
    }
} finally {
    await close();
    await server.close();
}
