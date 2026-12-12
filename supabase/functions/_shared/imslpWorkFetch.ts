import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { imagefromIndexUrl, isPdfFileTitle, stripFilePrefix } from './imslp.ts';
import {
    fileMetaFor,
    parseAllFileCredits,
    parseImslpFileBlocks,
    type ImslpFileCredits,
    type ImslpFileMeta,
} from './imslpFileBlocks.ts';
import { classifyLicense, isDownloadable, type FileLicense, type ImslpLicenseClass } from './imslpLicense.ts';
import type { CachedWorkEdition } from './imslpWorkCache.ts';
import { resolveLicenses, type LicenseSpan } from './imslpWorkLicenses.ts';
import { fetchWorkPageOrImages, wikitextFromMwPage } from './imslpWorkPage.ts';
import type { RequestTiming } from './serverTiming.ts';

export interface Edition extends ImslpFileMeta {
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

export type WorkSpan = 'rl' | 'work_cache' | 'mw_page' | 'mw_imageinfo' | LicenseSpan;

export type WorkTiming = Pick<RequestTiming<WorkSpan>, 'time'>;

export const NOOP_WORK_TIMING: WorkTiming = {
    time: <T>(_name: WorkSpan, fn: () => Promise<T>): Promise<T> => fn(),
};

export const buildLicenseFields =
    (licenses: Map<string, FileLicense>, licenseSource: string) =>
    (filename: string): Pick<Edition, 'license' | 'licenseLabel' | 'restriction' | 'downloadable' | 'licenseCheck'> => {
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

export interface LiveWorkFetchDeps {
    admin: SupabaseClient | null;
    mwFetch: (params: Record<string, string>) => Promise<unknown>;
    fetchWorkPageHtml: (workTitle: string) => Promise<string | null>;
    timing?: WorkTiming;
    onPdfTitles?: (count: number) => void;
    onImageinfoBatch?: (count: number) => void;
}

export type LiveWorkFetchResult =
    | { found: false; requests: number }
    | {
          found: true;
          canonicalTitle: string;
          cachedEditions: CachedWorkEdition[];
          allCredits: Record<string, ImslpFileCredits>;
          editions: Edition[];
          licenseSource: 'cache' | 'live' | 'unavailable';
          licenseCacheWriteOk: boolean;
          requests: number;
      };

/**
 * Fetch a work page's PDF editions, wikitext file metadata/credits, imageinfo
 * sizes, and per-file license clearances from IMSLP (with parallel imageinfo
 * batches + license resolution). Shared by `imslp-work` (live cache-miss path)
 * and `imslp-sync` (popular-works cache pre-warmer).
 */
export const fetchLiveWorkEditions = async (deps: LiveWorkFetchDeps, title: string): Promise<LiveWorkFetchResult> => {
    const timing = deps.timing ?? NOOP_WORK_TIMING;
    const imagesData = (await timing.time('mw_page', () => fetchWorkPageOrImages(title, deps.mwFetch))) as {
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
        return { found: false, requests: 1 };
    }

    const pdfTitles = (page.images ?? [])
        .map((img) => img.title)
        .filter(isPdfFileTitle)
        .map(stripFilePrefix);
    deps.onPdfTitles?.(pdfTitles.length);

    const wikitext = wikitextFromMwPage(page);
    const fileMeta = parseImslpFileBlocks(wikitext);
    const allCredits = parseAllFileCredits(wikitext);
    const metaFields = (filename: string): ImslpFileMeta => fileMetaFor(fileMeta, filename);
    const canonicalTitle = page.title ?? title;

    // Run license resolution and every 40-file imageinfo batch in parallel.
    const licensePromise = resolveLicenses(
        { admin: deps.admin, fetchWorkPageHtml: deps.fetchWorkPageHtml, timing },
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
            deps.onImageinfoBatch?.(++imageinfoBatches);
            return timing.time('mw_imageinfo', () =>
                deps.mwFetch({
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

    const { licenses, source: licenseSource, cacheWriteOk: licenseCacheWriteOk } = await licensePromise;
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

    const editions: Edition[] = cachedEditions.map((item) => ({
        ...item,
        openUrl: imagefromIndexUrl(item.filename),
        ...licenseFields(item.filename),
    }));

    const requests = 1 + batches.length + (licenseSource === 'live' || licenseSource === 'unavailable' ? 1 : 0);

    return {
        found: true,
        canonicalTitle,
        cachedEditions,
        allCredits,
        editions,
        licenseSource,
        licenseCacheWriteOk,
        requests,
    };
};
