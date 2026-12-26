import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inject } from '@vercel/analytics';
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from 'playwright';
import { isBillingConfigured, stripePrices } from '@/features/billing/pricing';
import {
    FUNCTION_KINDS,
    checkOutcome,
    createNetworkPolicy,
    createTrialSession,
    describeTrialBrowser,
    describeTrialSuite,
    evidencePath,
    expectAccountPlan,
    guardRoute,
    guardWebSocket,
    replaceEntitlementQuote,
    resolveTrialStack,
    signIn,
    stripEntitlementQuote,
    withholdEntitlementQuote,
    type GuardedRoute,
    type GuardedWebSocket,
    type TrialBrowser,
    type TrialContext,
    type TrialEvidence,
    type TrialStack,
} from './harness';

/**
 * Offline checks of the trial browser harness, plus one real Chromium control
 * case that runs only against a reset and seeded local stack, with Vite started
 * with VITE_STRIPE_PRICE_TEACHER_MONTHLY=price_qa_teacher_monthly and
 * VITE_STRIPE_PRICE_TEACHER_ANNUAL=price_qa_teacher_annual:
 *
 *     CLEFFY_E2E_BASE=http://127.0.0.1:5174 CLEFFY_LOCAL_SUPABASE_URL=http://127.0.0.1:54321 \
 *         npx vitest run tests/qa/trialBrowser
 */

const BASE = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:54321';
const VERCEL_DEV_SCRIPT = 'https://va.vercel-scripts.com/v1/script.debug.js';

function stack(): TrialStack {
    return { base: new URL(BASE), supabaseUrl: new URL(API) };
}

type FakeRoute = GuardedRoute & { continued: number; aborts: (string | undefined)[] };

function fakeRoute(url: string, method = 'GET', transmit: 'record' | 'fail' = 'record'): FakeRoute {
    const route: FakeRoute = {
        continued: 0,
        aborts: [],
        request: () => ({ url: () => url, method: () => method }),
        continue: async () => {
            route.continued += 1;
            if (transmit === 'fail') throw new Error(`fake transport would transmit ${url}`);
        },
        abort: async (code) => {
            route.aborts.push(code);
        },
    };
    return route;
}

async function drive(urls: readonly (string | [string, string])[], allowFunctions?: readonly string[]) {
    const policy = createNetworkPolicy({ stack: stack(), allowFunctions });
    const guard = guardRoute(policy);
    const routes: FakeRoute[] = [];
    for (const entry of urls) {
        const [url, method] = typeof entry === 'string' ? [entry, 'GET'] : entry;
        const route = fakeRoute(url, method);
        await guard(route);
        routes.push(route);
    }
    return { policy, routes };
}

/** Runs the real Vercel Analytics injector under Vite dev's NODE_ENV once per page load, as App.tsx does. */
function devAnalyticsScripts(loads: number): string[] {
    const sources: string[] = [];
    vi.stubEnv('NODE_ENV', 'development');
    try {
        for (let load = 0; load < loads; load += 1) {
            vi.stubGlobal('window', {});
            vi.stubGlobal('document', {
                head: { querySelector: () => null, appendChild: (script: { src: string }) => sources.push(script.src) },
                createElement: () => ({ dataset: {} }),
            });
            inject();
        }
    } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    }
    return sources;
}

function expectAborted(routes: readonly FakeRoute[]) {
    for (const route of routes) {
        expect(route.continued, route.request().url()).toBe(0);
        expect(route.aborts, route.request().url()).toEqual(['blockedbyclient']);
    }
}

function expectContinued(routes: readonly FakeRoute[]) {
    for (const route of routes) {
        expect(route.aborts, route.request().url()).toEqual([]);
        expect(route.continued, route.request().url()).toBe(1);
    }
}

describe('resolveTrialStack', () => {
    it('returns null when the stack is neither set nor required', () => {
        expect(resolveTrialStack({})).toBeNull();
        expect(resolveTrialStack({ CLEFFY_LOCAL_SUPABASE_URL: API })).toBeNull();
    });

    it('refuses a missing required stack', () => {
        expect(() => resolveTrialStack({ CLEFFY_REQUIRE_LOCAL_DB: '1' })).toThrow(/missing required stack/);
        expect(() => resolveTrialStack({ CLEFFY_REQUIRE_LOCAL_DB: '1', CLEFFY_LOCAL_SUPABASE_URL: API })).toThrow(
            /missing required stack/,
        );
        expect(() => resolveTrialStack({ CLEFFY_REQUIRE_LOCAL_DB: '1', CLEFFY_E2E_BASE: BASE })).toThrow(
            /missing required stack/,
        );
        expect(() => resolveTrialStack({ CLEFFY_E2E_BASE: BASE })).toThrow(/missing required stack/);
    });

    it.each([
        'https://127.0.0.1:5173',
        'http://localhost.evil.com:5173',
        'http://127.0.0.1.nip.io:5173',
        'http://0.0.0.0:5173',
        'https://abcdefghijklmnop.supabase.co',
        'http://user:pw@127.0.0.1:5173',
        'http://user@127.0.0.1:5173',
        'not a url',
    ])('refuses non-loopback target %s as base or Supabase URL', (target) => {
        expect(() => resolveTrialStack({ CLEFFY_E2E_BASE: target, CLEFFY_LOCAL_SUPABASE_URL: API })).toThrow(
            /CLEFFY_E2E_BASE/,
        );
        expect(() => resolveTrialStack({ CLEFFY_E2E_BASE: BASE, CLEFFY_LOCAL_SUPABASE_URL: target })).toThrow(
            /CLEFFY_LOCAL_SUPABASE_URL/,
        );
    });

    it.each([
        [BASE, BASE],
        ['http://localhost:54321', 'http://127.0.0.1:54321'],
        ['http://127.0.0.1', 'http://[::1]:80'],
    ])('refuses app %s and database API %s on one loopback port', (base, api) => {
        expect(() => resolveTrialStack({ CLEFFY_E2E_BASE: base, CLEFFY_LOCAL_SUPABASE_URL: api })).toThrow(
            /distinct loopback origins/,
        );
    });

    it.each(['http://127.0.0.1:5173', 'http://localhost:5173', 'http://[::1]:5173'])('accepts loopback %s', (url) => {
        const resolved = resolveTrialStack({
            CLEFFY_E2E_BASE: url,
            CLEFFY_LOCAL_SUPABASE_URL: url.replace('5173', '54321'),
        });
        expect(resolved?.base.origin).toBe(new URL(url).origin);
        expect(resolved?.supabaseUrl.port).toBe('54321');
    });
});

const ISOLATION_DESTINATIONS: readonly [string, string][] = [
    [`${API}/functions/v1/stripe-checkout`, 'POST'],
    [`${API}/functions/v1/stripe-portal`, 'POST'],
    [`${API}/functions/v1/billing-cancel`, 'POST'],
    [`${API}/functions/v1/billing-mail-outbox`, 'POST'],
    [`${API}/auth/v1/recover`, 'POST'],
    ['https://provider.invalid/v1/charges', 'POST'],
];

function failingTransport(): FakeRoute[] {
    return ISOLATION_DESTINATIONS.map(([url, method]) => fakeRoute(url, method, 'fail'));
}

describe('isolation on a fake transport', () => {
    it('route guard blocks every billing, mail and external destination with nothing forwarded', async () => {
        const policy = createNetworkPolicy({ stack: stack() });
        const guard = guardRoute(policy);
        const routes = failingTransport();
        for (const route of routes) await guard(route);

        expect(policy.blocked()).toEqual({ checkout: 1, portal: 1, billing: 1, mail: 2, function: 0, external: 1 });
        expect(routes.filter((route) => route.continued > 0)).toEqual([]);
        expectAborted(routes);
    });

    it('a broken guard fails on the fake transport and transmits nothing', async () => {
        const broken = async (route: GuardedRoute) => route.continue();
        const routes = failingTransport();
        for (const route of routes) {
            await expect(broken(route)).rejects.toThrow(`fake transport would transmit ${route.request().url()}`);
        }
        expect(routes.map((route) => route.continued)).toEqual(routes.map(() => 1));
    });
});

describe('network policy', () => {
    it('denies GoTrue mail endpoints and allows password sign-in', async () => {
        const mail = await drive([
            [`${API}/auth/v1/recover`, 'POST'],
            [`${API}/auth/v1/otp`, 'POST'],
            [`${API}/auth/v1/signup`, 'POST'],
            [`${API}/auth/v1/resend`, 'POST'],
            [`${API}/auth/v1/magiclink`, 'POST'],
            [`${API}/auth/v1/invite`, 'POST'],
            [`${API}/auth/v1/admin/generate_link`, 'POST'],
            [`${API}/auth/v1/user`, 'PUT'],
        ]);
        expectAborted(mail.routes);
        expect(mail.policy.blocked().mail).toBe(8);

        const signIn = await drive([
            [`${API}/auth/v1/token?grant_type=password`, 'POST'],
            [`${API}/auth/v1/user`, 'GET'],
        ]);
        expectContinued(signIn.routes);
        expect(signIn.policy.blockedNames()).toEqual([]);
    });

    it('aborts unknown external hosts and other loopback ports', async () => {
        const { policy, routes } = await drive([
            [`https://api.stripe.com/v1/charges`, 'POST'],
            'https://js.stripe.com/v3',
            'http://127.0.0.1:9999/',
            'not a url',
        ]);
        expectAborted(routes);
        expect(policy.blocked()).toEqual({ checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 4 });
    });

    it('aborts the Vercel Analytics dev script on every load without counting it as unapproved', async () => {
        const scripts = devAnalyticsScripts(2);
        expect(scripts).toEqual([VERCEL_DEV_SCRIPT, VERCEL_DEV_SCRIPT]);
        const policy = createNetworkPolicy({ stack: stack() });
        const guard = guardRoute(policy);
        const routes = scripts.map((url) => fakeRoute(url, 'GET', 'fail'));
        for (const route of routes) await guard(route);
        expectAborted(routes);
        expect(policy.blocked()).toEqual({ checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 0 });
        expect(policy.approvedNames()).toEqual([VERCEL_DEV_SCRIPT, VERCEL_DEV_SCRIPT]);
    });

    it('still counts other Vercel script paths and look-alike hosts as external', async () => {
        const { policy, routes } = await drive([
            'https://va.vercel-scripts.com/v1/speed-insights/script.debug.js',
            'http://va.vercel-scripts.com/v1/script.debug.js',
            'https://va.vercel-scripts.com.evil.example/v1/script.debug.js',
            [VERCEL_DEV_SCRIPT, 'POST'],
        ]);
        expectAborted(routes);
        expect(policy.blocked()).toEqual({ checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 4 });
        expect(policy.approvedNames()).toEqual([]);
    });

    it('denies an unlisted function and allows a listed non-billing one', async () => {
        const { policy, routes } = await drive(
            [`${API}/functions/v1/imslp-search`, `${API}/functions/v1/score-analyze`],
            ['imslp-search'],
        );
        expectContinued(routes.slice(0, 1));
        expectAborted(routes.slice(1));
        expect(policy.blocked().function).toBe(1);
        expect(policy.blockedNames()).toEqual(['score-analyze']);
    });

    it('refuses an allow-list containing a billing or mail function', () => {
        for (const name of Object.keys(FUNCTION_KINDS)) {
            expect(() => createNetworkPolicy({ stack: stack(), allowFunctions: ['imslp-search', name] })).toThrow(name);
        }
    });

    it('allows same-origin app requests and local rest, storage and realtime', async () => {
        const { policy, routes } = await drive([
            `${BASE}/library`,
            `${BASE}/assets/index.js`,
            `${API}/rest/v1/scores?select=*`,
            `${API}/storage/v1/object/scores/a.pdf`,
            `${API}/realtime/v1/websocket`,
        ]);
        expectContinued(routes);
        expect(policy.blockedNames()).toEqual([]);
    });

    it('tally keeps no query string', async () => {
        const { policy } = await drive([
            `${API}/auth/v1/recover?access_token=secret&email=a@b`,
            `${API}/functions/v1/stripe-checkout?email=a@b`,
            `https://example.com/track?email=a@b`,
        ]);
        expect(policy.blockedNames()).toHaveLength(3);
        for (const name of policy.blockedNames()) {
            expect(name).not.toMatch(/[?=@]/);
        }
    });

    it('accepts a real Playwright Route as a GuardedRoute', () => {
        const asGuarded = (route: Route): GuardedRoute => route;
        expect(asGuarded).toBeTypeOf('function');
    });
});

describe('function classification', () => {
    const functionsDir = path.resolve(__dirname, '../../../supabase/functions');
    const BILLING_OR_MAIL = /stripe|resend|sendEmail|billingMail|mailBudget|studentAccountMail|guestEmail/i;

    it('classifies every billing or mail edge function', () => {
        const flagged = readdirSync(functionsDir)
            .filter((name) => !name.startsWith('_') && statSync(path.join(functionsDir, name)).isDirectory())
            .filter((name) =>
                readdirSync(path.join(functionsDir, name))
                    .filter((file) => file.endsWith('.ts'))
                    .some((file) => BILLING_OR_MAIL.test(readFileSync(path.join(functionsDir, name, file), 'utf8'))),
            );
        expect(flagged.length).toBeGreaterThan(0);
        expect(flagged.filter((name) => !(name in FUNCTION_KINDS))).toEqual([]);
        expect(Object.keys(FUNCTION_KINDS).filter((name) => !flagged.includes(name))).toEqual([]);
    });
});

type FakePage = { id: number };

const CASE = { file: 'tests/qa/trialBrowser/control.test.ts', name: 'fake case' };

type FakeFailure = 'launch' | 'routeWebSocket' | 'context.close';

function fakeBrowser(fail?: FakeFailure) {
    const log: string[] = [];
    const contexts: { options: unknown }[] = [];
    let launches = 0;
    const browser: TrialBrowser<FakePage> = {
        async newContext(options) {
            const id = contexts.push({ options });
            log.push(`newContext#${id}`);
            const context: TrialContext<FakePage> = {
                async route(url) {
                    log.push(`route#${id} ${url}`);
                },
                async routeWebSocket(url) {
                    log.push(`routeWebSocket#${id} ${url.source}`);
                    if (fail === 'routeWebSocket') throw new Error('routeWebSocket failed');
                },
                async newPage() {
                    log.push(`newPage#${id}`);
                    return { id };
                },
                async close() {
                    log.push(`context.close#${id}`);
                    if (fail === 'context.close') throw new Error('context.close failed');
                },
            };
            return context;
        },
        async close() {
            log.push('browser.close');
        },
    };
    return {
        log,
        contexts,
        launches: () => launches,
        launch: async () => {
            launches += 1;
            log.push('launch');
            if (fail === 'launch') throw new Error('launch failed');
            return browser;
        },
    };
}

type FakeSocket = GuardedWebSocket & { connected: number; closed: number };

function fakeSocket(url: string): FakeSocket {
    const ws: FakeSocket = {
        connected: 0,
        closed: 0,
        url: () => url,
        connectToServer: () => {
            ws.connected += 1;
        },
        close: async () => {
            ws.closed += 1;
        },
    };
    return ws;
}

describe('trial session', () => {
    it('opens a fresh context with service workers blocked and both guards before the first page', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        const tallies: number[] = [];

        await session.run(CASE, async ({ page, context, policy }) => {
            fake.log.push(`body page#${page.id}`);
            expect(await context.newPage()).toEqual({ id: 1 });
            policy.decide('https://example.com/', 'GET');
            tallies.push(policy.blocked().external);
        });
        await session.run(CASE, async ({ page, policy }) => {
            fake.log.push(`body page#${page.id}`);
            tallies.push(policy.blocked().external);
        });
        await session.close();

        expect(fake.log).toEqual([
            'launch',
            'newContext#1',
            'route#1 **/*',
            'routeWebSocket#1 .*',
            'newPage#1',
            'body page#1',
            'newPage#1',
            'context.close#1',
            'newContext#2',
            'route#2 **/*',
            'routeWebSocket#2 .*',
            'newPage#2',
            'body page#2',
            'context.close#2',
            'browser.close',
        ]);
        expect(fake.launches()).toBe(1);
        expect(tallies).toEqual([1, 0]);
        for (const { options } of fake.contexts) {
            expect(options).toEqual({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
            expect(options).not.toHaveProperty('storageState');
        }
    });

    it('closes the context when a case throws and the browser on session close', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        await expect(
            session.run(CASE, async () => {
                throw new Error('case failed');
            }),
        ).rejects.toThrow('case failed');
        expect(fake.log.at(-1)).toBe('context.close#1');
        await session.close();
        expect(fake.log.at(-1)).toBe('browser.close');
    });

    it('closes the context when installing a guard throws, before any page opens', async () => {
        const fake = fakeBrowser('routeWebSocket');
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        let ran = false;
        await expect(
            session.run(CASE, async () => {
                ran = true;
            }),
        ).rejects.toThrow('routeWebSocket failed');
        await session.close();
        expect(ran).toBe(false);
        expect(fake.log).toEqual([
            'launch',
            'newContext#1',
            'route#1 **/*',
            'routeWebSocket#1 .*',
            'context.close#1',
            'browser.close',
        ]);
    });

    it('keeps the case error when closing the context also throws', async () => {
        const fake = fakeBrowser('context.close');
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        await expect(
            session.run(CASE, async () => {
                throw new Error('case failed');
            }),
        ).rejects.toThrow('case failed');
        await session.close();
        expect(fake.log.slice(-2)).toEqual(['context.close#1', 'browser.close']);
    });

    it('fails the case when the launch throws and close stays safe', async () => {
        const fake = fakeBrowser('launch');
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        let ran = false;
        await expect(
            session.run(CASE, async () => {
                ran = true;
            }),
        ).rejects.toThrow('launch failed');
        await expect(session.close()).resolves.toBeUndefined();
        expect(ran).toBe(false);
        expect(fake.contexts).toEqual([]);
        expect(fake.log).toEqual(['launch']);
    });

    it('does not launch a browser that no case used', async () => {
        const fake = fakeBrowser();
        await createTrialSession({ stack: stack(), launch: fake.launch }).close();
        expect(fake.log).toEqual([]);
    });
});

describe('outcome', () => {
    it.each([
        'a@b.test',
        'access_token',
        'eyJhbGciOiJIUzI1NiJ9',
        'Bearer abc',
        'anon key',
        'service secret',
        'sk_test_123',
        'http://127.0.0.1:5173/library',
        'ws://127.0.0.1:54321',
        'www.stripe.com',
        'Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFy',
    ])('rejects %s without echoing it', (text) => {
        expect(() => checkOutcome(text)).toThrow(
            new Error('outcome() refused text that looks like an email, token, key or URL'),
        );
    });

    it('accepts plain outcome text', () => {
        expect(checkOutcome('plan Personal after reload')).toBe('plan Personal after reload');
    });
});

describe('per-case evidence', () => {
    let dir = '';
    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'trial-evidence-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function readEvidence(file: string, name: string): { raw: string; json: TrialEvidence } {
        const raw = readFileSync(evidencePath(dir, file, name), 'utf8');
        return { raw, json: JSON.parse(raw) as TrialEvidence };
    }

    it('holds only file, case, outcomes and blocked counts by kind, one file per case', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch, evidenceDir: dir });
        await session.run(CASE, async ({ policy, outcome }) => {
            policy.decideSocket('wss://evil.example/?k=a@b.test');
            policy.decide(`${API}/functions/v1/stripe-checkout?email=a@b.test`, 'POST');
            expect(() => outcome('signed in as a@b.test')).toThrow();
            outcome('plan Personal after reload');
        });
        await session.run({ file: CASE.file, name: 'second case' }, async () => {});
        await session.close();

        const { raw, json } = readEvidence(CASE.file, CASE.name);
        expect(Object.keys(json)).toEqual(['file', 'case', 'outcomes', 'blocked']);
        expect(json).toEqual({
            file: CASE.file,
            case: CASE.name,
            outcomes: ['plan Personal after reload'],
            blocked: { checkout: 1, portal: 0, billing: 0, mail: 0, function: 0, external: 1 },
        });
        expect(raw).not.toMatch(/@|\?|:\/\/|evil|stripe-checkout/);

        expect(readEvidence(CASE.file, 'second case').json).toMatchObject({ case: 'second case', outcomes: [] });
        expect(readdirSync(path.join(dir, 'trial-browser'))).toHaveLength(2);
    });

    it('is written before the context closes when the case throws', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch, evidenceDir: dir });
        await expect(
            session.run(CASE, async ({ outcome }) => {
                outcome('reached library');
                throw new Error('case failed');
            }),
        ).rejects.toThrow('case failed');
        await session.close();
        expect(readEvidence(CASE.file, CASE.name).json.outcomes).toEqual(['reached library']);
        expect(fake.log.slice(-2)).toEqual(['context.close#1', 'browser.close']);
    });

    it('writes nothing without an evidence directory', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        await session.run(CASE, async ({ outcome }) => outcome('done'));
        await session.close();
        expect(readdirSync(dir)).toEqual([]);
    });
});

describe('WebSocket guard', () => {
    it('connects same-origin and realtime sockets and closes others', async () => {
        const policy = createNetworkPolicy({ stack: stack() });
        const guard = guardWebSocket(policy);
        const allowed = ['ws://127.0.0.1:5173/?token=x', 'ws://127.0.0.1:54321/realtime/v1/websocket?apikey=x'];
        const denied = [
            'wss://stripe.example/ws',
            'ws://127.0.0.1:54321/functions/v1/stripe-checkout',
            'ws://127.0.0.1:9999/',
            'wss://127.0.0.1:5173/',
            'not a url',
        ];
        const sockets = [...allowed, ...denied].map(fakeSocket);
        for (const ws of sockets) await guard(ws);

        for (const ws of sockets.slice(0, allowed.length)) {
            expect([ws.connected, ws.closed], ws.url()).toEqual([1, 0]);
        }
        for (const ws of sockets.slice(allowed.length)) {
            expect([ws.connected, ws.closed], ws.url()).toEqual([0, 1]);
        }
        expect(policy.blocked()).toEqual({ checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 5 });
        for (const name of policy.blockedNames()) {
            expect(name).not.toContain('?');
        }
    });

    it('accepts a real Playwright WebSocketRoute as a GuardedWebSocket', () => {
        const asGuarded = (ws: WebSocketRoute): GuardedWebSocket => ws;
        expect(asGuarded).toBeTypeOf('function');
    });

    it('accepts a real Playwright Browser as a TrialBrowser', () => {
        const asTrial = (browser: Browser): TrialBrowser<Page, BrowserContext> => browser;
        expect(asTrial).toBeTypeOf('function');
    });
});

describe('Trial browser CI Vite config', () => {
    const STRIPE_PRICE_ENV_KEYS = [
        'VITE_STRIPE_PRICE_PERSONAL_MONTHLY',
        'VITE_STRIPE_PRICE_PERSONAL_ANNUAL',
        'VITE_STRIPE_PRICE_TEACHER_MONTHLY',
        'VITE_STRIPE_PRICE_TEACHER_ANNUAL',
        'VITE_STRIPE_PRICE_ACADEMY_MONTHLY',
        'VITE_STRIPE_PRICE_ACADEMY_ANNUAL',
        'VITE_STRIPE_PRICE_FOUNDING_ANNUAL',
        'VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY',
        'VITE_STRIPE_TEST_PRICE_PERSONAL_ANNUAL',
        'VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY',
        'VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL',
        'VITE_STRIPE_LIVE_PRICE_PERSONAL_MONTHLY',
        'VITE_STRIPE_LIVE_PRICE_PERSONAL_ANNUAL',
        'VITE_STRIPE_LIVE_PRICE_TEACHER_MONTHLY',
        'VITE_STRIPE_LIVE_PRICE_TEACHER_ANNUAL',
    ] as const;

    function parsePriceEnvs(block: string): Record<string, string> {
        const envs: Record<string, string> = {};
        for (const match of block.matchAll(/\b(VITE_STRIPE_PRICE_[A-Z_]+)=([^\s\\]+)/g)) {
            envs[match[1]!] = match[2]!;
        }
        return envs;
    }

    it('passes every price PricingDialog needs to stay configured in CI and the README', () => {
        const ci = readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
        const step = /-\s+name:\s+Trial browser checks[\s\S]*?(?=\n\s+-\s+name:)/.exec(ci)?.[0] ?? '';
        expect(step).not.toBe('');
        const ciEnvs = parsePriceEnvs(step);

        const readme = readFileSync(path.resolve(process.cwd(), 'tests/qa/trialBrowser/README.md'), 'utf8');
        const readmeEnvs = parsePriceEnvs(readme);
        expect(readmeEnvs).toEqual(ciEnvs);

        for (const key of STRIPE_PRICE_ENV_KEYS) vi.stubEnv(key, '');
        for (const [key, value] of Object.entries(ciEnvs)) vi.stubEnv(key, value);
        try {
            expect(isBillingConfigured()).toBe(true);
            expect(stripePrices()).toMatchObject({
                personalMonthly: 'price_qa_personal_monthly',
                personalAnnual: 'price_qa_personal_annual',
                teacherMonthly: 'price_qa_teacher_monthly',
                teacherAnnual: 'price_qa_teacher_annual',
            });
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe('withholdEntitlementQuote', () => {
    const QUOTE = { known: true, amount_minor: 1900, currency: 'usd', interval: 'month', tax_inclusive: false };

    it('strips quote from both get_entitlements and library_bootstrap without mutating inputs', () => {
        const entitlements = { tier: 'teacher', status: 'trialing', trial_recorded: true, quote: QUOTE };
        const strippedDirect = stripEntitlementQuote(
            `${API}/rest/v1/rpc/get_entitlements?select=*`,
            entitlements,
        ) as Record<string, unknown>;
        expect(strippedDirect).toEqual({ tier: 'teacher', status: 'trialing', trial_recorded: true });
        expect(entitlements.quote).toEqual(QUOTE);

        const bootstrap = { documents: [{ id: 'doc-1' }], has_more: false, entitlements };
        const strippedBoot = stripEntitlementQuote(`${API}/rest/v1/rpc/library_bootstrap`, bootstrap) as {
            documents: unknown[];
            has_more: boolean;
            entitlements: Record<string, unknown>;
        };
        expect(strippedBoot).toEqual({
            documents: [{ id: 'doc-1' }],
            has_more: false,
            entitlements: { tier: 'teacher', status: 'trialing', trial_recorded: true },
        });
        expect(bootstrap.entitlements.quote).toEqual(QUOTE);

        const other = { quote: QUOTE };
        expect(stripEntitlementQuote(`${API}/rest/v1/rpc/my_storage_usage`, other)).toBe(other);
    });

    it('replaces quote in both get_entitlements and library_bootstrap without mutating inputs', () => {
        const agreed = {
            known: true,
            amount_minor: 15000,
            currency: 'gbp',
            interval: 'year',
            tax_inclusive: true,
        } as const;
        const entitlements = { tier: 'teacher', status: 'trialing', quote: QUOTE };
        expect(replaceEntitlementQuote(`${API}/rest/v1/rpc/get_entitlements`, entitlements, agreed)).toEqual({
            tier: 'teacher',
            status: 'trialing',
            quote: agreed,
        });
        const bootstrap = { documents: [], entitlements };
        expect(replaceEntitlementQuote(`${API}/rest/v1/rpc/library_bootstrap`, bootstrap, agreed)).toEqual({
            documents: [],
            entitlements: { tier: 'teacher', status: 'trialing', quote: agreed },
        });
        expect(entitlements.quote).toEqual(QUOTE);
    });

    it('routes both entitlement RPCs and counts each stripped response', async () => {
        const handlers = new Map<string, (route: unknown) => Promise<void>>();
        const fakePage = {
            route: async (pattern: string, handler: (route: unknown) => Promise<void>) => {
                handlers.set(pattern, handler);
            },
        };
        const counts = await withholdEntitlementQuote(fakePage as unknown as Page);
        expect([...handlers.keys()]).toEqual(['**/rest/v1/rpc/get_entitlements', '**/rest/v1/rpc/library_bootstrap']);

        const fulfilled: unknown[] = [];
        const runRoute = async (pattern: string, url: string, json: unknown) => {
            const response = { json: async () => json };
            await handlers.get(pattern)!({
                request: () => ({ url: () => url }),
                fetch: async () => response,
                fulfill: async (opts: { response: unknown; json: unknown }) => {
                    expect(opts.response).toBe(response);
                    fulfilled.push(opts.json);
                },
            });
        };

        await runRoute('**/rest/v1/rpc/get_entitlements', `${API}/rest/v1/rpc/get_entitlements`, {
            tier: 'teacher',
            trial_recorded: true,
            quote: QUOTE,
        });
        await runRoute('**/rest/v1/rpc/library_bootstrap', `${API}/rest/v1/rpc/library_bootstrap`, {
            documents: [],
            entitlements: { tier: 'teacher', trial_recorded: true, quote: QUOTE },
        });

        expect(counts).toEqual({ get_entitlements: 1, library_bootstrap: 1 });
        expect(fulfilled).toEqual([
            { tier: 'teacher', trial_recorded: true },
            { documents: [], entitlements: { tier: 'teacher', trial_recorded: true } },
        ]);
    });
});

const wired = fakeBrowser();
const wiredEvidence = mkdtempSync(path.join(tmpdir(), 'trial-evidence-'));
const ranCases: string[] = [];

describeTrialSuite(
    'describeTrialSuite with a stack',
    (trial) => {
        trial.case('runs a case through vitest hooks', async ({ page, stack, outcome }) => {
            ranCases.push(`wired page#${page.id} ${stack.base.origin}`);
            outcome('wired');
        });
    },
    {
        env: { CLEFFY_E2E_BASE: BASE, CLEFFY_LOCAL_SUPABASE_URL: API, CLEFFY_E2E_EVIDENCE_DIR: wiredEvidence },
        launch: wired.launch,
    },
);

const ORDERED_CASES = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
const orderedRuns: string[] = [];

describeTrialSuite(
    'describeTrialSuite case order',
    (trial) => {
        for (const name of ORDERED_CASES) {
            trial.case(name, async () => void orderedRuns.push(name));
        }
    },
    { env: { CLEFFY_E2E_BASE: BASE, CLEFFY_LOCAL_SUPABASE_URL: API }, launch: fakeBrowser().launch },
);

describe('describeTrialSuite without CLEFFY_E2E_BASE', () => {
    it('registers its suite as skipped and never launches a browser', async () => {
        const unset = fakeBrowser();
        const suites: { title: string; skip: boolean; tests: string[] }[] = [];
        const hooks: (() => Promise<void>)[] = [];
        describeTrialSuite(
            'unset base',
            (trial) => {
                trial.case('skips its cases when CLEFFY_E2E_BASE is unset', async () => {
                    throw new Error('skipped case ran');
                });
            },
            {
                env: { CLEFFY_LOCAL_SUPABASE_URL: API },
                launch: unset.launch,
                register: {
                    suite: (title, skip, body) => {
                        suites.push({ title, skip, tests: [] });
                        body();
                    },
                    test: (name) => void suites.at(-1)?.tests.push(name),
                    afterAll: (fn) => void hooks.push(fn),
                },
            },
        );
        for (const hook of hooks) await hook();

        expect(suites).toEqual([
            { title: 'unset base', skip: true, tests: ['skips its cases when CLEFFY_E2E_BASE is unset'] },
        ]);
        expect(unset.log).toEqual([]);
    });
});

afterAll(() => {
    expect(orderedRuns).toEqual(ORDERED_CASES);
    expect(ranCases).toEqual([`wired page#1 ${BASE}`]);
    expect(wired.launches()).toBe(1);
    expect(wired.log.at(-1)).toBe('browser.close');
    const evidence = JSON.parse(
        readFileSync(evidencePath(wiredEvidence, CASE.file, 'runs a case through vitest hooks'), 'utf8'),
    ) as TrialEvidence;
    rmSync(wiredEvidence, { recursive: true, force: true });
    expect(evidence).toMatchObject({ file: CASE.file, case: 'runs a case through vitest hooks', outcomes: ['wired'] });
});

const SUBSCRIBED = 'qa-subscribed@cleffy.test';
// A string, so vitest's transform leaves the import() for the Vite dev server to resolve in the page.
const STRIPE_PRICES = "import('/src/features/billing/pricing.ts').then((m) => m.stripePrices())";

describeTrialBrowser('Trial control', (trial) => {
    trial.case(
        'qa-subscribed keeps Personal after reload in a fresh context',
        async ({ page, context, stack, policy, outcome }) => {
            expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
            await signIn(page, stack, SUBSCRIBED);
            await expectAccountPlan(page, SUBSCRIBED, 'Personal');
            outcome('Personal before reload');

            await page.reload();
            await page.waitForURL(/\/library$/);
            await expectAccountPlan(page, SUBSCRIBED, 'Personal');
            outcome('Personal after reload');

            expect(await page.evaluate(STRIPE_PRICES)).toMatchObject({
                personalMonthly: 'price_qa_personal_monthly',
                personalAnnual: 'price_qa_personal_annual',
                teacherMonthly: 'price_qa_teacher_monthly',
                teacherAnnual: 'price_qa_teacher_annual',
            });
            outcome('teacher prices bound');

            expect(policy.blocked()).toEqual({ checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 0 });
        },
    );
});
