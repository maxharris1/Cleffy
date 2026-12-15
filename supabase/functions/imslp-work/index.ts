import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { WORK_NOT_FOUND_COPY } from '../_shared/scoreSearchCopy.ts';
import {
    checkRateLimit,
    clientKey,
    fetchWorkPageHtml,
    imagefromIndexUrl,
    mwFetch,
    parseComposerFromTitle,
    serviceClient,
    workPageUrl,
} from '../_shared/imslp.ts';
import {
    purgeExpiredWorkEditionsCache,
    readWorkEditionsCache,
    writeWorkEditionsCache,
} from '../_shared/imslpWorkCache.ts';
import { buildLicenseFields, fetchLiveWorkEditions, type Edition, type WorkSpan } from '../_shared/imslpWorkFetch.ts';
import { resolveLicenses } from '../_shared/imslpWorkLicenses.ts';
import { CONTROL_BODY_MAX_BYTES, isJsonObject, PAYLOAD_TOO_LARGE, readCappedJson } from '../_shared/readCappedJson.ts';
import { withServerTiming } from '../_shared/serverTiming.ts';

const CACHE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastCacheSweepAt = 0;

const scheduleBackground = (promise: Promise<unknown>): void => {
    const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
    if (runtime?.waitUntil) {
        runtime.waitUntil(promise);
    } else {
        void promise.catch(() => undefined);
    }
};

const maybeScheduleCacheSweep = (admin: ReturnType<typeof serviceClient>): void => {
    if (!admin) {
        return;
    }
    const now = Date.now();
    if (now - lastCacheSweepAt < CACHE_SWEEP_INTERVAL_MS) {
        return;
    }
    lastCacheSweepAt = now;
    scheduleBackground(purgeExpiredWorkEditionsCache(admin, now));
};

Deno.serve(
    withServerTiming<WorkSpan>('imslp-work', async (req, timing, fields) => {
        fields.licenseSource = null;
        fields.imageinfoBatches = 0;
        fields.pdfTitles = 0;
        fields.workCacheHit = null;
        if (req.method === 'OPTIONS') {
            return optionsResponse();
        }
        if (req.method !== 'POST') {
            return jsonResponse({ error: 'Method not allowed' }, 405);
        }

        const read = await readCappedJson(req, CONTROL_BODY_MAX_BYTES);
        if (!read.ok) {
            const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
            if (!rate.ok) {
                return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
            }
            return read.status === 413
                ? jsonResponse(PAYLOAD_TOO_LARGE, 413)
                : jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
        if (!isJsonObject(read.value)) {
            const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
            if (!rate.ok) {
                return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
            }
            return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
        const body = read.value as { title?: string; cacheOnly?: boolean };

        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const cacheOnly = body.cacheOnly === true;
        if (!title) {
            const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
            if (!rate.ok) {
                return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
            }
            return jsonResponse({ error: 'title is required' }, 400);
        }

        try {
            const admin = serviceClient();
            maybeScheduleCacheSweep(admin);
            const cachedWork = admin
                ? await timing.time('work_cache', () => readWorkEditionsCache(admin, title))
                : null;
            fields.workCacheHit = cachedWork !== null;

            if (cachedWork) {
                const pdfTitles = cachedWork.editions.map((e) => e.filename);
                fields.pdfTitles = pdfTitles.length;
                // Check license cache first so full warm hits (editions + licenses)
                // never burn live rate-limit quota or call IMSLP.
                const cachedLic = await resolveLicenses(
                    { admin, fetchWorkPageHtml, timing },
                    cachedWork.canonicalTitle,
                    pdfTitles,
                    { cacheOnly: true },
                );
                let licenses = cachedLic.licenses;
                let licenseSource = cachedLic.source;

                if (licenseSource !== 'cache') {
                    if (cacheOnly) {
                        fields.licenseSource = licenseSource;
                        return jsonResponse({ cached: false });
                    }
                    // Stale/missing license rows require a live IMSLP parse: gate behind RL first.
                    const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
                    if (!rate.ok) {
                        return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
                    }
                    const liveLic = await resolveLicenses(
                        { admin, fetchWorkPageHtml, timing },
                        cachedWork.canonicalTitle,
                        pdfTitles,
                    );
                    licenses = liveLic.licenses;
                    licenseSource = liveLic.source;
                }

                fields.licenseSource = licenseSource;
                const licenseFields = buildLicenseFields(licenses, licenseSource);
                const editions: Edition[] = cachedWork.editions.map((item) => ({
                    ...item,
                    openUrl: imagefromIndexUrl(item.filename),
                    ...licenseFields(item.filename),
                }));
                return jsonResponse({
                    title: cachedWork.canonicalTitle,
                    composer: parseComposerFromTitle(cachedWork.canonicalTitle),
                    imslpUrl: workPageUrl(cachedWork.canonicalTitle),
                    editions,
                });
            }

            if (cacheOnly) {
                return jsonResponse({ cached: false });
            }

            // Rate-limit live IMSLP cache misses (full warm cache hits above do not burn quota).
            const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
            if (!rate.ok) {
                return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
            }

            const fetched = await fetchLiveWorkEditions(
                {
                    admin,
                    mwFetch,
                    fetchWorkPageHtml,
                    timing,
                    onPdfTitles: (count) => {
                        fields.pdfTitles = count;
                    },
                    onImageinfoBatch: (count) => {
                        fields.imageinfoBatches = count;
                    },
                },
                title,
            );
            if (!fetched.found) {
                return jsonResponse({ error: WORK_NOT_FOUND_COPY }, 404);
            }

            fields.licenseSource = fetched.licenseSource;

            if (admin && fetched.cachedEditions.length > 0) {
                scheduleBackground(
                    writeWorkEditionsCache(
                        admin,
                        title,
                        fetched.canonicalTitle,
                        fetched.cachedEditions,
                        fetched.allCredits,
                    ),
                );
            }

            return jsonResponse({
                title: fetched.canonicalTitle,
                composer: parseComposerFromTitle(fetched.canonicalTitle),
                imslpUrl: workPageUrl(fetched.canonicalTitle),
                editions: fetched.editions,
            });
        } catch (err) {
            return jsonResponse({ error: err instanceof Error ? err.message : 'Could not load the source page' }, 502);
        }
    }),
);
