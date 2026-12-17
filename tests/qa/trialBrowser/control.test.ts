import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Route } from 'playwright';
import {
    FUNCTION_KINDS,
    createNetworkPolicy,
    guardRoute,
    resolveTrialStack,
    type GuardedRoute,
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
