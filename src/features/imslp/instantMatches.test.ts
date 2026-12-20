import { describe, expect, it } from 'vitest';
import { instantMatches } from './instantMatches';
import { POPULAR_WORKS } from './popularWorks';

describe('instant Popular matches', () => {
    it('opens the canonical work for accents, aliases and multi-word prefixes', () => {
        expect(instantMatches('fur elise', POPULAR_WORKS)[0]?.title).toContain('Für Elise');
        const moonlight = 'Piano Sonata No.14, Op.27 No.2 (Beethoven, Ludwig van)';
        for (const query of ['moonlite', 'moonlight sonata', 'beeth moon']) {
            expect(instantMatches(query, POPULAR_WORKS)[0]?.title).toBe(moonlight);
        }
    });

    it('never invents a result outside the current shelf or guesses a period', () => {
        const otherWorks = POPULAR_WORKS.filter((work) => !work.title.includes('Beethoven'));
        expect(instantMatches('moonlight', otherWorks)).toEqual([]);
        expect(instantMatches('baroque bach', POPULAR_WORKS)).toEqual([]);
        expect(instantMatches('ch', POPULAR_WORKS)).toEqual([]);
        expect(instantMatches('chopin', POPULAR_WORKS).length).toBeLessThanOrEqual(6);
    });
});
