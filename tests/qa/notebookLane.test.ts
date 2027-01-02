import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { getClosedPort } from './closedPort';
import {
    describeNotebookLane,
    DOCUMENT,
    fenced,
    ID,
    NOTEBOOK_BOOT,
    NOTEBOOK_DOC,
    NOTEBOOK_DOCTOR,
    NOTEBOOK_OK,
    NOTEBOOK_RECOVER,
    readRepo,
    REQUIRED_SETTINGS,
    resolveBinary,
    ROOT,
    runCommand,
    section,
    SETTINGS_DOC,
    SKILL_DIR,
    skillCommands,
    USER,
} from './notebookLaneCases';
import { createTrialSession, signIn, type TrialStack } from './trialBrowser/harness';

const headings = (markdown: string) => [...markdown.matchAll(/^## (.+)$/gm)].map(([, title]) => title);
const prose = (markdown: string) => markdown.replace(/\s+/g, ' ');
const STANDARD_BOOT = 'CLEFFY_QA_MODE=standard npm run qa:boot';
const STANDARD_DOCTOR = 'CLEFFY_QA_MODE=standard npm run qa:doctor';
const STANDARD_RECOVER = 'CLEFFY_QA_MODE=standard npm run qa:recover';

describe('notebook lane doc and verify-cleffy skill', () => {
    const doc = readRepo(NOTEBOOK_DOC);
    const skill = readRepo(`${SKILL_DIR}/SKILL.md`);

    it('documents the notebook mode across preparation, boot, doctor and recovery', () => {
        expect(headings(doc)).toEqual([
            'Mode selection',
            'Preparation',
            'Boot',
            'Doctor',
            'Recovery',
            'Live proof',
            'Proof boundaries',
        ]);
        expect(fenced(section(doc, 'Preparation'), 'bash')).toEqual(['bash scripts/qa/prepare-worktree.sh']);
        expect(fenced(section(doc, 'Boot'), 'bash')).toEqual([NOTEBOOK_BOOT]);
        expect(fenced(section(doc, 'Doctor'), 'bash')).toEqual([NOTEBOOK_DOCTOR]);
        expect(fenced(section(doc, 'Doctor'), '')).toEqual(NOTEBOOK_OK);
        expect(fenced(section(doc, 'Recovery'), 'bash')).toEqual([NOTEBOOK_RECOVER, NOTEBOOK_DOCTOR]);
    });

    it('lists what a notebook result does not prove', () => {
        const boundaries = section(doc, 'Proof boundaries');
        expect(prose(boundaries)).toContain('A notebook result does not prove');
        expect([...boundaries.matchAll(/^- \*\*(.+?)\.\*\*/gm)].map(([, area]) => area)).toEqual([
            'AI',
            'Payment',
            'Email',
            'Keyed functions',
        ]);
    });

    it('links the skill to the doc and its proof boundaries', () => {
        const targets = [...skill.matchAll(/\]\(([^)\s]*qa-notebook-lane\.md)(#[\w-]+)?\)/g)];
        expect(targets.map(([, , anchor]) => anchor)).toContain('#proof-boundaries');
        for (const [, path = ''] of targets) {
            expect(resolve(ROOT, SKILL_DIR, path)).toBe(join(ROOT, NOTEBOOK_DOC));
        }
    });

    it('gives the skill explicit standard commands by default and one notebook mode throughout', () => {
        expect(skillCommands('Launch')).toEqual({ standard: [STANDARD_BOOT], notebook: [NOTEBOOK_BOOT] });
        expect(skillCommands('Doctor')).toEqual({
            standard: [STANDARD_DOCTOR, STANDARD_RECOVER, STANDARD_DOCTOR],
            notebook: [NOTEBOOK_DOCTOR, NOTEBOOK_RECOVER, NOTEBOOK_DOCTOR],
        });
        expect(fenced(section(section(skill, 'Doctor'), 'Notebook-only mode', 3), '')).toEqual(NOTEBOOK_OK);
        expect(prose(section(skill, 'What cannot be driven'))).toContain(
            'A notebook result proves no AI, payment, email or keyed-function behavior',
        );
    });

    it('says that preparation checks only for a local Vite', () => {
        const preparation = prose(section(doc, 'Preparation'));
        expect(preparation).toContain('refuses one that is a link or has no Vite of its own');
        expect(preparation).toContain('It checks no other package');
    });

    it('names the settings that boot drops, the doctor rejects and neither covers', async () => {
        const row = (label: string) => {
            const line = section(doc, 'Preparation')
                .split('\n')
                .find((text) => text.startsWith(`| ${label}`));
            return [...(line ?? '').matchAll(/`(\w+)_\*`/g)].map(([, prefix]) => prefix);
        };
        const drops = row('Boot');
        const rejects = row('Doctor');
        const uncovered = ['GEMINI_API_KEY', 'VITE_STRIPE_PRICE_PERSONAL_MONTHLY'];
        const names = ['ANTHROPIC_X', 'STRIPE_X', 'RESEND_X', 'OMR_X', ...REQUIRED_SETTINGS, ...uncovered];
        const marked = Object.fromEntries(names.map((name) => [name, 'marker']));
        const covered = (prefixes: (string | undefined)[]) =>
            names.filter(
                (name) => REQUIRED_SETTINGS.includes(name) || prefixes.some((prefix) => name.startsWith(`${prefix}_`)),
            );

        const left = await runCommand(
            'bash',
            ['-c', 'source scripts/qa/boot-lane.sh; LANE_MODE=notebook; drop_lane_unsafe_settings; compgen -e'],
            { PATH: process.env.PATH, ...marked },
        );
        expect(left.status, left.stderr).toBe(0);
        const kept = left.stdout.split('\n');
        expect(names.filter((name) => !kept.includes(name))).toEqual(covered(drops));

        const check = /^notebook_functions_env_problem\(\) \{\n[\s\S]*?^\}$/m.exec(
            readRepo('scripts/qa/doctor.sh'),
        )?.[0];
        const found = await runCommand(
            'bash',
            [
                '-c',
                `source scripts/qa/lane-lib.sh\n${check}\nfor name in "$@"; do notebook_functions_env_problem <(echo "$name=marker"); done`,
                '_',
                ...names,
            ],
            { PATH: process.env.PATH, SETTINGS_DOC },
        );
        expect(found.status, found.stderr).toBe(0);
        expect(found.stdout.split('\n').filter(Boolean)).toEqual(covered(rejects).map((name) => `has ${name}`));

        for (const name of uncovered) expect(section(doc, 'Preparation')).toContain(`\`${name}\``);
        for (const text of [section(doc, 'Preparation'), section(section(skill, 'Launch'), 'Notebook-only mode', 3)]) {
            expect(prose(text)).toMatch(/start from a shell that sets no provider settings/i);
        }
    });

    it.each([
        ['doc', section(doc, 'Mode selection')],
        ['skill', section(section(skill, 'Launch'), 'Notebook-only mode', 3)],
    ])('says in the %s that no absent setting or agent instruction selects the mode', (_label, text) => {
        expect(prose(text)).toMatch(/neither an absent setting nor an agent instruction may select it/i);
    });
});

describeNotebookLane('lane');

const LANE_ENV = [
    'HOME',
    'DENO_DIR',
    'npm_config_cache',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
];
const STOP_LANE = `source scripts/qa/boot-lane.sh
stop_vite
stop_pidfile "$LANE_DIR/functions.pid"
[ ! -d "$LANE_DIR/supabase" ] || SUPABASE_EXPERIMENTAL_STACK=1 supabase stack destroy --yes --workdir "$LANE_DIR"`;

async function openNotes(page: Page, stack: TrialStack) {
    await signIn(page, stack, USER.email);
    await page.getByRole('link', { name: DOCUMENT.title, exact: true }).click();
    await page.waitForURL(new URL(`/doc/${ID}`, stack.base).href);
    await page.getByText('p. 1 / 3', { exact: true }).waitFor();
    await page.locator('canvas[data-page-index="0"]').waitFor();
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    return page.getByRole('complementary', { name: 'Practice notes' }).getByRole('region', { name: 'Today' });
}

it.skipIf(process.env.CLEFFY_REQUIRE_LOCAL_DB !== '1')(
    "live notebook lane: a seeded user's note survives a fresh browser load",
    { timeout: 400_000 },
    async ({ task, onTestFinished }) => {
        expect(process.getuid?.(), 'run this test as a normal user').not.toBe(0);
        const dir = mkdtempSync('/tmp/cleffy-notebook-live-');
        const laneDir = join(dir, 'lane');
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        for (const tool of ['node', 'npm', 'curl', 'supabase', 'deno']) {
            symlinkSync(await resolveBinary(tool), join(bin, tool));
        }
        const appPort = await getClosedPort();
        const env: Record<string, string | undefined> = {
            ...Object.fromEntries(LANE_ENV.map((name) => [name, process.env[name]])),
            PATH: `${bin}:/usr/bin:/bin`,
            CLEFFY_QA_LANE_DIR: laneDir,
            CLEFFY_QA_APP_PORT: String(appPort),
        };
        const sh = (command: string) => runCommand('bash', ['-c', command], env, ROOT, 180_000);
        onTestFinished(async () => {
            const stopped = await sh(STOP_LANE);
            expect(stopped.status, stopped.stderr).toBe(0);
            rmSync(dir, { recursive: true, force: true });
        }, 200_000);

        expect((await sh('command -v stripe')).status, 'stripe must be absent from PATH').not.toBe(0);
        expect(readdirSync(ROOT).filter((name) => /^\.env(\.development)?(\.local)?$/.test(name))).toEqual([]);

        const expectHealthyLane = async (command: string) => {
            const started = await sh(command);
            expect(started.status, started.stdout + started.stderr).toBe(0);
            expect(started.stdout).toContain(`READY http://127.0.0.1:${appPort} `);
            const doctor = await sh(NOTEBOOK_DOCTOR);
            expect(doctor.status, doctor.stdout).toBe(0);
            expect(doctor.stdout.split('\n').filter((line) => /^(OK|FAIL) /.test(line))).toEqual(NOTEBOOK_OK);
        };
        const inFreshBrowser = async (name: string, body: (page: Page, stack: TrialStack) => Promise<void>) => {
            const stack = {
                base: new URL(`http://127.0.0.1:${appPort}`),
                supabaseUrl: new URL(readFileSync(join(laneDir, 'functions.url'), 'utf8').trim()),
            };
            const session = createTrialSession<Page, BrowserContext>({
                stack,
                launch: () => chromium.launch({ executablePath: process.env.CLEFFY_UI_CHROMIUM }),
            });
            try {
                await session.run({ file: task.file.name, name }, async ({ page, policy }) => {
                    await body(page, stack);
                    expect(policy.blockedNames()).toEqual([]);
                });
            } finally {
                await session.close();
            }
        };
        const note = `Slow left hand ${Date.now()}`;

        await expectHealthyLane(NOTEBOOK_BOOT);
        await inFreshBrowser('save', async (page, stack) => {
            const today = await openNotes(page, stack);
            await today.getByRole('button', { name: 'Type a note' }).click();
            await today.getByLabel('New note').fill(note);
            await today.getByRole('button', { name: 'Save' }).click();
            await today.getByRole('listitem').filter({ hasText: note }).waitFor();
        });
        await inFreshBrowser('reload', async (page, stack) => {
            const today = await openNotes(page, stack);
            await today.getByRole('listitem').filter({ hasText: note }).waitFor();
        });
        await expectHealthyLane(NOTEBOOK_RECOVER);
        await inFreshBrowser('after recovery', async (page, stack) => {
            const today = await openNotes(page, stack);
            await today.getByRole('listitem').filter({ hasText: note }).waitFor();
        });
    },
);
