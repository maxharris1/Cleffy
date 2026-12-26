import { createHash, randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { attest16Gate } from '@/features/auth/ageCheck';

/**
 * Invites are made per run so the seeded qa-free-access-invite stays for the
 * free-access QA journey. Reminder delivery is not proven: the lane has no
 * mail provider, so the rows are only scheduled.
 *
 * Needs a QA lane (npm run qa:boot) for the functions server:
 *
 *     eval "$(npx supabase status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY)=')"
 *     CLEFFY_LOCAL_SUPABASE_URL="$API_URL" CLEFFY_LOCAL_ANON_KEY="$ANON_KEY" \
 *     CLEFFY_LOCAL_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
 *     CLEFFY_LOCAL_FUNCTIONS_URL="$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")" \
 *         npx vitest run tests/qa/giftAcceptanceJourney.test.ts
 */

const SUPABASE_URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const SERVICE_KEY = process.env.CLEFFY_LOCAL_SERVICE_ROLE_KEY ?? '';
const FUNCTIONS_URL = (process.env.CLEFFY_LOCAL_FUNCTIONS_URL ?? '').trim();
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';
const CONFIGURED = Boolean(SUPABASE_URL && ANON_KEY && SERVICE_KEY && FUNCTIONS_URL);

if (REQUIRED && !CONFIGURED) {
    throw new Error('CLEFFY_REQUIRE_LOCAL_DB=1 but the local Supabase URL, keys or functions URL are missing');
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const requestHosts = new Set<string>();

const recordingFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    requestHosts.add(new URL(url).hostname);
    return fetch(input, init);
};

const client = (key: string): SupabaseClient =>
    createClient(SUPABASE_URL, key, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: recordingFetch },
    });

const tokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

const accept = async (token: string, accessToken: string | null) => {
    const res = await recordingFetch(`${FUNCTIONS_URL}/functions/v1/access-grant-accept`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: ANON_KEY,
            Authorization: `Bearer ${accessToken ?? ANON_KEY}`,
        },
        body: JSON.stringify({ action: 'accept', token }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const run = randomUUID();
const recipientEmail = `gift-recipient-${run}@example.invalid`;
const otherEmail = `gift-other-${run}@example.invalid`;
const unusedEmail = `gift-unused-${run}@example.invalid`;
const password = `Gift-${run}`;
const inviteToken = `gift-journey-${run}`;
const expiredToken = `gift-journey-expired-${run}`;

const userIds: string[] = [];
const grantIds: string[] = [];

const admin = () => client(SERVICE_KEY);

const issueInvite = async (token: string, email: string): Promise<string> => {
    const { data, error } = await admin().rpc('create_access_grant', {
        p_token_hash: tokenHash(token),
        p_tier: 'teacher',
        p_duration_days: 180,
        p_granted_by: 'qa-seed',
        p_email: email,
    });
    expect(error).toBeNull();
    grantIds.push(data as string);
    return data as string;
};

const signUp = async (email: string) => {
    const { data, error } = await client(ANON_KEY).auth.signUp({
        email,
        password,
        options: { data: { age_gate: attest16Gate() } },
    });
    expect(error).toBeNull();
    expect(data.session, 'local sign-up returns a session (confirmations are off)').not.toBeNull();
    userIds.push(data.user!.id);
    return { userId: data.user!.id, accessToken: data.session!.access_token };
};

const signedInClient = async (email: string): Promise<SupabaseClient> => {
    const fresh = client(ANON_KEY);
    const { error } = await fresh.auth.signInWithPassword({ email, password });
    expect(error).toBeNull();
    return fresh;
};

const userIdFor = async (email: string): Promise<string | undefined> => {
    const { data, error } = await admin().auth.admin.listUsers({ perPage: 1000 });
    expect(error).toBeNull();
    return data.users.find((u) => u.email === email)?.id;
};

const count = async (table: string, column: string, values: string[], extra: Record<string, string> = {}) => {
    let query = admin().from(table).select('*', { count: 'exact', head: true }).in(column, values);
    for (const [key, value] of Object.entries(extra)) query = query.eq(key, value);
    const { count: n, error } = await query;
    expect(error).toBeNull();
    return n;
};

const reminders = async (grantId: string) => {
    const { data, error } = await admin()
        .from('billing_mail_outbox')
        .select('id, next_attempt_at, status')
        .eq('kind', 'access_ending_reminder')
        .eq('payload->>grantId', grantId)
        .order('id');
    expect(error).toBeNull();
    return data!;
};

let inviteId = '';
let expiredId = '';
let recipient = { userId: '', accessToken: '' };
let other = { userId: '', accessToken: '' };

beforeAll(async () => {
    if (!CONFIGURED) return;
    inviteId = await issueInvite(inviteToken, recipientEmail);
    expiredId = await issueInvite(expiredToken, otherEmail);
    const { error } = await admin()
        .from('access_grants')
        .update({ token_expires_at: new Date(Date.now() - 60_000).toISOString() })
        .eq('id', expiredId);
    expect(error).toBeNull();
});

afterAll(async () => {
    if (!CONFIGURED) return;
    const service = admin();
    if (grantIds.length > 0) {
        await service.from('billing_mail_outbox').delete().in('payload->>grantId', grantIds);
        await service.from('access_grants').delete().in('id', grantIds);
    }
    for (const id of userIds) await service.auth.admin.deleteUser(id);
});

describe.skipIf(!CONFIGURED)(
    'free-access gift acceptance through local auth, the function and the database',
    { shuffle: false },
    () => {
        it('a signed-out accept of a never-emailed invite asks for sign-in and creates no account', async () => {
            expect(await accept(inviteToken, null)).toEqual({ status: 401, body: { error: 'sign_in_required' } });
            expect(await userIdFor(recipientEmail)).toBeUndefined();
        });

        it('another account is refused the invite and stays free with no grant', async () => {
            other = await signUp(otherEmail);
            expect(await accept(inviteToken, other.accessToken)).toEqual({
                status: 409,
                body: { error: 'wrong_account' },
            });

            const { data: grant } = await admin()
                .from('access_grants')
                .select('accepted_at, user_id')
                .eq('id', inviteId)
                .single();
            expect(grant).toEqual({ accepted_at: null, user_id: null });
            const { data: ent } = await (await signedInClient(otherEmail)).rpc('get_entitlements', {});
            expect((ent as { tier: string }).tier).toBe('free');
            expect(await count('access_grants', 'user_id', [other.userId])).toBe(0);
        });

        it('an expired invite issues nothing, signed in or signed out', async () => {
            expect(await accept(expiredToken, other.accessToken)).toEqual({ status: 410, body: { error: 'expired' } });
            expect(await accept(expiredToken, null)).toEqual({ status: 410, body: { error: 'expired' } });
            expect(await userIdFor(unusedEmail)).toBeUndefined();
            expect(await count('access_grants', 'user_id', [other.userId])).toBe(0);
        });

        it('the recipient signs up, accepts, and keeps Teacher after a fresh sign-in', async () => {
            recipient = await signUp(recipientEmail);
            const first = await accept(inviteToken, recipient.accessToken);
            expect(first.status).toBe(200);
            expect(first.body).toMatchObject({ tier: 'teacher', waiting: false });

            const reloaded = await signedInClient(recipientEmail);
            const { data: ent, error } = await reloaded.rpc('get_entitlements', {});
            expect(error).toBeNull();
            expect(ent).toMatchObject({ tier: 'teacher', source: 'grant', access_grant: { state: 'active' } });

            const before = await reminders(inviteId);
            expect(before).toHaveLength(2);
            expect(before.every((r) => r.status === 'pending')).toBe(true);

            const { data: session } = await reloaded.auth.getSession();
            const again = await accept(inviteToken, session.session!.access_token);
            expect(again.status).toBe(200);
            expect(again.body).toEqual(first.body);

            expect(await count('access_grants', 'user_id', [recipient.userId])).toBe(1);
            expect(await reminders(inviteId)).toEqual(before);
        });

        it('acceptance makes no checkout, subscription or invite mail, and talks only to local hosts', async () => {
            const users = [recipient.userId, other.userId];
            expect(await count('subscriptions', 'user_id', users)).toBe(0);
            expect(await count('checkout_consents', 'user_id', users)).toBe(0);
            expect(await count('billing_mail_outbox', 'dedupe_key', grantIds, { kind: 'access_grant_invite' })).toBe(0);
            expect(await count('billing_mail_outbox', 'payload->>grantId', grantIds, { status: 'sent' })).toBe(0);
            expect(await count('access_grants', 'user_id', [other.userId])).toBe(0);
            expect([...requestHosts].filter((host) => !LOCAL_HOSTS.has(host))).toEqual([]);
        });
    },
);
