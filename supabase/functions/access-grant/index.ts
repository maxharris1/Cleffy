import { enqueueBillingMail } from '../_shared/billingMail.ts';
import { drainInBackground } from '../_shared/billingMailWorker.ts';
import { logError } from '../_shared/errorReporting.ts';
import { checkRateLimit, clientKey, serviceClient } from '../_shared/rateLimit.ts';
import { readCappedJsonObject } from '../_shared/readCappedJson.ts';
import { secretsEqual } from '../_shared/secretCompare.ts';
import type { StripeMode } from '../_shared/stripeMode.ts';
import { type GrantRow, handleAccessGrant } from './handler.ts';

/**
 * Admin endpoint for creating, listing, and revoking free-access grants from
 * the Cleffy CRM. Authenticated only by `x-access-grant-secret` against
 * `ACCESS_GRANT_SECRET`.
 * `supabase functions deploy access-grant --no-verify-jwt`
 */

const env = (name: string): string | undefined => Deno.env.get(name);

const appUrl = (): string => (env('APP_URL')?.trim() || 'https://cleffy.io').replace(/\/+$/, '');

const mailModeForAppUrl = (url: string): StripeMode =>
    /^https:\/\/(www\.)?cleffy\.io$/i.test(url.replace(/\/+$/, '')) ? 'live' : 'test';

Deno.serve((req) =>
    handleAccessGrant(req, {
        secret: () => env('ACCESS_GRANT_SECRET') ?? null,
        appUrl,
        now: () => Date.now(),
        randomToken: () => crypto.getRandomValues(new Uint8Array(32)),
        secretsEqual,
        clientKey,
        checkRateLimit,
        readJson: readCappedJsonObject,
        createGrant: async (input) => {
            const admin = serviceClient();
            if (!admin) {
                return { ok: false, message: 'Database client is not configured' };
            }
            const { data: grantId, error } = await admin.rpc('create_access_grant', {
                p_token_hash: input.tokenHash,
                p_tier: input.tier,
                p_duration_days: input.days,
                p_granted_by: input.grantedBy,
                p_email: input.email,
                p_note: input.note,
                p_first_name: input.firstName,
            });
            if (error || typeof grantId !== 'string') {
                return { ok: false, message: error?.message ?? 'create_access_grant returned no id' };
            }
            const { data: row, error: readError } = await admin
                .from('access_grants')
                .select('token_expires_at')
                .eq('id', grantId)
                .single();
            const tokenExpiresAt = (row as { token_expires_at?: unknown } | null)?.token_expires_at;
            if (readError || typeof tokenExpiresAt !== 'string') {
                return { ok: false, message: readError?.message ?? 'could not read token_expires_at' };
            }
            return { ok: true, grantId, tokenExpiresAt };
        },
        listGrantsByEmail: async (email) => {
            const admin = serviceClient();
            if (!admin) {
                return { ok: false, message: 'Database client is not configured' };
            }
            const { data, error } = await admin
                .from('access_grants')
                .select(
                    'id, tier, duration_days, note, created_at, token_expires_at, opened_at, accepted_at, starts_at, ends_at, revoked_at',
                )
                .eq('email', email)
                .order('created_at', { ascending: false });
            if (error) {
                return { ok: false, message: error.message };
            }
            return { ok: true, grants: (data as GrantRow[] | null) ?? [] };
        },
        revokeGrant: async (grantId) => {
            const admin = serviceClient();
            if (!admin) {
                return { ok: false, message: 'Database client is not configured' };
            }
            const { data: updated, error: updateError } = await admin
                .from('access_grants')
                .update({ revoked_at: new Date().toISOString() })
                .eq('id', grantId)
                .is('revoked_at', null)
                .select('id, revoked_at')
                .maybeSingle();
            if (updateError) {
                return { ok: false, message: updateError.message };
            }
            const updatedAt = (updated as { revoked_at?: unknown } | null)?.revoked_at;
            if (typeof updatedAt === 'string') {
                return { ok: true, status: 'revoked', revokedAt: updatedAt };
            }
            const { data: existing, error: readError } = await admin
                .from('access_grants')
                .select('id, revoked_at')
                .eq('id', grantId)
                .maybeSingle();
            if (readError) {
                return { ok: false, message: readError.message };
            }
            if (!existing) {
                return { ok: true, status: 'not_found' };
            }
            const existingAt = (existing as { revoked_at?: unknown }).revoked_at;
            if (typeof existingAt !== 'string') {
                return { ok: false, message: 'grant was not revoked' };
            }
            return { ok: true, status: 'already_revoked', revokedAt: existingAt };
        },
        enqueueInviteMail: (grantId, payload) =>
            enqueueBillingMail('access_grant_invite', grantId, mailModeForAppUrl(appUrl()), { ...payload }),
        drainInBackground,
        logError: (code, err) => logError('access-grant', err, { code }),
    }),
);
