import { deepStrictEqual as assertEquals } from 'node:assert/strict';

import { validateJobRequest } from '../../../services/omr-service/src/jobRequest.ts';
import { scorePdfSource } from '../_shared/imslpPdfCache.ts';
import { handlePush, type UserClient } from './push.ts';

const SUPA = 'https://project.supabase.co';
const SERVICE = 'https://omr.example';
const teacher = '3f1c2a10-0c0b-4000-8000-0000000000a1';
const legacy = '3f1c2a10-0c0b-4000-8000-000000000001';
const original = '3f1c2a10-0c0b-4000-8000-000000000002';
const legacyPdf = `${legacy}/original.pdf`;

const userClient = {
    from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
        upsert: async () => ({ error: null }),
    }),
    storage: {
        from: () => ({
            createSignedUrl: async (path: string) => ({
                data: { signedUrl: `${SUPA}/storage/v1/object/sign/scores/${path}?token=t` },
                error: null,
            }),
        }),
    },
} as unknown as UserClient;

const withWorker = async <T>(run: () => Promise<T>): Promise<{ result: T; workerAccepted: boolean[] }> => {
    const workerAccepted: boolean[] = [];
    const realFetch = globalThis.fetch;
    Deno.env.set('OMR_SERVICE_URL', SERVICE);
    Deno.env.set('OMR_SERVICE_SECRET', 'secret');
    globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
        const job = validateJobRequest(JSON.parse(String(init?.body)), SUPA);
        workerAccepted.push(job !== null);
        return job
            ? new Response(JSON.stringify({ ok: true, queued: true }), { status: 202 })
            : new Response(JSON.stringify({ error: 'Invalid job request' }), { status: 400 });
    };
    try {
        return { result: await run(), workerAccepted };
    } finally {
        globalThis.fetch = realFetch;
    }
};

const analyze = async (documentId: string, storagePath: string, readable: string[]) => {
    const source = await scorePdfSource(documentId, storagePath, async (path) => readable.includes(path));
    if (!source) {
        return { status: 400, source };
    }
    const response = await handlePush(userClient, {
        userId: teacher,
        documentId,
        storagePath,
        pageCount: 2,
        pdfSource: source,
    });
    return { status: response.status, source };
};

Deno.test('an ordinary score is queued by the edge and accepted by the worker', async () => {
    const { result, workerAccepted } = await withWorker(() => analyze(original, `${original}/original.pdf`, []));
    assertEquals(result, { status: 202, source: 'own' });
    assertEquals(workerAccepted, [true]);
});

Deno.test("a backfilled original on its assigned score's PDF is queued and accepted by the worker", async () => {
    const { result, workerAccepted } = await withWorker(() => analyze(original, legacyPdf, [legacyPdf]));
    assertEquals(result, { status: 202, source: 'read-through-copy' });
    assertEquals(workerAccepted, [true]);
});

Deno.test('a PDF the caller cannot read through a copy is refused by the edge and the worker', async () => {
    const { result, workerAccepted } = await withWorker(() => analyze(original, legacyPdf, []));
    assertEquals(result, { status: 400, source: null });
    assertEquals(workerAccepted, []);

    const forced = await withWorker(() =>
        handlePush(userClient, {
            userId: teacher,
            documentId: original,
            storagePath: legacyPdf,
            pageCount: 2,
            pdfSource: 'own',
        }),
    );
    assertEquals(forced.result.status, 502);
    assertEquals(forced.workerAccepted, [false]);
});
