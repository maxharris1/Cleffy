export type TrialStack = { base: URL; supabaseUrl: URL };

export type BlockedKind = 'checkout' | 'portal' | 'billing' | 'mail' | 'function' | 'external';

export type Decision = { allow: true } | { allow: false; kind: BlockedKind; name: string };

export type NetworkPolicy = {
    decide(url: string, method: string): Decision;
    blocked(): Record<BlockedKind, number>;
    blockedNames(): readonly string[];
};

/** The slice of Playwright's `Route` the guard uses, so a fake transport can stand in offline. */
export type GuardedRoute = {
    request(): { url(): string; method(): string };
    continue(): Promise<void>;
    abort(errorCode?: string): Promise<void>;
};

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
    return {
        base: loopbackUrl('CLEFFY_E2E_BASE', base),
        supabaseUrl: loopbackUrl('CLEFFY_LOCAL_SUPABASE_URL', supabaseUrl),
    };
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

    function deny(kind: BlockedKind, name: string): Decision {
        counts[kind] += 1;
        names.push(name);
        return { allow: false, kind, name };
    }

    function classify(url: URL, method: string): Decision {
        if (url.origin === opts.stack.base.origin) return { allow: true };
        if (url.origin !== opts.stack.supabaseUrl.origin) return deny('external', `${url.origin}${url.pathname}`);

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
        blocked: () => ({ ...counts }),
        blockedNames: () => [...names],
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
