import { describe, expect, it } from 'vitest';
import { selectScoreTrial } from './scoreTrial';

describe('a single opt-in dev experiment per page load', () => {
    it.each(['control', 'transfer', 'raster', 'join', 'library', 'bytes', 'page'])(
        'recognizes %s only on dev',
        (arm) => {
            const query = '?scoreTrial=' + arm;
            expect(selectScoreTrial('https://dev.cleffy.io', query)).toBe(arm);
            for (const origin of [
                'https://www.cleffy.io',
                'https://cleffy.io',
                'https://dev.cleffy.io.other',
                'http://dev.cleffy.io',
            ]) {
                expect(selectScoreTrial(origin, query)).toBeUndefined();
            }
        },
    );
    it.each(['', '?scoreTrial=other', '?scoreTrial=library&scoreTrial=join'])('leaves %s unchanged', (search) => {
        expect(selectScoreTrial('https://dev.cleffy.io', search)).toBeUndefined();
    });
});
