import { requireUser } from '../_shared/auth.ts';
import { callIceEnabled, handleCallIce, iceServersFor } from '../_shared/callIce.ts';
import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { logError } from '../_shared/errorReporting.ts';
import { supabaseQuotaBackend } from '../_shared/quota.ts';
import { checkRateLimit, serviceClient } from '../_shared/rateLimit.ts';
import { readCappedJson } from '../_shared/readCappedJson.ts';

const env = (name: string): string | undefined => Deno.env.get(name);

Deno.serve((req) =>
    handleCallIce(req, {
        enabled: () => callIceEnabled(env),
        json: jsonResponse,
        options: optionsResponse,
        readJson: readCappedJson,
        authenticate: requireUser,
        checkRateLimit,
        scoreAccess: async ({ userClient }, scoreId) => {
            const { data: role, error } = await userClient.rpc('document_role', { doc: scoreId });
            if (error) {
                logError('call-ice', error, { code: 'call_ice_role_read' });
                return null;
            }
            if (typeof role !== 'string') {
                return { role: null, ownerId: null };
            }
            const { data: doc, error: docError } = await userClient
                .from('documents')
                .select('owner_id')
                .eq('id', scoreId)
                .maybeSingle();
            if (docError) {
                logError('call-ice', docError, { code: 'call_ice_owner_read' });
                return null;
            }
            return { role, ownerId: (doc?.owner_id as string | undefined) ?? null };
        },
        rosterAccess: async ({ userClient, userId }, rosterId) => {
            const admin = serviceClient();
            if (!admin) {
                return { ok: false };
            }
            const { data, error } = await admin
                .from('managed_students')
                .select('teacher_id, student_user_id, archived_at, access_revoked_at')
                .eq('id', rosterId)
                .maybeSingle();
            if (error) {
                logError('call-ice', error, { code: 'call_ice_roster_read' });
                return { ok: false };
            }
            if (!data) {
                return { ok: true, row: null };
            }
            const archived = data.archived_at !== null;
            let revoked = false;
            if (!archived && userId === data.student_user_id && data.access_revoked_at !== null) {
                const { data: isRevoked, error: revError } = await userClient.rpc('student_access_revoked');
                if (revError) {
                    logError('call-ice', revError, { code: 'call_ice_revocation_read' });
                    return { ok: false };
                }
                revoked = isRevoked !== false;
            }
            return {
                ok: true,
                row: {
                    teacherId: data.teacher_id as string,
                    studentUserId: data.student_user_id as string,
                    archived,
                    revoked,
                },
            };
        },
        ownerEntitlements: (ownerId) => {
            const admin = serviceClient();
            return admin ? supabaseQuotaBackend(admin).getEntitlements(ownerId) : Promise.resolve(null);
        },
        iceServers: () => iceServersFor({ env, fetch, log: (err, ctx) => logError('call-ice', err, ctx) }),
    }),
);
