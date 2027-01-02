import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { WORK_NOT_FOUND_COPY } from '../_shared/scoreSearchCopy.ts';
import {
    checkRateLimit,
    clientKey,
    fetchWorkPageHtml,
    imagefromIndexUrl,
    isPdfFileTitle,
    mwFetch,
    parseComposerFromTitle,
    serviceClient,
    stripFilePrefix,
    workPageUrl,
} from '../_shared/imslp.ts';
import {
    fileMetaFor,
    parseAllFileCredits,
    parseImslpFileBlocks,
    type ImslpFileMeta,
} from '../_shared/imslpFileBlocks.ts';
import {
    purgeExpiredWorkEditionsCache,
    readWorkEditionsCache,
    writeWorkEditionsCache,
    type CachedWorkEdition,
} from '../_shared/imslpWorkCache.ts';
import { fetchWorkPageOrImages, wikitextFromMwPage } from '../_shared/imslpWorkPage.ts';
import { CONTROL_BODY_MAX_BYTES, isJsonObject, PAYLOAD_TOO_LARGE, readCappedJson } from '../_shared/readCappedJson.ts';
import { classifyLicense, isDownloadable, type ImslpLicenseClass } from '../_shared/imslpLicense.ts';
import { resolveLicenses, type LicenseSpan } from '../_shared/imslpWorkLicenses.ts';
import { withServerTiming } from '../_shared/serverTiming.ts';

interface Edition extends ImslpFileMeta {
    filename: string;
    size: number | null;
    mime: string | null;
    openUrl: string;
    license: ImslpLicenseClass;
    licenseLabel: string | null;
    restriction: string | null;
    downloadable: boolean;
    /** Present when the license lookup itself failed (IMSLP unreachable), not when IMSLP withheld clearance. */
    licenseCheck?: 'unavailable';
}

type WorkSpan = 'rl' | 'work_cache' | 'mw_page' | 'mw_imageinfo' | LicenseSpan;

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
            return optionsResponse(600);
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
                ? await timing.time('work_cache', () => readWorkEditionsCache(admin, title, Date.now(), true))
                : null;
            fields.workCacheHit = cachedWork !== null;

            const buildLicenseFields =
                (
                    licenses: Map<
                        string,
                        { licenseLabel: string | null; restriction: string | null; euHosted: boolean }
                    >,
                    licenseSource: string,
                ) =>
                (
                    filename: string,
                ): Pick<Edition, 'license' | 'licenseLabel' | 'restriction' | 'downloadable' | 'licenseCheck'> => {
                    const license = licenses.get(filename);
                    if (license) {
                        return {
                            license: classifyLicense(license.licenseLabel),
                            licenseLabel: license.licenseLabel,
                            restriction: license.restriction,
                            downloadable: isDownloadable(license),
                        };
                    }
                    // Not cleared either way. A parsed page without this file means
                    // IMSLP's own listing didn't clear it; a failed lookup means nobody
                    // checked. imslp-download refuses both (license_unknown), so the
                    // picker must not offer a one-tap import it would then refuse —
                    // `licenseCheck` lets it say "check on IMSLP" for the transient case.
                    return {
                        license: 'unknown',
                        licenseLabel: null,
                        restriction: null,
                        downloadable: false,
                        ...(licenseSource === 'unavailable' ? { licenseCheck: 'unavailable' as const } : {}),
                    };
                };

            if (cachedWork) {
                const pdfTitles = cachedWork.editions.map((e) => e.filename);
                fields.pdfTitles = pdfTitles.length;
                const { licenses, source: licenseSource } = await resolveLicenses(
                    { admin: serviceClient(), fetchWorkPageHtml, timing, background: scheduleBackground },
                    cachedWork.canonicalTitle,
                    pdfTitles,
                    { cacheOnly },
                    cachedWork.licenses,
                );
                fields.licenseSource = licenseSource;
                if (cacheOnly && licenseSource !== 'cache') {
                    return jsonResponse({ cached: false });
                }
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

            // Rate-limit live IMSLP cache misses (warm cache hits above do not burn quota).
            const rate = await timing.time('rl', () => checkRateLimit(`work:${clientKey(req)}`, 20, 60_000));
            if (!rate.ok) {
                return jsonResponse({ error: 'Too many requests', retryAfterSec: rate.retryAfterSec }, 429);
            }

            // The wikitext rides along with the image list: its #fte:imslpfile
            // blocks are the only place IMSLP states each PDF's publisher and
            // {{Urtext}} tag.
            const imagesData = (await timing.time('mw_page', () => fetchWorkPageOrImages(title, mwFetch))) as {
                query?: {
                    pages?: Record<
                        string,
                        {
                            missing?: boolean;
                            title?: string;
                            images?: Array<{ title: string }>;
                            revisions?: Array<{ '*'?: string }>;
                        }
                    >;
                };
            };

            const page = Object.values(imagesData.query?.pages ?? {})[0];
            if (!page || page.missing) {
                return jsonResponse({ error: WORK_NOT_FOUND_COPY }, 404);
            }

            const pdfTitles = (page.images ?? [])
                .map((img) => img.title)
                .filter(isPdfFileTitle)
                .map(stripFilePrefix);
            fields.pdfTitles = pdfTitles.length;

            const wikitext = wikitextFromMwPage(page);
            const fileMeta = parseImslpFileBlocks(wikitext);
            const allCredits = parseAllFileCredits(wikitext);
            const metaFields = (filename: string): ImslpFileMeta => fileMetaFor(fileMeta, filename);
            const canonicalTitle = page.title ?? title;

            // Run license resolution and every 40-file imageinfo batch in parallel.
            const licensePromise = resolveLicenses(
                { admin: serviceClient(), fetchWorkPageHtml, timing, background: scheduleBackground },
                canonicalTitle,
                pdfTitles,
            );

            const batches: string[][] = [];
            for (let i = 0; i < pdfTitles.length; i += 40) {
                const batch = pdfTitles.slice(i, i + 40);
                if (batch.length > 0) {
                    batches.push(batch);
                }
            }

            let imageinfoBatches = 0;
            const infoResults = await Promise.all(
                batches.map((batch) => {
                    fields.imageinfoBatches = ++imageinfoBatches;
                    return timing.time('mw_imageinfo', () =>
                        mwFetch({
                            action: 'query',
                            titles: batch.map((f) => `File:${f}`).join('|'),
                            prop: 'imageinfo',
                            iiprop: 'size|mime',
                        }),
                    ) as Promise<{
                        query?: {
                            pages?: Record<
                                string,
                                {
                                    title?: string;
                                    missing?: boolean;
                                    imageinfo?: Array<{ size?: number; mime?: string }>;
                                }
                            >;
                        };
                    }>;
                }),
            );

            const { licenses, source: licenseSource } = await licensePromise;
            fields.licenseSource = licenseSource;
            const licenseFields = buildLicenseFields(licenses, licenseSource);

            const cachedEditions: CachedWorkEdition[] = [];
            for (const infoData of infoResults) {
                for (const infoPage of Object.values(infoData.query?.pages ?? {})) {
                    if (infoPage.missing) {
                        continue;
                    }
                    const filename = stripFilePrefix(infoPage.title ?? '');
                    if (!filename.toLowerCase().endsWith('.pdf')) {
                        continue;
                    }
                    const info = infoPage.imageinfo?.[0];
                    cachedEditions.push({
                        filename,
                        size: info?.size ?? null,
                        mime: info?.mime ?? null,
                        ...metaFields(filename),
                    });
                }
            }

            // Preserve IMSLP listing order when possible.
            const order = new Map(pdfTitles.map((f, idx) => [f, idx]));
            cachedEditions.sort((a, b) => (order.get(a.filename) ?? 0) - (order.get(b.filename) ?? 0));

            if (admin && cachedEditions.length > 0) {
                scheduleBackground(writeWorkEditionsCache(admin, title, canonicalTitle, cachedEditions, allCredits));
            }

            const editions: Edition[] = cachedEditions.map((item) => ({
                ...item,
                openUrl: imagefromIndexUrl(item.filename),
                ...licenseFields(item.filename),
            }));

            return jsonResponse({
                title: canonicalTitle,
                composer: parseComposerFromTitle(canonicalTitle),
                imslpUrl: workPageUrl(canonicalTitle),
                editions,
            });
        } catch (err) {
            return jsonResponse({ error: err instanceof Error ? err.message : 'Could not load the source page' }, 502);
        }
    }),
);
