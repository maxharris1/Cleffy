import { pricingScreenshots } from '../qa/pricingScreenshots';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { audit, VIEWPORTS } from '../../scripts/ui/uifuzz.mjs';

/**
 * Student A's assigned copy, driven in Chrome against the production build on
 * the local stack (#345). The build must already be in dist/, made with
 * VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY pointing at the stack, so its
 * service worker can serve the offline reload. CI's stack-tests job runs:
 *
 *     VITE_SUPABASE_URL=$API_URL VITE_SUPABASE_ANON_KEY=$ANON_KEY npx vite build
 *     CLEFFY_REQUIRE_LOCAL_DB=1 CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome \
 *     CLEFFY_LOCAL_SUPABASE_URL=... CLEFFY_LOCAL_ANON_KEY=... CLEFFY_LOCAL_SERVICE_ROLE_KEY=... \
 *     CLEFFY_E2E_EVIDENCE_DIR=e2e-evidence npx vitest run tests/student/studentCopyBrowser.test.ts
 *
 * Screenshots and journey.log land in CLEFFY_E2E_EVIDENCE_DIR.
 */

const URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const SERVICE_KEY = process.env.CLEFFY_LOCAL_SERVICE_ROLE_KEY ?? '';
const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';
const EVIDENCE = process.env.CLEFFY_E2E_EVIDENCE_DIR ?? '/tmp/cleffy-e2e-evidence/student-copy';

const state = vi.hoisted(() => ({ client: null as SupabaseClient | null }));
vi.mock('@/lib/supabase', () => ({ getSupabase: () => state.client }));

import { createNote, todayIsoDate } from '@/features/notes/notesService';

const PDF_BYTES = new Uint8Array(readFileSync('e2e-fixtures/one-page-score.pdf'));
const NOTE = 'Slow the left hand in bar 12';
const TITLE = 'Bach — Minuet in G';
const ageGate = { country: 'US', min_age: 13, source: 'self', v: 1 };
const COMMITTED = 'canvas[data-ink-layer=committed]';

const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    console.log(`[student-copy] ${stamped}`);
    appendFileSync(join(EVIDENCE, 'journey.log'), `${stamped}\n`);
};

const client = (key: string) => createClient(URL, key, { auth: { persistSession: false, autoRefreshToken: false } });

const inkPixels = (page: Page) =>
    page.$eval(COMMITTED, (el) => {
        const canvas = el as HTMLCanvasElement;
        if (canvas.width === 0) return 0;
        const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
        let n = 0;
        for (let p = 3; p < data.length; p += 4) if (data[p]! > 0) n++;
        return n;
    });

const waitForInk = (page: Page, min: number) =>
    page.waitForFunction(
        ([selector, least]) => {
            const canvas = document.querySelector(selector as string) as HTMLCanvasElement | null;
            if (!canvas || canvas.width === 0) return false;
            const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
            let n = 0;
            for (let p = 3; p < data.length; p += 4) if (data[p]! > 0) n++;
            return n >= (least as number);
        },
        [COMMITTED, min] as const,
        { timeout: 30_000 },
    );

describe.skipIf(!REQUIRED && (!URL || !ANON_KEY || !SERVICE_KEY || !CHROMIUM))(
    "A student's assigned copy in Chrome on the local stack",
    () => {
        let admin: SupabaseClient;
        let server: PreviewServer;
        let browser: Browser;
        let app = '';
        const users: string[] = [];
        const docs: string[] = [];
        let teacherId = '';
        let originalId = '';
        let copyA = '';
        let copyB = '';
        let password = '';
        let emailA = '';
        const teacherEmail = `student-copy-browser-${randomUUID()}@example.invalid`;

        const createAccount = async (email: string, appMetadata: Record<string, unknown>, name: string) => {
            const { data, error } = await admin.auth.admin.createUser({
                email,
                password,
                email_confirm: true,
                app_metadata: appMetadata,
                user_metadata: { age_gate: ageGate, display_name: name },
            });
            expect(error).toBeNull();
            users.push(data.user!.id);
            return data.user!.id;
        };

        const createStudent = async (name: string) => {
            const tag = randomUUID().replaceAll('-', '').slice(0, 12);
            const email = `cbrw-${tag}@students.cleffy.app`;
            const id = await createAccount(email, { user_type: 'student' }, name);
            const { error } = await admin.from('managed_students').insert({
                id: randomUUID(),
                teacher_id: teacherId,
                student_user_id: id,
                display_name: name,
                login_code_hash: null,
                auth_method: 'code',
                username: `cbrw_${tag}`,
                claimed_at: new Date().toISOString(),
            });
            expect(error).toBeNull();
            return { id, email };
        };

        const signIn = async (email: string) => {
            const user = client(ANON_KEY);
            const { data, error } = await user.auth.signInWithPassword({ email, password });
            expect(error).toBeNull();
            return { user, session: data.session! };
        };

        const signedInContext = async (email: string, options: BrowserContextOptions = {}) => {
            const { session } = await signIn(email);
            const context = await browser.newContext({
                viewport: { width: 1280, height: 900 },
                acceptDownloads: true,
                ...options,
            });
            const key = `sb-${new globalThis.URL(URL).hostname.split('.')[0]}-auth-token`;
            await context.addInitScript(
                ([storageKey, value]) => {
                    if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, value);
                },
                [key, JSON.stringify(session)] as const,
            );
            return context;
        };

        const watch = (page: Page, name: string) => {
            page.on('pageerror', (err) => log(`${name} pageerror: ${err.message.slice(0, 200)}`));
            page.on('console', (msg) => {
                if (msg.type() === 'error') log(`${name} console.error: ${msg.text().slice(0, 200)}`);
            });
        };

        const shot = (page: Page, name: string) => page.screenshot({ path: join(EVIDENCE, `${name}.png`) });

        const marksOn = async (documentId: string) => {
            const { data, error } = await admin
                .from('annotations')
                .select('id')
                .eq('document_id', documentId)
                .is('deleted_at', null);
            expect(error).toBeNull();
            return data ?? [];
        };

        const openViewer = async (page: Page, documentId: string) => {
            await page.goto(`${app}/doc/${documentId}`);
            await page.waitForSelector(COMMITTED, { timeout: 30_000 });
            await page.getByRole('button', { name: 'Notes', exact: true }).waitFor({ timeout: 30_000 });
        };

        const draw = async (page: Page) => {
            const box = (await page.locator(COMMITTED).first().boundingBox())!;
            const x = box.x + box.width * 0.3;
            const y = box.y + box.height * 0.3;
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let i = 1; i <= 15; i++) {
                await page.mouse.move(x + i * 12, y + Math.sin(i / 2) * 30);
                await page.waitForTimeout(12);
            }
            await page.mouse.up();
        };

        beforeAll(async () => {
            if (!URL || !ANON_KEY || !SERVICE_KEY || !CHROMIUM) {
                throw new Error(
                    'CLEFFY_LOCAL_SUPABASE_URL, CLEFFY_LOCAL_ANON_KEY, CLEFFY_LOCAL_SERVICE_ROLE_KEY and CLEFFY_UI_CHROMIUM are required',
                );
            }
            mkdirSync(EVIDENCE, { recursive: true });
            admin = client(SERVICE_KEY);
            password = `pw-${randomUUID()}`;

            teacherId = await createAccount(teacherEmail, {}, 'Ada Davis');
            const subscription = await admin.from('subscriptions').insert({
                stripe_subscription_id: `sub_test_${teacherId}`,
                user_id: teacherId,
                tier: 'teacher',
                status: 'active',
                mode: 'test',
            });
            expect(subscription.error).toBeNull();
            const a = await createStudent('Leo Chen');
            const b = await createStudent('Clara Park');
            emailA = a.email;
            const { user: teacher } = await signIn(teacherEmail);

            originalId = randomUUID();
            docs.push(originalId);
            const inserted = await teacher.from('documents').insert({
                id: originalId,
                owner_id: teacherId,
                title: TITLE,
                storage_path: `${originalId}/original.pdf`,
            });
            expect(inserted.error).toBeNull();
            const uploaded = await teacher.storage
                .from('scores')
                .upload(`${originalId}/original.pdf`, new Blob([PDF_BYTES], { type: 'application/pdf' }));
            expect(uploaded.error).toBeNull();

            const assigned = await teacher.rpc('assign_copies', { p_document: originalId, p_students: [a.id, b.id] });
            expect(assigned.error).toBeNull();
            const copies = (assigned.data ?? []) as string[];
            docs.push(...copies);
            const given = await admin
                .from('assignments')
                .select('document_id, student_user_id')
                .in('document_id', copies);
            expect(given.error).toBeNull();
            copyA = given.data!.find((row) => row.student_user_id === a.id)!.document_id as string;
            copyB = given.data!.find((row) => row.student_user_id === b.id)!.document_id as string;

            state.client = teacher;
            await createNote(copyA, NOTE, todayIsoDate(), true, a.id);
            log(`seeded original ${originalId}, copy A ${copyA}, copy B ${copyB}, teacher note on copy A`);

            server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
            app = server.resolvedUrls!.local[0]!.replace(/\/$/, '');
            browser = await chromium.launch({ executablePath: CHROMIUM });
            log(`app ${app} (production build, local stack ${URL})`);
        }, 120_000);

        afterAll(async () => {
            await browser?.close();
            await server?.close();
            if (!admin) return;
            await admin.from('practice_notes').delete().in('document_id', docs);
            await admin.from('annotation_snapshots').delete().in('document_id', docs);
            await admin.from('annotations').delete().in('document_id', docs);
            await admin.from('assignments').delete().in('document_id', docs);
            await admin.from('document_members').delete().in('document_id', docs);
            await admin.from('documents').delete().in('id', docs.slice().reverse());
            if (originalId) await admin.storage.from('scores').remove([`${originalId}/original.pdf`]);
            await admin.from('managed_students').delete().eq('teacher_id', teacherId);
            for (const id of users) await admin.auth.admin.deleteUser(id);
        });

        it.each(['desktop-1440', 'ipad-portrait', 'iphone-14'] as const)(
            'opens a student copy from its original library tile on %s',
            async (viewport) => {
                const context = await signedInContext(teacherEmail, {
                    ...VIEWPORTS[viewport],
                    reducedMotion: 'reduce',
                });
                try {
                    const page = await context.newPage();
                    await page.goto(`${app}/library`);
                    const row = page.getByRole('button', { name: `2 student copies of ${TITLE}` });
                    await row.waitFor();
                    await row.evaluate((button) => button.scrollIntoView({ block: 'center' }));
                    await page.evaluate(() => document.fonts.ready);
                    expect(
                        await row.evaluate((button) => button.getBoundingClientRect().height),
                    ).toBeGreaterThanOrEqual(44);
                    await shot(page, `library-${viewport}-copies`);

                    await row.click();
                    const menu = page.getByRole('menu', { name: 'Switch copy' });
                    const leo = menu.getByRole('menuitem', { name: /Leo Chen/ });
                    await leo.waitFor();
                    expect(await leo.getAttribute('href')).toBe(`/doc/${copyA}`);
                    expect(await audit(page)).not.toContainEqual(
                        expect.objectContaining({ kind: 'page-horizontal-overflow' }),
                    );
                    await shot(page, `library-${viewport}-switcher`);
                    await leo.click();
                    await page.waitForURL(`${app}/doc/${copyA}`);
                    log(
                        `${viewport}: 2 copies on the original tile; selected Leo Chen and opened the assigned document`,
                    );
                } finally {
                    await context.close();
                }
            },
            60_000,
        );

        it('captures pricing for a visitor and the new teacher on the local stack', async () => {
            const page = await browser.newPage();
            try {
                await pricingScreenshots(page, app, EVIDENCE);
            } finally {
                await page.close();
            }
        }, 90_000);

        it('student A opens their copy from home, marks it, and keeps it through history, notes, export and an offline reload', async () => {
            const context: BrowserContext = await signedInContext(emailA);
            const tab1 = await context.newPage();
            watch(tab1, 'tab1');

            await tab1.goto(`${app}/assignments`);
            const row = tab1.getByRole('link', { name: new RegExp(TITLE) });
            await row.waitFor({ timeout: 30_000 });
            await shot(tab1, '01-home');
            expect(await row.getAttribute('href')).toBe(`/doc/${copyA}`);
            log(`home lists "${TITLE}" linking to /doc/${copyA}`);
            await row.click();
            await tab1.waitForURL(new RegExp(`/doc/${copyA}$`), { timeout: 30_000 });
            await tab1.waitForSelector(COMMITTED, { timeout: 30_000 });
            await tab1.waitForSelector('[title="Synced"]', { timeout: 30_000 });
            await shot(tab1, '02-viewer-opened');
            log(`viewer opened A's copy at ${tab1.url()}`);

            const tab2 = await context.newPage();
            watch(tab2, 'tab2');
            await openViewer(tab2, copyA);
            const tab2Before = await inkPixels(tab2);

            await draw(tab1);
            const deadline = Date.now() + 20_000;
            while ((await marksOn(copyA)).length < 1) {
                if (Date.now() > deadline) throw new Error('the mark never reached the server');
                await tab1.waitForTimeout(250);
            }
            await tab1.waitForSelector('[title="Synced"]', { timeout: 30_000 });
            const tab1Ink = await inkPixels(tab1);
            expect(tab1Ink).toBeGreaterThan(100);
            await shot(tab1, '03-tab1-marked');
            log(
                `tab 1 drew a mark: ${tab1Ink} ink px; server holds ${(await marksOn(copyA)).length} mark(s) on copy A`,
            );

            await waitForInk(tab2, tab2Before + 100);
            await shot(tab2, '04-tab2-sees-mark');
            log(`tab 2 received the mark over Realtime: ${tab2Before} -> ${await inkPixels(tab2)} ink px`);

            await tab1.getByRole('button', { name: 'History', exact: true }).click();
            const history = tab1.getByRole('dialog');
            await history.waitFor({ timeout: 15_000 });
            await history
                .getByText(/today|\d/i)
                .first()
                .waitFor({ timeout: 15_000 });
            await shot(tab1, '05-history');
            const { data: snapshots } = await admin
                .from('annotation_snapshots')
                .select('document_id, captured_on')
                .in('document_id', docs);
            expect(snapshots!.map((s) => s.document_id)).toEqual([copyA]);
            log(`history dialog lists the day's starting point; server snapshots: ${JSON.stringify(snapshots)}`);
            await tab1.keyboard.press('Escape');
            await history.waitFor({ state: 'hidden', timeout: 10_000 });

            await tab1.getByRole('button', { name: 'Notes', exact: true }).click();
            await tab1.getByText(NOTE).waitFor({ timeout: 15_000 });
            await shot(tab1, '06-teacher-note');
            log(`notes panel shows the teacher's note: "${NOTE}"`);
            await tab1.keyboard.press('Escape');

            await tab1.getByRole('button', { name: 'Export' }).first().click();
            const downloadEvent = tab1.waitForEvent('download', { timeout: 60_000 });
            await tab1.getByText('Export whole score as PDF').click();
            const download = await downloadEvent;
            const exportPath = join(EVIDENCE, 'annotated-export.pdf');
            await download.saveAs(exportPath);
            const exported = readFileSync(exportPath);
            const exportedDoc = await PDFDocument.load(exported);
            expect(exportedDoc.getPageCount()).toBe(1);
            expect(exported.length).toBeGreaterThan(PDF_BYTES.length);
            await shot(tab1, '07-exported');
            log(
                `downloaded ${download.suggestedFilename()}: ${exported.length} bytes, ${exportedDoc.getPageCount()} page (original ${PDF_BYTES.length} bytes)`,
            );

            await tab1.evaluate(async () => {
                await navigator.serviceWorker.ready;
            });
            await tab2.close();
            await context.setOffline(true);
            await tab1.reload();
            await tab1.waitForSelector(COMMITTED, { timeout: 30_000 });
            await waitForInk(tab1, 100);
            const pdfPainted = await tab1.$$eval('canvas', (els) =>
                els.some((el) => {
                    const canvas = el as HTMLCanvasElement;
                    if (canvas.dataset.inkLayer || canvas.width === 0) return false;
                    const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
                    if (!data) return false;
                    for (let p = 0; p < data.length; p += 4) if (data[p]! < 128 && data[p + 3]! > 0) return true;
                    return false;
                }),
            );
            await shot(tab1, '08-offline-reload');
            expect(pdfPainted).toBe(true);
            log(`offline reload of /doc/${copyA}: score painted ${pdfPainted}, ${await inkPixels(tab1)} ink px`);
            await context.close();

            expect(await marksOn(copyB)).toEqual([]);
            expect(await marksOn(originalId)).toEqual([]);
            log(`copy B and the teacher's original hold no marks`);
        }, 240_000);
    },
);
