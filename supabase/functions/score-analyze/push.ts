import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { jsonResponse } from '../_shared/cors.ts';
import type { ScorePdfSource } from '../_shared/imslpPdfCache.ts';

const STALE_PROCESSING_MS = 20 * 60 * 1000;
const SIGNED_URL_TTL_SEC = 3600;

// SupabaseClient, not ReturnType<typeof createClient>: under deno check the
// latter's schema generics resolve to `never`, and every query on it fails to type.
export type UserClient = SupabaseClient;

export const upsertAnalysis = (
    userClient: UserClient,
    documentId: string,
    userId: string,
    patch: Record<string, unknown>,
) =>
    userClient.from('score_analyses').upsert(
        {
            document_id: documentId,
            created_by: userId,
            progress: null,
            error: null,
            score: null,
            ...patch,
        },
        { onConflict: 'document_id' },
    );

export interface PushJob {
    userId: string;
    documentId: string;
    storagePath: string;
    pageCount: number;
    pdfSource: ScorePdfSource;
}

export const handlePush = async (
    userClient: UserClient,
    { userId, documentId, storagePath, pageCount, pdfSource }: PushJob,
): Promise<Response> => {
    const { data: existing } = await userClient
        .from('score_analyses')
        .select('status, updated_at')
        .eq('document_id', documentId)
        .maybeSingle();
    if (existing && (existing.status === 'pending' || existing.status === 'processing')) {
        const age = Date.now() - new Date(existing.updated_at).getTime();
        if (age < STALE_PROCESSING_MS) {
            return jsonResponse({ ok: false, code: 'already_running' }, 409);
        }
    }

    const { data: signed, error: signError } = await userClient.storage
        .from('scores')
        .createSignedUrl(storagePath, SIGNED_URL_TTL_SEC);
    if (signError || !signed?.signedUrl) {
        return jsonResponse({ error: 'Could not sign PDF URL' }, 502);
    }

    const { error: pendingError } = await upsertAnalysis(userClient, documentId, userId, { status: 'pending' });
    if (pendingError) {
        return jsonResponse({ error: 'Could not record analysis' }, 500);
    }

    const serviceUrl = Deno.env.get('OMR_SERVICE_URL');
    const serviceSecret = Deno.env.get('OMR_SERVICE_SECRET');
    if (!serviceUrl || !serviceSecret) {
        await upsertAnalysis(userClient, documentId, userId, { status: 'failed', error: 'service_unreachable' });
        return jsonResponse({ ok: false, code: 'service_unreachable' }, 502);
    }

    try {
        const res = await fetch(`${serviceUrl.replace(/\/$/, '')}/jobs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-omr-secret': serviceSecret },
            body: JSON.stringify({
                documentId,
                pdfSignedUrl: signed.signedUrl,
                pageCount,
                readThroughPath: pdfSource === 'read-through-copy' ? storagePath : null,
            }),
            signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 429) {
            await upsertAnalysis(userClient, documentId, userId, { status: 'failed', error: 'queue_full' });
            return jsonResponse({ ok: false, code: 'queue_full' }, 503);
        }
        if (!res.ok) {
            await upsertAnalysis(userClient, documentId, userId, { status: 'failed', error: 'service_unreachable' });
            return jsonResponse({ ok: false, code: 'service_unreachable' }, 502);
        }
    } catch {
        await upsertAnalysis(userClient, documentId, userId, { status: 'failed', error: 'service_unreachable' });
        return jsonResponse({ ok: false, code: 'service_unreachable' }, 502);
    }

    return jsonResponse({ ok: true, documentId, status: 'pending' }, 202);
};
