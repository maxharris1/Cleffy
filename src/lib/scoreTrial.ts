/** Opt in for one page load on remote dev. SPA navigation retains that arm.
 * Export only milestone names and relative times. No identifiers or URLs. */
const arms = ['control', 'transfer', 'raster', 'join', 'library', 'bytes', 'page'] as const;
export const selectScoreTrial = (origin: string, search: string) => {
    if (origin !== 'https://dev.cleffy.io') return undefined;
    const values = new URLSearchParams(search).getAll('scoreTrial');
    return values.length === 1 ? arms.find((arm) => arm === values[0]) : undefined;
};

export const scoreTrial =
    typeof window === 'undefined' ? undefined : selectScoreTrial(window.location.origin, window.location.search);

export const trialTiming = (phase: string): void => {
    if (scoreTrial) {
        // eslint-disable-next-line no-console -- local diagnostic output for explicitly opted-in dev runs
        console.info(`score-trial ${scoreTrial} ${phase} ${Math.round(performance.now())}`);
    }
};
