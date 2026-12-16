import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { checkRateLimit, clientKey, serviceClient } from '../_shared/rateLimit.ts';
import { readCappedJson } from '../_shared/readCappedJson.ts';
import { type GrantRecord, handleAccessGrantAccept } from './handler.ts';

Deno.serve((req) =>
    handleAccessGrantAccept(req, {
        json: jsonResponse,
        options: optionsResponse,
        readJson: readCappedJson,
        checkRateLimit,
        clientKey,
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
    }),
);
