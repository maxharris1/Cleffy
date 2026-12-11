import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import {
    applyPageResult,
    categoriesToSync,
    pickNextCategory,
    planTick,
    toBuildingRow,
    walkCategoryBatch,
    type CategorySyncRow,
} from '../_shared/categorySync.ts';
import { fetchWorkPageHtml, mwFetch, serviceClient } from '../_shared/imslp.ts';
import { DEFAULT_WARM_LIMIT, warmPopularWorks } from '../_shared/imslpPopularWarm.ts';
import { CONTROL_BODY_MAX_BYTES, isJsonObject, PAYLOAD_TOO_LARGE, readCappedText } from '../_shared/readCappedJson.ts';
import { secretsEqual } from '../_shared/secretCompare.ts';
import {
    ALL_TAXONOMY_CATEGORIES,
    COMPOSER_FACETS,
    ERA_FACETS,
    FORM_FACETS,
    INSTRUMENT_BY_ID,
    INSTRUMENT_FACETS,
    KEY_FACETS,
} from '../_shared/searchFacetData.ts';

/**
 * Hosted refresh of the IMSLP works mirror and popular-works edition cache.
 * Deployed with verify_jwt = false (see supabase/config.toml) because pg_cron /
 * pg_net have no Supabase JWT — the request is authenticated by
 * x-imslp-sync-secret or a service-role bearer.
 *
 * Each tick walks one category for up to REQUESTS_PER_TICK MediaWiki calls:
 * generator batches of 500 pages (about four requests each — the taxonomy is
 * asked for in two clcategories chunks of 50), each page tagged with every
 * taxonomy category it belongs to, upserted into imslp_works_building. The
 * live imslp_works snapshot is unchanged until the walk completes, then
 * imslp_promote_anchor unions the generation and prunes the walked anchor
 * from pages this generation did not see. npm run imslp:seed loads the
 * committed catalog; npm run imslp:export-catalog is the IMSLP walk that
 * regenerates that file.
 *
 * When every taxonomy category is fresh (or when called explicitly with
 * `{ mode: "warm-popular" }`), a tick pre-warms stale/missing curated
 * POPULAR_WORKS entries into imslp_work_editions_cache + imslp_file_licenses
 * so first-time opens hit the warm ~60 ms cache path.
 */

// ~60 requests at ~0.5s each plus the delay stays well under the edge wall clock.
const REQUESTS_PER_TICK = 60;
const REQUEST_DELAY_MS = 700;

/**
 * Minimum age before an already-`ok` category snapshot is re-walked. While
 * every category is fresher than this window, cron ticks spend their slot
 * pre-warming stale/missing popular works instead of re-walking fresh categories.
 */
const CATEGORY_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

const isCategoryFresh = (
    row: CategorySyncRow | undefined,
    nowMs = Date.now(),
    refreshIntervalMs = CATEGORY_REFRESH_INTERVAL_MS,
): boolean => {
    if (!row || row.state !== 'ok' || !row.completed_at) {
        return false;
    }
    const completedAt = Date.parse(row.completed_at);
    return Number.isFinite(completedAt) && nowMs - completedAt < refreshIntervalMs;
};

interface SyncRequestBody {
    mode?: string;
    limit?: number;
    titles?: unknown;
    excludeTitles?: unknown;
    force?: boolean;
    dryRun?: boolean;
    cursor?: number;
    budgetMs?: number;
}

// The search panel opens piano-scoped, so For piano is the first anchor.
const SYNC_CATEGORIES = categoriesToSync(
    COMPOSER_FACETS,
    INSTRUMENT_FACETS,
    FORM_FACETS,
    ERA_FACETS,
    KEY_FACETS,
    INSTRUMENT_BY_ID['piano']?.category,
);

/**
 * Either credential, each compared in constant time (secretCompare.ts): this
 * endpoint is open to the internet with verify_jwt off, so the comparison is
 * the whole gate, and `===` would let a caller recover the secret from timing.
 * Both are always evaluated, so which one matched is not observable either.
 */
const authorized = async (req: Request): Promise<boolean> => {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null;
    const [secretOk, serviceOk] = await Promise.all([
        secretsEqual(req.headers.get('x-imslp-sync-secret'), Deno.env.get('IMSLP_SYNC_SECRET')),
        secretsEqual(bearer, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    ]);
    return secretOk || serviceOk;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return optionsResponse();
    }
    if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }
    if (!(await authorized(req))) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const admin = serviceClient();
    if (!admin) {
        return jsonResponse({ error: 'Server misconfigured' }, 500);
    }

    let body: SyncRequestBody = {};
    const read = await readCappedText(req, CONTROL_BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413
            ? jsonResponse(PAYLOAD_TOO_LARGE, 413)
            : jsonResponse({ error: 'Invalid JSON body' }, 400);
    }
    if (read.value.trim().length > 0) {
        try {
            const parsed: unknown = JSON.parse(read.value);
            if (!isJsonObject(parsed)) {
                return jsonResponse({ error: 'Invalid JSON body' }, 400);
            }
            body = parsed as SyncRequestBody;
        } catch {
            return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
    }

    if (body.mode === 'warm-popular') {
        const titles = Array.isArray(body.titles)
            ? body.titles.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : undefined;
        const excludeTitles = Array.isArray(body.excludeTitles)
            ? body.excludeTitles.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : undefined;
        const limit =
            typeof body.limit === 'number' && Number.isFinite(body.limit) ? Math.floor(body.limit) : undefined;
        const cursor =
            typeof body.cursor === 'number' && Number.isFinite(body.cursor) ? Math.floor(body.cursor) : undefined;
        const budgetMs =
            typeof body.budgetMs === 'number' && Number.isFinite(body.budgetMs) && body.budgetMs >= 0
                ? Math.min(Math.floor(body.budgetMs), 90_000)
                : undefined;
        try {
            const warm = await warmPopularWorks(
                { admin, mwFetch, fetchWorkPageHtml, sleep },
                {
                    titles,
                    excludeTitles,
                    limit,
                    cursor,
                    budgetMs,
                    force: body.force === true,
                    dryRun: body.dryRun === true,
                },
            );
            return jsonResponse({
                ok: true,
                mode: 'warm-popular',
                ...warm,
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Popular warm failed';
            console.error(JSON.stringify({ event: 'imslp_popular_warm_batch_error', workId: null, error: message }));
            return jsonResponse(
                {
                    ok: true,
                    mode: 'warm-popular',
                    warmed: [],
                    missing: [],
                    failed: [{ workId: '', title: '', error: message }],
                    deferred: [],
                    failedCount: 1,
                    selected: [],
                    remainingStale: 0,
                    requests: 0,
                    error: message,
                },
                200,
            );
        }
    }

    const { data: rows, error: loadError } = await admin.from('imslp_category_sync').select('*');
    if (loadError) {
        return jsonResponse({ error: loadError.message }, 500);
    }

    const existing = (rows ?? []) as CategorySyncRow[];
    const nowMs = Date.now();
    const category = pickNextCategory(SYNC_CATEGORIES, existing, nowMs);
    const pickedRow = category ? existing.find((r) => r.category === category) : undefined;
    if (!category || isCategoryFresh(pickedRow, nowMs)) {
        // Every category is either actively leased or completed within the
        // refresh interval — use this cron tick to pre-warm popular works.
        // Rotate cursor by 15-minute slot so poison entries cannot starve the
        // rest of the catalog across cold Edge isolates.
        const tickCursor = Math.floor(nowMs / (15 * 60 * 1000)) * DEFAULT_WARM_LIMIT;
        try {
            const warm = await warmPopularWorks(
                { admin, mwFetch, fetchWorkPageHtml, sleep },
                { limit: DEFAULT_WARM_LIMIT, cursor: tickCursor },
            );
            return jsonResponse({
                ok: true,
                category: null,
                mode: 'warm-popular',
                requests: warm.requests,
                failedCount: warm.failedCount,
                warm,
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Popular warm failed';
            console.error(JSON.stringify({ event: 'imslp_popular_warm_tick_error', workId: null, error: message }));
            return jsonResponse({
                ok: true,
                category: null,
                mode: 'warm-popular',
                requests: 0,
                failedCount: 1,
                warmError: message,
            });
        }
    }

    const previous = pickedRow;
    const plan = planTick(category, previous);
    const now = new Date().toISOString();
    const buildingStartedAt = plan.cmcontinue && previous?.building_started_at ? previous.building_started_at : now;

    const { error: startError } = await admin.from('imslp_category_sync').upsert({
        category,
        state: 'building',
        active_generation: previous?.active_generation ?? 0,
        building_generation: plan.generation,
        building_started_at: buildingStartedAt,
        cmcontinue: plan.cmcontinue,
        pages_done: plan.pagesDone,
        last_error: null,
        completed_at: previous?.completed_at ?? null,
        updated_at: now,
    });
    if (startError) {
        return jsonResponse({ error: startError.message }, 500);
    }

    let cursor = plan.cmcontinue;
    let requestsSpent = 0;
    let pagesDone = plan.pagesDone;
    let lastDecision = applyPageResult(plan, previous, [], cursor ?? 'pending', null);

    try {
        while (requestsSpent < REQUESTS_PER_TICK) {
            if (requestsSpent > 0) {
                await sleep(REQUEST_DELAY_MS);
            }
            const batch = await walkCategoryBatch(mwFetch, {
                category,
                clcategories: ALL_TAXONOMY_CATEGORIES,
                gcmcontinue: cursor,
                delayMs: REQUEST_DELAY_MS,
            });
            requestsSpent += batch.requests;
            if (batch.members.length > 0) {
                const seenAt = new Date().toISOString();
                const { error: writeError } = await admin.from('imslp_works_building').upsert(
                    batch.members.map((m) => toBuildingRow(category, plan.generation, m, seenAt)),
                    { onConflict: 'page_id,generation,anchor' },
                );
                if (writeError) {
                    throw new Error(writeError.message);
                }
            }
            const stepped = applyPageResult(
                { ...plan, pagesDone, cmcontinue: cursor },
                previous,
                batch.members,
                batch.gcmcontinue,
                null,
            );
            lastDecision = stepped;
            pagesDone = stepped.pagesDone;
            cursor = batch.gcmcontinue;
            if (stepped.kind !== 'continue') {
                break;
            }
            const { error: cursorError } = await admin.from('imslp_category_sync').upsert({
                category,
                state: 'building',
                active_generation: previous?.active_generation ?? 0,
                building_generation: plan.generation,
                building_started_at: buildingStartedAt,
                cmcontinue: cursor,
                pages_done: pagesDone,
                last_error: null,
                completed_at: previous?.completed_at ?? null,
                updated_at: new Date().toISOString(),
            });
            if (cursorError) {
                throw new Error(cursorError.message);
            }
        }
    } catch (err) {
        lastDecision = applyPageResult(
            { ...plan, pagesDone, cmcontinue: cursor },
            previous,
            [],
            cursor,
            err instanceof Error ? err.message : 'sync failed',
        );
    }

    let pruned: number | null = null;
    if (lastDecision.kind === 'complete') {
        const { data, error: promoteError } = await admin.rpc('imslp_promote_anchor', {
            anchor: category,
            generation: plan.generation,
        });
        if (promoteError) {
            lastDecision = applyPageResult(
                { ...plan, pagesDone, cmcontinue: cursor },
                previous,
                [],
                cursor,
                promoteError.message,
            );
        } else {
            pruned = typeof data === 'number' ? data : null;
        }
    }

    const state = lastDecision.kind === 'complete' ? 'ok' : lastDecision.kind === 'failed' ? 'failed' : 'building';
    const { error: finishError } = await admin.from('imslp_category_sync').upsert({
        category,
        state,
        active_generation: lastDecision.activeGeneration,
        building_generation: lastDecision.buildingGeneration,
        building_started_at: buildingStartedAt,
        cmcontinue: lastDecision.cmcontinue,
        pages_done: lastDecision.pagesDone,
        last_error: lastDecision.lastError,
        completed_at: lastDecision.kind === 'complete' ? new Date().toISOString() : (previous?.completed_at ?? null),
        updated_at: new Date().toISOString(),
    });
    if (finishError) {
        return jsonResponse({ error: finishError.message }, 500);
    }

    return jsonResponse({
        ok: lastDecision.kind !== 'failed',
        category,
        state,
        requests: requestsSpent,
        pagesDone: lastDecision.pagesDone,
        cmcontinue: lastDecision.cmcontinue,
        pruned,
    });
});
