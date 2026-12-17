import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from 'playwright';
import {
    FUNCTION_KINDS,
    createNetworkPolicy,
    createTrialSession,
    describeTrialSuite,
    guardRoute,
    guardWebSocket,
    resolveTrialStack,
    type GuardedRoute,
    type GuardedWebSocket,
    type TrialBrowser,
    type TrialContext,
    type TrialStack,
} from './harness';

const BASE = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:54321';

function stack(): TrialStack {
    return { base: new URL(BASE), supabaseUrl: new URL(API) };
}

type FakeRoute = GuardedRoute & { continued: number; aborts: (string | undefined)[] };

function fakeRoute(url: string, method = 'GET'): FakeRoute {
    const route: FakeRoute = {
        continued: 0,
        aborts: [],
        request: () => ({ url: () => url, method: () => method }),
        continue: async () => {
            route.continued += 1;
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

    it.each(['http://127.0.0.1:5173', 'http://localhost:5173', 'http://[::1]:5173'])('accepts loopback %s', (url) => {
        const resolved = resolveTrialStack({
            CLEFFY_E2E_BASE: url,
            CLEFFY_LOCAL_SUPABASE_URL: url.replace('5173', '54321'),
        });
        expect(resolved?.base.origin).toBe(new URL(url).origin);
        expect(resolved?.supabaseUrl.port).toBe('54321');
    });
});

describe('network policy', () => {
    it('denies and counts checkout, portal, billing and mail on local functions without calling continue', async () => {
        const { policy, routes } = await drive([
            [`${API}/functions/v1/stripe-checkout`, 'POST'],
            [`${API}/functions/v1/stripe-portal`, 'POST'],
            [`${API}/functions/v1/billing-cancel`, 'POST'],
            [`${API}/functions/v1/billing-mail-outbox`, 'POST'],
        ]);
        expectAborted(routes);
        expect(policy.blocked()).toEqual({ checkout: 1, portal: 1, billing: 1, mail: 1, function: 0, external: 0 });
        expect(policy.blockedNames()).toEqual([
            'stripe-checkout',
            'stripe-portal',
            'billing-cancel',
            'billing-mail-outbox',
        ]);
    });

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

function fakeBrowser() {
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
                },
                async newPage() {
                    log.push(`newPage#${id}`);
                    return { id };
                },
                async close() {
                    log.push(`context.close#${id}`);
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

        await session.run(async ({ page, context, policy }) => {
            fake.log.push(`body page#${page.id}`);
            expect(await context.newPage()).toEqual({ id: 1 });
            policy.decide('https://example.com/', 'GET');
            tallies.push(policy.blocked().external);
        });
        await session.run(async ({ page, policy }) => {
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

    it('closes the context when the case body throws', async () => {
        const fake = fakeBrowser();
        const session = createTrialSession({ stack: stack(), launch: fake.launch });
        await expect(
            session.run(async () => {
                throw new Error('case failed');
            }),
        ).rejects.toThrow('case failed');
        expect(fake.log.at(-1)).toBe('context.close#1');
    });

    it('does not launch a browser that no case used', async () => {
        const fake = fakeBrowser();
        await createTrialSession({ stack: stack(), launch: fake.launch }).close();
        expect(fake.log).toEqual([]);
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

const wired = fakeBrowser();
const ranCases: string[] = [];

describeTrialSuite(
    'describeTrialSuite with a stack',
    (trial) => {
        trial.case('runs a case through vitest hooks', async ({ page, stack }) => {
            ranCases.push(`wired page#${page.id} ${stack.base.origin}`);
        });
    },
    { env: { CLEFFY_E2E_BASE: BASE, CLEFFY_LOCAL_SUPABASE_URL: API }, launch: wired.launch },
);

const unset = fakeBrowser();

describeTrialSuite(
    'describeTrialSuite without CLEFFY_E2E_BASE',
    (trial) => {
        trial.case('skips its cases when CLEFFY_E2E_BASE is unset', async () => {
            ranCases.push('unset');
            throw new Error('skipped case ran');
        });
    },
    { env: { CLEFFY_LOCAL_SUPABASE_URL: API }, launch: unset.launch },
);

afterAll(() => {
    expect(ranCases).toEqual([`wired page#1 ${BASE}`]);
    expect(wired.launches()).toBe(1);
    expect(wired.log.at(-1)).toBe('browser.close');
    expect(unset.log).toEqual([]);
});
