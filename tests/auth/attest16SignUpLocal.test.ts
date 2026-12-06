// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { attest16Gate } from '@/features/auth/ageCheck';
import { signUpWithPassword } from '@/features/auth/session';

/**
 * The /register submit path (signUpWithPassword with attest16Gate) against the
 * real GoTrue and before_user_created hook, then the stored auth.users row read
 * back through the admin API. The unit tests only see the request; this sees
 * what the account keeps.
 *
 * Needs the local stack; CI runs it with CLEFFY_REQUIRE_LOCAL_DB=1. The
 * account it makes is deleted at the end.
 *
 *     eval "$(npx supabase status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY)=')"
 *     CLEFFY_LOCAL_SUPABASE_URL="$API_URL" CLEFFY_LOCAL_ANON_KEY="$ANON_KEY" \
 *     CLEFFY_LOCAL_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
 *         npx vitest run tests/auth/attest16SignUpLocal.test.ts
 */

const URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const SERVICE_KEY = process.env.CLEFFY_LOCAL_SERVICE_ROLE_KEY ?? '';
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';
const CONFIGURED = Boolean(URL && ANON_KEY && SERVICE_KEY);

if (REQUIRED && !CONFIGURED) {
    throw new Error('CLEFFY_REQUIRE_LOCAL_DB=1 but the local Supabase URL or keys are missing');
}

const client = (key: string): SupabaseClient =>
    createClient(URL, key, { auth: { persistSession: false, autoRefreshToken: false } });

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => client(ANON_KEY),
    isSupabaseConfigured: () => true,
}));

vi.mock('@/lib/webEvents', () => ({ track: vi.fn() }));

const created: string[] = [];

afterAll(async () => {
    if (!CONFIGURED) {
        return;
    }
    const admin = client(SERVICE_KEY);
    for (const id of created) {
        await admin.auth.admin.deleteUser(id);
    }
});

describe.skipIf(!CONFIGURED)('email/password sign-up against the local stack', () => {
    it('stores user_metadata.age_gate as exactly {method: attest_16, at, v: 1}', async () => {
        const email = `attest16-${randomUUID()}@example.invalid`;
        const gate = attest16Gate();

        await signUpWithPassword(email, `pw-${randomUUID()}`, null, gate);

        const admin = client(SERVICE_KEY);
        const { data: list, error: listError } = await admin.auth.admin.listUsers({ perPage: 1000 });
        expect(listError).toBeNull();
        const id = list.users.find((u) => u.email === email)?.id;
        expect(id, 'the sign-up created an auth.users row').toBeDefined();
        created.push(id!);

        const { data, error } = await admin.auth.admin.getUserById(id!);
        expect(error).toBeNull();
        expect(data.user!.user_metadata['age_gate']).toEqual({ method: 'attest_16', at: gate.at, v: 1 });
        expect(Object.keys(data.user!.user_metadata['age_gate'] as object).sort()).toEqual(['at', 'method', 'v']);
        expect(JSON.stringify(data.user!.user_metadata)).not.toMatch(/country|min_age|birth/);
    });
});
