import { WORK_ALIASES, type PopularWork } from '../../../supabase/functions/_shared/popularWorks';
import {
    aliasTitlesForQuery,
    extractPeriod,
    labelTitlesForQuery,
    tokenizeQuery,
} from '../../../supabase/functions/_shared/search';
import type { ImslpSearchHit } from './imslpApi';
import { displayWorkTitle } from './imslpDisplay';

const tokensByWork = new WeakMap<PopularWork, string[]>();
const workTokens = (work: PopularWork) => {
    const cached = tokensByWork.get(work);
    if (cached) return cached;
    const tokens = tokenizeQuery(work.label + ' ' + work.title + ' ' + work.composer);
    tokensByWork.set(work, tokens);
    return tokens;
};

export type DisplayHit = Pick<ImslpSearchHit, 'title' | 'composer' | 'snippet'>;

/**
 * The Popular shelf is already on the device. Give it a head start while the
 * full search runs. These are real, openable titles, never a source of edition
 * or license data. Respect the same chip selections as the shelf.
 */
export const instantMatches = (query: string, works: PopularWork[]): DisplayHit[] => {
    if (query.length < 3 || query.length > 120 || !works.length) return [];
    const { eraIds, rest } = extractPeriod(query);
    const tokens = tokenizeQuery(rest);
    if (!tokens.length || eraIds.length) return [];
    const exact = new Set(labelTitlesForQuery(query, works));
    const aliases = new Set(aliasTitlesForQuery(query, WORK_ALIASES));
    const hits = new Map<string, number>();
    for (const work of works) {
        const words = workTokens(work);
        const matches = tokens.every((token) => words.some((word) => word.startsWith(token)));
        const priority = exact.has(work.title) ? 3 : aliases.has(work.title) ? 2 : matches ? 1 : 0;
        if (priority) hits.set(work.title, priority);
    }
    return [...hits]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([title]) => ({
            title,
            composer: displayWorkTitle(title).composer,
            snippet: '',
        }));
};
