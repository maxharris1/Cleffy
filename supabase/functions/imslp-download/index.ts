import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { requireUser } from '../_shared/auth.ts';
import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import {
    ACCOUNT_DELETION_PENDING,
    accountDeletionPending,
    DELETION_CHECK_UNAVAILABLE,
} from '../_shared/deletionPending.ts';
import type { Entitlements } from '../_shared/entitlements.ts';
import { logError } from '../_shared/errorReporting.ts';
import {
    checkRateLimit,
    clientKey,
    fetchWorkPage,
    imagefromIndexUrl,
    mwFetch,
    serviceClient,
    tryDownloadPdf,
} from '../_shared/imslp.ts';
import {
    IMSLP_GLOBAL_DOWNLOAD_KEY,
    downloadQueued,
    gateGlobalImslpDownload,
    imslpBackoffSec,
    readGlobalDownloadGateConfig,
} from '../_shared/imslpDownloadGate.ts';
import { fileCreditsFor, type ImslpFileCredits } from '../_shared/imslpFileBlocks.ts';
import { runImslpImport, type FlowResponse, type LiveLicense } from '../_shared/imslpImportFlow.ts';
import {
    canonicalImslpFilename,
    classifyLicense,
    isDownloadable,
    parseWorkPageLicenses,
} from '../_shared/imslpLicense.ts';
import {
    imslpFileId,
    type SharedPdfEntry,
    withImslpPdfCache,
    validateSharedPdf,
    SharedPdfBlockedError,
    SharedPdfValidationError,
} from '../_shared/imslpPdfCache.ts';
import { imslpCachedClearance } from '../_shared/imslpCachedClearance.ts';
import { imslpPdfCacheStore } from '../_shared/imslpPdfCacheStore.ts';
import { buildImslpProvenance } from '../_shared/imslpProvenance.ts';
import { readCachedFileCredits } from '../_shared/imslpWorkCache.ts';
import { wikitextFromMwPage } from '../_shared/imslpWorkPage.ts';
import { enforce, refund } from '../_shared/quota.ts';
import { CONTROL_BODY_MAX_BYTES, isJsonObject, PAYLOAD_TOO_LARGE, readCappedJson } from '../_shared/readCappedJson.ts';
import { withServerTiming, type TelemetryFields } from '../_shared/serverTiming.ts';
import { canBatchAdmission, importPreflight } from './preflight.ts';
import { downloadFields, timedCacheDeps, timedImportDeps, type ImslpDownloadTiming } from './timing.ts';

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Per-address guard, ahead of authentication. Generous on purpose: a school or
 * conservatoire puts every teacher behind one NAT address, and their queued
 * retries all land here. The real per-caller limit is per user, below.
 */
const PER_ADDRESS_LIMIT = 60;
/**
 * Per signed-in user. A queued import retries at most about eight times a
 * minute (imslpApi.ts backs off 1, 2, 4, 8, 15 s…), so one import stays inside
 * this; a caller who still hits it is told to wait (`caller_rate_limited` with
 * retryAfterSec), which current clients wait out like the pacing queue.
 */
const PER_USER_LIMIT = 10;

/**
 * One try for the license parse on a cache miss: a retry inside the same
 * invocation would be a second request to an API that may be throttling us,
 * and a 429 has to reach the flow so the deployment backs off.
 */
const LICENSE_PARSE_OPTIONS = { attempts: 1, timeoutMs: 15_000 };

/** Longest stored score title (the browser derives it from the IMSLP work title). */
const MAX_TITLE_LENGTH = 300;

/** TTL for the streaming signed URL handed straight to the viewer after import (10 minutes). */
const IMPORT_SIGNED_URL_TTL_S = 10 * 60;

/**
 * Who IMSLP credits for this file, read from the server-side work editions cache
 * first (populated by imslp-work) and falling back to one MediaWiki call when
 * uncached. Best-effort and single-try: a slow API must not hold up (or fail)
 * an import whose license is already verified.
 */
const fetchFileCredits = async (
    admin: SupabaseClient,
    workTitle: string,
    filename: string,
): Promise<ImslpFileCredits | null> => {
    const cached = await readCachedFileCredits(admin, workTitle, filename);
    if (cached) {
        return cached;
    }
    try {
        const data = (await mwFetch(
            { action: 'query', titles: workTitle, prop: 'revisions', rvprop: 'content', redirects: '1' },
            { attempts: 1, timeoutMs: 8_000 },
        )) as { query?: { pages?: Record<string, { revisions?: Array<{ '*'?: string }> }> } };
        const page = Object.values(data.query?.pages ?? {})[0];
        return page ? fileCreditsFor(wikitextFromMwPage(page), filename) : null;
    } catch {
        return null;
    }
};

/** The score-cap trigger's refusal (P0001 'limit_reached', payload in DETAIL) as the 402 clients already read. */
const scoreCapRefusal = (details: string | null | undefined): FlowResponse => {
    let payload: unknown;
    try {
        payload = details ? JSON.parse(details) : null;
    } catch {
        payload = null;
    }
    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    return {
        status: 402,
        body: {
            code: 'limit_reached',
            metric: 'cloud_scores',
            limit: typeof record['limit'] === 'number' ? record['limit'] : 0,
            tier: typeof record['tier'] === 'string' ? record['tier'] : 'free',
        },
    };
};

const respond = (flow: FlowResponse): Response => jsonResponse(flow.body, flow.status);

/**
 * A 5xx is a failure on our side (Storage, the provenance write, an exception
 * the flow caught after undoing its work and refunding the credit): reported
 * as structured JSON (and to Sentry when configured). 4xx answers — license
 * refusals, queueing, the open-on-IMSLP fallbacks, quota — are the product
 * working and are not errors.
 */
const reportFailure = (flow: FlowResponse, context: Record<string, unknown>): void => {
    if (flow.status < 500) {
        return;
    }
    const body = flow.body as { error?: unknown } | null;
    const message = typeof body?.error === 'string' ? body.error : `imslp-download answered ${flow.status}`;
    logError('imslp-download', new Error(message), { code: 'download_failed', status: flow.status, ...context });
};

interface ImportSnapshot {
    entry: SharedPdfEntry;
    available: boolean;
    license: Parameters<typeof imslpCachedClearance>[0];
    taken: boolean;
    entitlements: Entitlements;
}

// Undefined means the RPC is unavailable (e.g. an older database). Fall back
// to independent reads in that case, never mistake an error for a cache miss.
const readImportSnapshot = async (
    admin: SupabaseClient,
    fileId: string,
    userId: string,
    documentId: string,
): Promise<ImportSnapshot | null | undefined> => {
    const { data, error } = await admin.rpc('imslp_import_snapshot', {
        p_file_id: fileId,
        p_user: userId,
        p_document: documentId,
    });
    if (error) return undefined;
    return parseImportSnapshot(data, fileId);
};

const parseImportSnapshot = (value: unknown, fileId: string): ImportSnapshot | null | undefined => {
    const data = value as ImportSnapshot | null | undefined;
    if (data === null) return null;
    if (data?.entry?.imslp_file_id !== fileId || typeof data.taken !== 'boolean' || !data.entitlements?.limits)
        return undefined;
    if (data.available !== true) throw new SharedPdfBlockedError('This edition is unavailable for import');
    return data as ImportSnapshot;
};

const readImportRequest = async (req: Request) => {
    const read = await readCappedJson(req, CONTROL_BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413
            ? jsonResponse(PAYLOAD_TOO_LARGE, 413)
            : jsonResponse({ error: 'Invalid JSON body' }, 400);
    }
    if (!isJsonObject(read.value)) {
        return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }
    const body = read.value as {
        filename?: string;
        acceptedDisclaimer?: boolean;
        documentId?: string;
        workTitle?: string;
        create?: boolean;
        title?: string;
    };

    const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
    if (!filename || filename.length > 512 || !filename.toLowerCase().endsWith('.pdf')) {
        return jsonResponse({ error: 'filename must be a .pdf' }, 400);
    }
    if (!body.acceptedDisclaimer) {
        return jsonResponse(
            {
                error: 'Copyright disclaimer must be accepted before download',
                code: 'disclaimer_required',
            },
            400,
        );
    }

    // Reject path traversal / unexpected characters in filenames.
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
        return jsonResponse({ error: 'Invalid filename' }, 400);
    }

    const canonicalFilename = canonicalImslpFilename(filename);
    const workTitle = typeof body.workTitle === 'string' ? body.workTitle.trim() : '';

    const documentId = typeof body.documentId === 'string' ? body.documentId.trim() : '';
    if (!documentId || !uuidRe.test(documentId)) {
        return jsonResponse({ error: 'documentId must be a UUID' }, 400);
    }
    const storagePath = `${documentId}/original.pdf`;

    // Current clients ask the function to create the score (`create: true`)
    // once the PDF is in hand, so nothing sits in the library while an import
    // is queued. Clients from before the pacing queue created the row first;
    // that path is kept, owner-checked, until they have all updated.
    const creating = body.create === true;
    const createTitle = creating
        ? (typeof body.title === 'string' ? body.title : '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH) ||
          canonicalFilename.replace(/\.pdf$/i, '')
        : null;

    return { creating, canonicalFilename, workTitle, documentId, storagePath, createTitle };
};

const handle = async (req: Request, timing: ImslpDownloadTiming, telemetry: TelemetryFields): Promise<Response> => {
    const fields = downloadFields(telemetry);
    if (req.method === 'OPTIONS') {
        return optionsResponse(600);
    }
    if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    const addressRate = await timing.time('rl_ip', () =>
        checkRateLimit(`download:${clientKey(req)}`, PER_ADDRESS_LIMIT, 60_000),
    );
    if (!addressRate.ok) {
        return jsonResponse({ error: 'Too many requests', retryAfterSec: addressRate.retryAfterSec }, 429);
    }

    // The caller's id is established with the Auth server (requireUser): a
    // new score is created as this user, and the per-caller limit keys on it.
    const auth = await timing.time('auth', () => requireUser(req));
    if (!auth.ok) {
        return auth.response;
    }
    const { userClient, userId, isAnonymous, userType } = auth.caller;
    // Auth-server metadata, before any cache claim or upstream request.
    if (isAnonymous || userType === 'student') {
        return jsonResponse({ error: 'This account cannot add scores' }, 403);
    }
    const admin = serviceClient();
    if (!admin) {
        return jsonResponse({ error: 'Server misconfigured' }, 500);
    }

    const input = await readImportRequest(req);
    const create = !(input instanceof Response) && input.creating ? input : null;
    const reserve = (batch: boolean) =>
        create
            ? timing.time('import_preflight', () =>
                  importPreflight(
                      admin,
                      userId,
                      PER_USER_LIMIT,
                      imslpFileId(create.canonicalFilename),
                      create.documentId,
                      batch,
                  ),
              )
            : undefined;
    // One attempt. Only a missing routine (PGRST202) permits the old
    // sequence after a batched dispatch. Never retry an ambiguous write.
    let preflight =
        create && canBatchAdmission(req, userId, Deno.env.get('SUPABASE_URL')) ? await reserve(true) : undefined;
    if (!preflight) {
        const { data: canImport, error: eligibilityError } = await timing.time('elig_rl_del', () =>
            userClient.rpc('can_import_imslp'),
        );
        if (eligibilityError) {
            return jsonResponse({ error: 'Could not check import permissions' }, 503);
        }
        if (canImport !== true) {
            return jsonResponse({ error: 'This account cannot add scores' }, 403);
        }
        preflight = await reserve(false);
    }
    if (preflight?.kind === 'denied') {
        return jsonResponse({ error: 'This account cannot add scores' }, 403);
    }
    if (preflight?.kind === 'unavailable') {
        logError('imslp-download', new Error('Import preflight unavailable'), { code: 'preflight_failed' });
        return jsonResponse(DELETION_CHECK_UNAVAILABLE, 503);
    }
    const userRate = preflight
        ? preflight.kind === 'limited'
            ? { ok: false, retryAfterSec: preflight.retryAfterSec }
            : { ok: true }
        : await timing.time('elig_rl_del', () => checkRateLimit(`download:user:${userId}`, PER_USER_LIMIT, 60_000));
    if (!userRate.ok) {
        return jsonResponse(
            {
                ok: false,
                code: 'caller_rate_limited',
                error: 'Too many score imports at once — waiting a moment before trying again',
                retryAfterSec: userRate.retryAfterSec,
            },
            429,
        );
    }

    if (input instanceof Response) return input;
    const { creating, canonicalFilename, workTitle, documentId, storagePath, createTitle } = input;
    if (!creating) {
        const { data: role, error: roleError } = await userClient.rpc('document_role', { doc: documentId });
        if (roleError || role !== 'owner') {
            return jsonResponse({ error: 'Only the document owner can import a score PDF' }, 403);
        }
        const { data: doc, error: docError } = await userClient
            .from('documents')
            .select('id, storage_path, owner_id')
            .eq('id', documentId)
            .maybeSingle();
        if (docError || !doc || doc.owner_id !== userId) {
            return jsonResponse({ error: 'Document not found or not accessible' }, 403);
        }
        if (doc.storage_path !== storagePath) {
            return jsonResponse({ error: 'Unexpected storage path' }, 400);
        }
    }

    // A score imported into an account being deleted would outlive the sweep
    // (../_shared/deletionPending.ts). Asked before any quota, pacing slot or
    // write; the documents trigger stays the backstop.
    const pending = preflight
        ? { ok: true as const, pending: preflight.kind === 'pending' }
        : await timing.time('elig_rl_del', async () => await accountDeletionPending(admin, userId));
    if (!pending.ok) {
        logError('imslp-download', new Error(pending.message), { code: 'deletion_check_failed' });
        return jsonResponse(DELETION_CHECK_UNAVAILABLE, 503);
    }
    if (pending.pending) {
        return jsonResponse(ACCOUNT_DELETION_PENDING, 409);
    }

    let flow: FlowResponse;
    let createdDoc: Record<string, unknown> | null = null;
    try {
        const snapshot =
            preflight?.kind === 'ready'
                ? parseImportSnapshot(preflight.snapshot, imslpFileId(canonicalFilename))
                : creating
                  ? await timing.time('cache_read_claim', () =>
                        readImportSnapshot(admin, imslpFileId(canonicalFilename), userId, documentId),
                    )
                  : undefined;
        flow = await withImslpPdfCache(
            canonicalFilename,
            timedCacheDeps(timing, imslpPdfCacheStore(admin)),
            async (cache) => {
                fields.cacheHit = cache.entry !== null;
                const licenseFilename = cache.entry?.filename ?? canonicalFilename;
                let verifiedWork = cache.entry?.work_title ?? workTitle;
                let verifiedLicense = cache.entry?.license_label ?? null;
                let freshClearance = false;
                let cachedEntitlements: Entitlements | null = null;
                return await runImslpImport(
                    {
                        filename: canonicalFilename,
                        workTitle: cache.entry?.work_title ?? workTitle,
                        documentId,
                        storagePath,
                        openUrl: imagefromIndexUrl(canonicalFilename),
                        createTitle,
                    },
                    timedImportDeps(timing, fields, {
                        // License backstop, read BEFORE any pacing slot or quota is spent.
                        // What it verified (the work page the file is listed on, IMSLP's
                        // license tag) is also what the document's provenance records.
                        cachedClearance: async () => {
                            const { data: row } = snapshot
                                ? { data: snapshot.license }
                                : await admin
                                      .from('imslp_file_licenses')
                                      .select('restriction, downloadable, fetched_at, license_label, work_title')
                                      .eq('filename', licenseFilename)
                                      .maybeSingle();
                            const clearance = imslpCachedClearance(row);
                            freshClearance = clearance !== null;
                            if (clearance) {
                                verifiedWork = clearance.workTitle ?? verifiedWork;
                                verifiedLicense = clearance.licenseLabel;
                            }
                            return clearance;
                        },

                        precheckCreate: async () => {
                            const [{ data: existing, error: existingError }, { data: ent }] = snapshot
                                ? ([{ data: snapshot.taken, error: null }, { data: snapshot.entitlements }] as const)
                                : await Promise.all([
                                      admin.from('documents').select('id').eq('id', documentId).maybeSingle(),
                                      admin.rpc('get_entitlements', { p_user: userId }),
                                  ]);
                            if (existingError) {
                                return { status: 502, body: { error: 'Could not check the library' } };
                            }
                            if (existing) {
                                return { status: 409, body: { error: 'That score id is already in use' } };
                            }
                            // UX pre-check of the cloud-score cap so a full library costs no
                            // IMSLP request; the documents_enforce_score_cap trigger on the
                            // insert below remains the enforcement.
                            const entitlements = ent as Entitlements | null;
                            cachedEntitlements = entitlements;
                            fields.tier = typeof entitlements?.tier === 'string' ? entitlements.tier : null;
                            const limit = entitlements?.limits?.cloud_scores;
                            if (typeof limit === 'number' && limit >= 0) {
                                const { count, error: countError } = await admin
                                    .from('documents')
                                    .select('id', { count: 'exact', head: true })
                                    .eq('owner_id', userId)
                                    .is('archived_at', null);
                                if (!countError && count !== null && count >= limit) {
                                    return {
                                        status: 402,
                                        body: {
                                            code: 'limit_reached',
                                            metric: 'cloud_scores',
                                            limit,
                                            tier: typeof entitlements?.tier === 'string' ? entitlements.tier : 'free',
                                        },
                                    };
                                }
                            }
                            return null;
                        },

                        // Deployment-wide pacing of live IMSLP requests (imslpDownloadGate.ts).
                        pace: () =>
                            cache.entry && freshClearance
                                ? Promise.resolve({ ok: true })
                                : gateGlobalImslpDownload(checkRateLimit, readGlobalDownloadGateConfig(Deno.env.get)),

                        liveLicense: async (title): Promise<LiveLicense> => {
                            const page = await fetchWorkPage(title, LICENSE_PARSE_OPTIONS);
                            if (!page.ok) {
                                return page.reason === 'rate_limited'
                                    ? { kind: 'rate_limited', retryAfterSec: page.retryAfterSec }
                                    : { kind: 'unavailable' };
                            }
                            const license = parseWorkPageLicenses(page.html).get(licenseFilename);
                            if (!license) {
                                // Absence on this page is an import-only refusal, not
                                // evidence that the file's license has changed. The
                                // caller may have supplied an unrelated work title.
                                return { kind: 'not_listed' };
                            }
                            try {
                                const { error } = await admin.from('imslp_file_licenses').upsert({
                                    filename: licenseFilename,
                                    work_title: title,
                                    license: classifyLicense(license.licenseLabel),
                                    license_label: license.licenseLabel,
                                    restriction: license.restriction,
                                    eu_hosted: license.euHosted,
                                    downloadable: isDownloadable(license),
                                    fetched_at: new Date().toISOString(),
                                });
                                if (error) {
                                    return { kind: 'unavailable' };
                                }
                            } catch {
                                return { kind: 'unavailable' };
                            }
                            verifiedWork = title;
                            verifiedLicense = license.licenseLabel;
                            return {
                                kind: 'found',
                                downloadable: isDownloadable(license),
                                restriction: license.restriction,
                                licenseLabel: license.licenseLabel,
                            };
                        },

                        // IMSLP is throttling our egress IP. Close the shared pacing key for
                        // as long as it asked, so no other import tries meanwhile, and queue
                        // this caller behind it like any paced request.
                        backOff: async (retryAfterSec) => {
                            const backoff = imslpBackoffSec(retryAfterSec);
                            const { error: blockError } = await admin.rpc('edge_rate_block', {
                                p_key: IMSLP_GLOBAL_DOWNLOAD_KEY,
                                p_seconds: backoff,
                            });
                            if (blockError) {
                                console.error(`imslp-download: could not record IMSLP back-off: ${blockError.message}`);
                            }
                            return downloadQueued(backoff);
                        },

                        // Metered as smart_imports, gated before the IMSLP fetch it pays for.
                        // Reuses entitlements already fetched during precheckCreate to avoid a second RPC.
                        enforceQuota: async () => {
                            const gate = await enforce(admin, userId, 'smart_imports', cachedEntitlements);
                            if (gate.ok) {
                                fields.tier = gate.entitlements.tier;
                            } else if ('tier' in gate.body) {
                                fields.tier = gate.body.tier;
                            }
                            return gate.ok
                                ? { ok: true, consumed: gate.consumed }
                                : { ok: false, status: gate.status, body: gate.body };
                        },
                        refundQuota: () => refund(admin, userId, 'smart_imports'),

                        downloadPdf: async () => {
                            let entry = cache.entry;
                            if (!entry) {
                                // Both reads are now authorized and paced. Overlap the
                                // best-effort credit lookup with the download, but never
                                // publish a file until the credits have resolved.
                                const creditsPromise = timing
                                    .time('imslp_credits', () =>
                                        fetchFileCredits(admin, verifiedWork, canonicalFilename),
                                    )
                                    .catch(() => null);
                                const result = await tryDownloadPdf(canonicalFilename, (phase, run) =>
                                    timing.time(phase, run),
                                );
                                if (!result.ok) {
                                    return result;
                                }
                                try {
                                    validateSharedPdf(result.bytes);
                                } catch (error) {
                                    if (!(error instanceof SharedPdfValidationError)) {
                                        throw error;
                                    }
                                    return {
                                        ok: false,
                                        code: 'incomplete',
                                        message: error.message,
                                        openUrl: imagefromIndexUrl(canonicalFilename),
                                        filename: canonicalFilename,
                                    };
                                }
                                const credits = await creditsPromise;
                                entry = await timing.time('hash_upload_pub', () =>
                                    cache.store(result.bytes, {
                                        work_title: verifiedWork,
                                        license_label: verifiedLicense,
                                        provenance: buildImslpProvenance({
                                            workTitle: verifiedWork,
                                            filename: canonicalFilename,
                                            licenseLabel: verifiedLicense,
                                            credits,
                                        }),
                                    }),
                                );
                            }
                            return {
                                ok: true,
                                filename: entry.filename,
                                shared: { storagePath: entry.storage_path, byteLength: entry.size },
                            };
                        },

                        // As the caller, so the documents_insert policy and the score-cap
                        // trigger judge it exactly as they judge an upload.
                        createDocument: async (title) => {
                            const { error } = await userClient
                                .from('documents')
                                .insert({ id: documentId, owner_id: userId, title, storage_path: storagePath });
                            if (!error) {
                                return null;
                            }
                            if (error.message === 'limit_reached') {
                                return scoreCapRefusal(error.details);
                            }
                            if (error.code === '23505') {
                                return { status: 409, body: { error: 'That score id is already in use' } };
                            }
                            if (error.code === '42501') {
                                return { status: 403, body: { error: 'This account cannot add scores' } };
                            }
                            return { status: 502, body: { error: `Could not create the score: ${error.message}` } };
                        },
                        // Cleanup of a row and file this invocation created. Service role
                        // so a cleanup is never refused, scoped to that exact row and path.
                        deleteDocument: async () => {
                            const { error } = await admin
                                .from('documents')
                                .delete()
                                .eq('id', documentId)
                                .eq('owner_id', userId);
                            if (error) {
                                console.error(
                                    `imslp-download: could not remove a failed import's score: ${error.message}`,
                                );
                            }
                        },

                        // Shared originals are uploaded once by cache.store, never per user.
                        uploadPdf: async () => {
                            throw new Error('IMSLP imports must reference a shared original');
                        },
                        removePdf: async () => {
                            const { error } = await admin.storage.from('scores').remove([storagePath]);
                            if (error) {
                                console.error(
                                    `imslp-download: could not remove a failed import's PDF: ${error.message}`,
                                );
                            }
                        },

                        // Provenance: where the score came from, its license and who IMSLP
                        // credits. Written with the service role (clients cannot set or
                        // change these columns — documents_guard_provenance).
                        recordProvenance: async () => {
                            const entry = cache.entry;
                            if (!entry) {
                                return 'Shared original is missing';
                            }
                            const { data, error } = await admin
                                .from('documents')
                                .update({ ...entry.provenance, storage_path: entry.storage_path })
                                .eq('id', documentId)
                                .eq('owner_id', userId)
                                .select('*')
                                .single();
                            if (!error && data && typeof data === 'object') {
                                createdDoc = data as Record<string, unknown>;
                            }
                            return error ? error.message : null;
                        },
                    }),
                );
            },
            // Another import owns this edition. Follow the existing client
            // backoff (1, 2, 4, 8, 15s) instead of sleeping 30s unconditionally.
            () => downloadQueued(1),
            snapshot === null ? null : snapshot?.entry,
        );
    } catch (err) {
        flow =
            err instanceof SharedPdfBlockedError
                ? {
                      status: 409,
                      body: {
                          ok: false,
                          code: 'non_pd',
                          message: err.message,
                          openUrl: imagefromIndexUrl(canonicalFilename),
                          filename: canonicalFilename,
                      },
                  }
                : { status: 502, body: { error: err instanceof Error ? err.message : 'Shared IMSLP cache failed' } };
    }
    if (flow.status === 200 && creating && flow.body && typeof flow.body === 'object') {
        const bodyObj = flow.body as Record<string, unknown>;
        const path = typeof bodyObj['storagePath'] === 'string' ? bodyObj['storagePath'] : null;
        let signedUrl: string | null = null;
        if (path) {
            try {
                // Mint through userClient so Storage RLS (including imslp_private.can_read_pdf)
                // authorizes the caller's read of the shared original.
                const { data: signed } = await timing.time('url_sign', () =>
                    userClient.storage.from('scores').createSignedUrl(path, IMPORT_SIGNED_URL_TTL_S),
                );
                if (signed?.signedUrl) {
                    signedUrl = signed.signedUrl;
                }
            } catch {
                // Best-effort: the viewer can still sign the URL itself.
            }
        }
        flow = {
            status: 200,
            body: {
                ...bodyObj,
                ...(createdDoc ? { document: createdDoc } : {}),
                ...(signedUrl ? { signedUrl } : {}),
            },
        };
    }
    reportFailure(flow, { documentId, creating });
    return respond(flow);
};

Deno.serve(withServerTiming('imslp-download', handle));
