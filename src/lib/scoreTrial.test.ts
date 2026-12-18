import { describe, expect, it } from 'vitest';
import { selectScoreTrial, trialWorkingSet } from './scoreTrial';

describe('a single opt-in dev experiment per page load', () => {
    it.each(['control', 'transfer', 'raster', 'join', 'library', 'bytes', 'page', 'remote', 'cover', 'draft'])(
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
it('limits competition to explicit dev controls and reuse arms', () => {
    expect(trialWorkingSet(undefined, '?scoreMemory=pressure')).toBeUndefined();
    expect(trialWorkingSet('join', '?scoreMemory=pressure')).toBeUndefined();
    expect(trialWorkingSet('page', '?scoreMemory=pressure&scoreMemory=pressure')).toBeUndefined();
    expect(trialWorkingSet('control', '?scoreMemory=other')).toBeUndefined();
    const fits = trialWorkingSet('bytes', '?scoreMemory=pressure')!;
    expect(fits(8 * 1024 * 1024)).toBe(true);
    expect(fits(8 * 1024 * 1024 + 1)).toBe(false);
    expect(trialWorkingSet('page', '?scoreMemory=exhausted')!(1)).toBe(false);
});
