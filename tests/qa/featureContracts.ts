export interface FunctionProbe {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';
    status: '2xx' | number;
}

export interface SignedOutRouteCheck {
    route: '/cancel' | '/invite';
    texts: readonly [string, ...string[]];
}

export interface FunctionContract {
    name: string;
    probes: readonly FunctionProbe[];
    signedOutRoutes?: readonly SignedOutRouteCheck[];
}

export const SRC_AREAS = [
    'src/app',
    'src/assets',
    'src/features',
    'src/lib',
    'src/state',
    'src/sync',
    'src/test',
    'src/types',
    'src/ui',
] as const;

export const FEATURE_AREAS = [
    'src/features/account',
    'src/features/auth',
    'src/features/billing',
    'src/features/call',
    'src/features/demo',
    'src/features/export',
    'src/features/fingering',
    'src/features/import',
    'src/features/imslp',
    'src/features/install',
    'src/features/legal',
    'src/features/library',
    'src/features/marketing',
    'src/features/moderation',
    'src/features/notes',
    'src/features/playback',
    'src/features/roster',
    'src/features/share',
    'src/features/student',
    'src/features/viewer',
] as const;

export const FUNCTION_CONTRACTS: readonly FunctionContract[] = [
    { name: 'access-grant', probes: [{ method: 'DELETE', status: 405 }] },
    { name: 'access-grant-accept', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'admin-alerts', probes: [{ method: 'GET', status: 405 }] },
    { name: 'analyze-annotations', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'analyze-notes', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    {
        name: 'billing-cancel',
        probes: [{ method: 'OPTIONS', status: '2xx' }],
        signedOutRoutes: [{ route: '/cancel', texts: ['Cancel your subscription', 'Email me a cancel link'] }],
    },
    { name: 'billing-mail-outbox', probes: [{ method: 'GET', status: 405 }] },
    { name: 'call-ice', probes: [{ method: 'GET', status: 404 }] },
    { name: 'content-moderation', probes: [] },
    { name: 'content-notices', probes: [{ method: 'GET', status: 405 }] },
    { name: 'content-report', probes: [] },
    { name: 'delete-account', probes: [] },
    { name: 'district-retention-notices', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'guest-email-confirm', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'guest-email-start', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'imslp-download', probes: [] },
    { name: 'imslp-search', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'imslp-sync', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'imslp-work', probes: [] },
    { name: 'resend-inbound', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'score-analyze', probes: [{ method: 'OPTIONS', status: '2xx' }] },
    { name: 'share-invite', probes: [{ method: 'GET', status: 404 }] },
    {
        name: 'share-invite-accept',
        probes: [{ method: 'GET', status: 404 }],
        signedOutRoutes: [{ route: '/invite', texts: ["This link isn't available."] }],
    },
    { name: 'share-session', probes: [{ method: 'GET', status: 404 }] },
    { name: 'stripe-checkout', probes: [] },
    { name: 'stripe-portal', probes: [] },
    { name: 'stripe-webhook', probes: [] },
    { name: 'student-claim', probes: [] },
    { name: 'student-login', probes: [] },
    { name: 'student-provision', probes: [] },
];

export const ALL_CONTRACT_AREAS: readonly string[] = [
    ...SRC_AREAS,
    ...FEATURE_AREAS,
    ...FUNCTION_CONTRACTS.map((fn) => `supabase/functions/${fn.name}`),
].sort();
