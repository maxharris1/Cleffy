import { requireUser } from '../_shared/auth.ts';
import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { passwordProblem, passwordProblemMessage } from '../_shared/passwordPolicy.ts';
import { checkRateLimit, clientKey, serviceClient } from '../_shared/rateLimit.ts';
import { isJsonObject, readCappedJson } from '../_shared/readCappedJson.ts';
import { verifyTurnstileRequest } from '../_shared/turnstileVerify.ts';
import {
    type CallerAuth,
    type GrantRecord,
    type GrantTier,
    handleAccessGrantAccept,
    mapAcceptRpcError,
} from './handler.ts';

const resolveCaller = async (request: Request): Promise<CallerAuth> => {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) return { kind: 'none' };
    const bearer = authHeader.slice('Bearer '.length).trim();
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    if (!bearer || (anonKey && bearer === anonKey)) return { kind: 'none' };

    const auth = await requireUser(request);
    if (auth.ok) {
        return {
            kind: 'user',
            userId: auth.caller.userId,
            isAnonymous: auth.caller.isAnonymous,
            userType: auth.caller.userType,
        };
    }
    return auth.response.status >= 500 ? { kind: 'misconfigured' } : { kind: 'invalid' };
};

const parseAcceptRpcRow = (
    data: unknown,
): { id: string; tier: GrantTier; starts_at: string; ends_at: string } | null => {
    if (!isJsonObject(data)) return null;
    const { id, tier, starts_at, ends_at } = data;
    if (
        typeof id !== 'string' ||
        !id ||
        (tier !== 'teacher' && tier !== 'personal') ||
        typeof starts_at !== 'string' ||
        !starts_at ||
        typeof ends_at !== 'string' ||
        !ends_at
    ) {
        return null;
    }
    return { id, tier, starts_at, ends_at };
};

Deno.serve((req) =>
    handleAccessGrantAccept(req, {
        json: jsonResponse,
        options: optionsResponse,
        readJson: readCappedJson,
        checkRateLimit,
        clientKey,
        resolveCaller,
        findGrant: async (tokenHash) => {
            const admin = serviceClient();
            if (!admin) return { ok: false };
            const { data, error } = await admin
                .from('access_grants')
                .select('id, email, tier, duration_days, token_expires_at, opened_at, accepted_at, revoked_at')
                .eq('token_hash', tokenHash)
                .maybeSingle<GrantRecord>();
            if (error) {
                console.error('Access grant lookup failed', error.code);
                return { ok: false };
            }
            return { ok: true, grant: data };
        },
        markOpened: async (grantId) => {
            const admin = serviceClient();
            if (!admin) return;
            const { error } = await admin
                .from('access_grants')
                .update({ opened_at: new Date().toISOString() })
                .eq('id', grantId)
                .is('opened_at', null);
            if (error) console.error('Access grant opened_at update failed', error.code);
        },
        wasEmailed: async (grantId) => {
            const admin = serviceClient();
            if (!admin) return null;
            const { data, error } = await admin
                .from('billing_mail_outbox')
                .select('id')
                .eq('kind', 'access_grant_invite')
                .eq('dedupe_key', grantId)
                .eq('status', 'sent')
                .maybeSingle();
            if (error) {
                console.error('Access grant mail lookup failed', error.code);
                return null;
            }
            return data !== null;
        },
        emailTaken: async (email) => {
            const admin = serviceClient();
            if (!admin) return null;
            const { data, error } = await admin.rpc('guest_email_taken', { p_email: email });
            if (error || typeof data !== 'boolean') {
                console.error('Access grant account lookup failed', error?.code);
                return null;
            }
            return data;
        },
        ageGateProblem: async (gate) => {
            const admin = serviceClient();
            if (!admin) return 'unknown';
            const { data, error } = await admin.rpc('age_gate_problem_for', {
                p_user_metadata: { age_gate: gate },
                p_is_anonymous: false,
            });
            if (error || (data !== null && typeof data !== 'string')) {
                console.error('Access grant age check failed', error?.code);
                return 'unknown';
            }
            return data;
        },
        password: { passwordProblem, passwordProblemMessage },
        verifyCaptcha: verifyTurnstileRequest,
        createUser: async ({ email, password, ageGate }) => {
            const admin = serviceClient();
            if (!admin) return { ok: false, reason: 'failed' };
            const { data, error } = await admin.auth.admin.createUser({
                email,
                password,
                email_confirm: true,
                user_metadata: { age_gate: ageGate },
            });
            if (!error && data.user) return { ok: true, userId: data.user.id };
            if (error?.code === 'email_exists' || /already been registered/i.test(error?.message ?? '')) {
                return { ok: false, reason: 'email_exists' };
            }
            if (error?.code === 'weak_password') return { ok: false, reason: 'weak_password' };
            console.error('Access grant account creation failed', error?.code);
            return { ok: false, reason: 'failed' };
        },
        deleteUser: async (userId) => {
            try {
                const result = await serviceClient()?.auth.admin.deleteUser(userId);
                if (result && !result.error) return;
                console.error('Access grant account cleanup failed', userId, result?.error?.code);
            } catch {
                console.error('Access grant account cleanup failed', userId);
            }
        },
        acceptGrant: async (tokenHash, userId) => {
            const admin = serviceClient();
            if (!admin) return { ok: false, reason: 'unavailable' };
            const { data, error } = await admin.rpc('accept_access_grant', {
                p_token_hash: tokenHash,
                p_user: userId,
            });
            if (error) {
                const reason = mapAcceptRpcError(error);
                if (reason === 'unavailable') {
                    console.error('Access grant accept failed', error.code);
                }
                return { ok: false, reason };
            }
            const row = parseAcceptRpcRow(data);
            if (!row) {
                console.error('Access grant accept returned malformed payload');
                return { ok: false, reason: 'unavailable' };
            }
            const { data: meta, error: metaError } = await admin
                .from('access_grants')
                .select('accepted_at')
                .eq('id', row.id)
                .maybeSingle<{ accepted_at: string | null }>();
            if (metaError) {
                console.error('Access grant accepted_at lookup failed', metaError.code);
            }
            return {
                ok: true,
                grant: {
                    tier: row.tier,
                    starts_at: row.starts_at,
                    ends_at: row.ends_at,
                    accepted_at: typeof meta?.accepted_at === 'string' ? meta.accepted_at : null,
                },
            };
        },
    }),
);
