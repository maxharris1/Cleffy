import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import { PLAN_LABELS } from '@/features/billing/pricing';
import type { EntitlementQuote } from '@/types/database';

export type TrialStack = { base: URL; supabaseUrl: URL };

export type BlockedKind = 'checkout' | 'portal' | 'billing' | 'mail' | 'function' | 'external';

export type Decision = { allow: true } | { allow: false; kind: BlockedKind | 'approved'; name: string };

export type NetworkPolicy = {
    decide(url: string, method: string): Decision;
    blocked(): Record<BlockedKind, number>;
    blockedNames(): readonly string[];
    /** Requests the app always makes that are aborted but are not unapproved operations. */
    approvedNames(): readonly string[];
    decideSocket(url: string): Decision;
};

/** The slice of Playwright's `Route` the guard uses, so a fake transport can stand in offline. */
export type GuardedRoute = {
    request(): { url(): string; method(): string };
    continue(): Promise<void>;
    abort(errorCode?: string): Promise<void>;
};

export type GuardedWebSocket = {
    url(): string;
    connectToServer(): unknown;
    close(): Promise<void>;
};

export type TrialContext<P = unknown> = {
    route(url: string, handler: (route: GuardedRoute) => Promise<void>): Promise<unknown>;
    routeWebSocket(url: RegExp, handler: (ws: GuardedWebSocket) => Promise<void>): Promise<void>;
    newPage(): Promise<P>;
    close(): Promise<void>;
};

export type TrialContextOptions = { serviceWorkers: 'block'; viewport: { width: number; height: number } };

export type TrialBrowser<P = unknown, C extends TrialContext<P> = TrialContext<P>> = {
    newContext(options: TrialContextOptions): Promise<C>;
    close(): Promise<void>;
};

export type TrialCaseArgs<P, C> = {
    page: P;
    context: C;
    stack: TrialStack;
    policy: NetworkPolicy;
    outcome(text: string): void;
};

export type TrialCaseBody<P, C> = (args: TrialCaseArgs<P, C>) => Promise<void>;

type FunctionKind = 'checkout' | 'portal' | 'billing' | 'mail';

export const FUNCTION_KINDS: Readonly<Record<string, FunctionKind>> = {
    'stripe-checkout': 'checkout',
    'stripe-portal': 'portal',
    'stripe-webhook': 'billing',
    'billing-cancel': 'billing',
    'access-grant': 'billing',
    'delete-account': 'billing',
    'student-claim': 'billing',
    'student-login': 'billing',
    'billing-mail-outbox': 'mail',
    'resend-inbound': 'mail',
    'guest-email-start': 'mail',
    'guest-email-confirm': 'mail',
    'admin-alerts': 'mail',
    'content-notices': 'mail',
    'content-moderation': 'mail',
    'content-report': 'mail',
    'district-retention-notices': 'mail',
    'share-invite': 'mail',
    'student-provision': 'mail',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const GOTRUE_MAIL_PATHS = new Set(['signup', 'otp', 'magiclink', 'recover', 'resend', 'invite']);
const SUPABASE_ALLOWED_PREFIXES = ['/auth/v1/', '/rest/v1/', '/storage/v1/', '/realtime/v1/'];
// App.tsx mounts Vercel Analytics, which in Vite dev mode injects this script on every page load.
const APPROVED_ABORTS = new Set(['GET https://va.vercel-scripts.com/v1/script.debug.js']);

function loopbackUrl(name: string, raw: string): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`${name} is not a URL`);
    }
    if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
        throw new Error(`${name} must be a plain http loopback URL, got ${url.origin}`);
    }
    return url;
}

export function resolveTrialStack(env: Record<string, string | undefined>): TrialStack | null {
    const base = env.CLEFFY_E2E_BASE;
    const supabaseUrl = env.CLEFFY_LOCAL_SUPABASE_URL;
    if (!base && env.CLEFFY_REQUIRE_LOCAL_DB !== '1') return null;
    if (!base || !supabaseUrl) {
        throw new Error('missing required stack: set CLEFFY_E2E_BASE and CLEFFY_LOCAL_SUPABASE_URL');
    }
    const stack = {
        base: loopbackUrl('CLEFFY_E2E_BASE', base),
        supabaseUrl: loopbackUrl('CLEFFY_LOCAL_SUPABASE_URL', supabaseUrl),
    };
    // Same port on loopback is one server: the app-origin allowance would admit edge functions.
    if (portOf(stack.base) === portOf(stack.supabaseUrl)) {
        throw new Error('CLEFFY_E2E_BASE and CLEFFY_LOCAL_SUPABASE_URL must be distinct loopback origins');
    }
    return stack;
}

function portOf(url: URL): string {
    return url.port || '80';
}

export function createNetworkPolicy(opts: { stack: TrialStack; allowFunctions?: readonly string[] }): NetworkPolicy {
    const allowFunctions = new Set(opts.allowFunctions ?? []);
    const forbidden = [...allowFunctions].filter((name) => name in FUNCTION_KINDS);
    if (forbidden.length > 0) {
        throw new Error(`allowFunctions may not include billing or mail functions: ${forbidden.join(', ')}`);
    }

    const counts: Record<BlockedKind, number> = {
        checkout: 0,
        portal: 0,
        billing: 0,
        mail: 0,
        function: 0,
        external: 0,
    };
    const names: string[] = [];
    const approved: string[] = [];

    function deny(kind: BlockedKind, name: string): Decision {
        counts[kind] += 1;
        names.push(name);
        return { allow: false, kind, name };
    }

    function classify(url: URL, method: string): Decision {
        if (url.origin === opts.stack.base.origin) return { allow: true };
        const name = `${url.origin}${url.pathname}`;
        if (APPROVED_ABORTS.has(`${method.toUpperCase()} ${name}`)) {
            approved.push(name);
            return { allow: false, kind: 'approved', name };
        }
        if (url.origin !== opts.stack.supabaseUrl.origin) return deny('external', name);

        const path = url.pathname;
        const fn = /^\/functions\/v1\/([^/]+)/.exec(path)?.[1];
        if (fn !== undefined) {
            const kind = Object.hasOwn(FUNCTION_KINDS, fn) ? FUNCTION_KINDS[fn] : undefined;
            if (kind) return deny(kind, fn);
            return allowFunctions.has(fn) ? { allow: true } : deny('function', fn);
        }

        const auth = /^\/auth\/v1\/([^/]+)/.exec(path)?.[1];
        if (
            auth !== undefined &&
            (GOTRUE_MAIL_PATHS.has(auth) || auth === 'admin' || (auth === 'user' && method.toUpperCase() === 'PUT'))
        ) {
            return deny('mail', path);
        }

        if (SUPABASE_ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) return { allow: true };
        return deny('external', `${url.origin}${path}`);
    }

    return {
        decide(raw, method) {
            let url: URL;
            try {
                url = new URL(raw);
            } catch {
                return deny('external', 'unparseable-url');
            }
            return classify(url, method);
        },
        decideSocket(raw) {
            let url: URL;
            try {
                url = new URL(raw);
            } catch {
                return deny('external', 'unparseable-url');
            }
            const httpOrigin = url.origin.replace(/^ws/, 'http');
            if (httpOrigin === opts.stack.base.origin) return { allow: true };
            if (httpOrigin === opts.stack.supabaseUrl.origin && url.pathname.startsWith('/realtime/v1/')) {
                return { allow: true };
            }
            return deny('external', `${url.origin}${url.pathname}`);
        },
        blocked: () => ({ ...counts }),
        blockedNames: () => [...names],
        approvedNames: () => [...approved],
    };
}

export function guardRoute(policy: NetworkPolicy): (route: GuardedRoute) => Promise<void> {
    return async (route) => {
        const request = route.request();
        const decision = policy.decide(request.url(), request.method());
        if (!decision.allow) {
            await route.abort('blockedbyclient');
            return;
        }
        await route.continue();
    };
}

export function guardWebSocket(policy: NetworkPolicy): (ws: GuardedWebSocket) => Promise<void> {
    return async (ws) => {
        if (policy.decideSocket(ws.url()).allow) {
            ws.connectToServer();
            return;
        }
        await ws.close();
    };
}

const VIEWPORT = { width: 1280, height: 800 };

const SECRET_LIKE = [
    /@/,
    /token|eyJ|bearer|jwt/i,
    /key|secret|password|sk_|pk_/i,
    /:\/\/|https?:|www\./i,
    /[A-Za-z0-9_-]{32,}/,
];

export function checkOutcome(text: string): string {
    if (SECRET_LIKE.some((pattern) => pattern.test(text))) {
        throw new Error('outcome() refused text that looks like an email, token, key or URL');
    }
    return text;
}

export type TrialEvidence = {
    file: string;
    case: string;
    outcomes: string[];
    blocked: Record<BlockedKind, number>;
};

function slug(text: string): string {
    return text.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function evidencePath(dir: string, file: string, name: string): string {
    return path.join(dir, 'trial-browser', `${slug(file)}--${slug(name)}.json`);
}

async function writeEvidence(dir: string, evidence: TrialEvidence) {
    const target = evidencePath(dir, evidence.file, evidence.case);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
}

export type TrialCaseId = { file: string; name: string };

export type TrialSession<P, C> = {
    run(id: TrialCaseId, body: TrialCaseBody<P, C>): Promise<void>;
    close(): Promise<void>;
};

export function createTrialSession<P, C extends TrialContext<P>>(opts: {
    stack: TrialStack;
    launch: () => Promise<TrialBrowser<P, C>>;
    allowFunctions?: readonly string[];
    evidenceDir?: string;
}): TrialSession<P, C> {
    let browser: Promise<TrialBrowser<P, C>> | undefined;
    return {
        async run(id, body) {
            const policy = createNetworkPolicy({ stack: opts.stack, allowFunctions: opts.allowFunctions });
            browser ??= opts.launch();
            const context = await (await browser).newContext({ serviceWorkers: 'block', viewport: VIEWPORT });
            const outcomes: string[] = [];
            const teardown = async () => {
                try {
                    if (opts.evidenceDir) {
                        await writeEvidence(opts.evidenceDir, {
                            file: id.file,
                            case: id.name,
                            outcomes,
                            blocked: policy.blocked(),
                        });
                    }
                } finally {
                    await context.close();
                }
            };
            try {
                await context.route('**/*', guardRoute(policy));
                await context.routeWebSocket(/.*/, guardWebSocket(policy));
                const page = await context.newPage();
                await body({
                    page,
                    context,
                    stack: opts.stack,
                    policy,
                    outcome: (text) => void outcomes.push(checkOutcome(text)),
                });
            } catch (error) {
                await teardown().catch(() => {});
                throw error;
            }
            await teardown();
        },
        async close() {
            const launched = await browser?.catch(() => undefined);
            await launched?.close();
        },
    };
}

export type TrialSuite<P, C> = { case(name: string, body: TrialCaseBody<P, C>): void };

export type TrialRegistrar = {
    suite(title: string, skip: boolean, body: () => void): void;
    test(name: string, fn: (file: string) => Promise<void>, timeout: number): void;
    afterAll(fn: () => Promise<void>): void;
};

const VITEST_REGISTRAR: TrialRegistrar = {
    suite: (title, skip, body) => describe.skipIf(skip)(title, { shuffle: false }, body),
    test: (name, fn, timeout) => void it(name, ({ task }) => fn(task.file.name), timeout),
    afterAll: (fn) => afterAll(fn),
};

export type TrialDeps<P, C extends TrialContext<P>> = {
    env: Record<string, string | undefined>;
    launch: () => Promise<TrialBrowser<P, C>>;
    register?: TrialRegistrar;
};

export const LOCAL_PASSWORD = 'cleffy-local-test';

export async function signIn(page: Page, stack: TrialStack, email: string) {
    await page.goto(new URL('/login', stack.base).href);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
    await page.getByRole('button', { name: 'Log in' }).click();
    await page.waitForURL(/\/library$/, { timeout: 20_000 });
}

const PLAN_BADGE = new RegExp(`^(${Object.values(PLAN_LABELS).join('|')})( · trial)?$`);

export type EntitlementQuoteStripCounts = {
    get_entitlements: number;
    library_bootstrap: number;
};

type EntitlementRpcName = keyof EntitlementQuoteStripCounts;

const ENTITLEMENT_RPC_ROUTES: ReadonlyArray<readonly [EntitlementRpcName, string]> = [
    ['get_entitlements', '**/rest/v1/rpc/get_entitlements'],
    ['library_bootstrap', '**/rest/v1/rpc/library_bootstrap'],
];

function entitlementRpcName(rawUrl: string): EntitlementRpcName | null {
    try {
        const pathname = rawUrl.includes('://') ? new URL(rawUrl).pathname : (rawUrl.split('?')[0] ?? rawUrl);
        const name = /\/rest\/v1\/rpc\/([^/]+)$/.exec(pathname)?.[1];
        return name === 'get_entitlements' || name === 'library_bootstrap' ? name : null;
    } catch {
        return null;
    }
}

function withQuote(record: Record<string, unknown>, quote: EntitlementQuote | undefined): Record<string, unknown> {
    const next = { ...record };
    if (quote) next.quote = quote;
    else delete next.quote;
    return next;
}

/** Puts `quote` in an entitlement RPC payload, or removes the quote when it is undefined. */
export function replaceEntitlementQuote(url: string, payload: unknown, quote: EntitlementQuote | undefined): unknown {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const rpc = entitlementRpcName(url);
    if (!rpc) return payload;
    const record = payload as Record<string, unknown>;
    if (rpc === 'get_entitlements') return withQuote(record, quote);
    const entitlements = record.entitlements;
    if (!entitlements || typeof entitlements !== 'object' || Array.isArray(entitlements)) return payload;
    return { ...record, entitlements: withQuote(entitlements as Record<string, unknown>, quote) };
}

export function stripEntitlementQuote(url: string, payload: unknown): unknown {
    return replaceEntitlementQuote(url, payload, undefined);
}

/** Serves `quote` from both entitlement RPCs, or withholds the quote when it is undefined. */
export async function serveEntitlementQuote(
    page: Pick<Page, 'route'>,
    quote: EntitlementQuote | undefined,
): Promise<EntitlementQuoteStripCounts> {
    const counts: EntitlementQuoteStripCounts = { get_entitlements: 0, library_bootstrap: 0 };
    for (const [rpc, pattern] of ENTITLEMENT_RPC_ROUTES) {
        await page.route(pattern, async (route) => {
            const response = await route.fetch();
            const real = (await response.json()) as unknown;
            await route.fulfill({ response, json: replaceEntitlementQuote(route.request().url(), real, quote) });
            counts[rpc] += 1;
        });
    }
    return counts;
}

export function withholdEntitlementQuote(page: Pick<Page, 'route'>): Promise<EntitlementQuoteStripCounts> {
    return serveEntitlementQuote(page, undefined);
}

export async function expectAccountPlan(page: Page, email: string, plan: string) {
    await page.getByRole('button', { name: `Account menu (${email})` }).click();
    const menu = page.getByRole('menu');
    await expect.poll(() => menu.getByText(PLAN_BADGE).allTextContents(), { timeout: 20_000 }).toEqual([plan]);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
}

function launchChromium() {
    return chromium.launch(process.env.CLEFFY_UI_CHROMIUM ? { executablePath: process.env.CLEFFY_UI_CHROMIUM } : {});
}

export function describeTrialBrowser(title: string, define: (trial: TrialSuite<Page, BrowserContext>) => void) {
    describeTrialSuite(title, define, { env: process.env, launch: launchChromium });
}

export function describeTrialSuite<P, C extends TrialContext<P>>(
    title: string,
    define: (trial: TrialSuite<P, C>) => void,
    deps: TrialDeps<P, C>,
) {
    const stack = resolveTrialStack(deps.env);
    const session =
        stack && createTrialSession({ stack, launch: deps.launch, evidenceDir: deps.env.CLEFFY_E2E_EVIDENCE_DIR });
    const register = deps.register ?? VITEST_REGISTRAR;
    register.suite(title, !session, () => {
        register.afterAll(async () => session?.close());
        define({
            case: (name, body) =>
                register.test(
                    name,
                    (file) => {
                        if (!session) throw new Error(`${title}: no trial stack`);
                        return session.run({ file, name }, body);
                    },
                    60_000,
                ),
        });
    });
}
