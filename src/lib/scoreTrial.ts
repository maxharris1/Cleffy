/** Opt in for one page load on remote dev. SPA navigation retains that arm.
 * Export only milestone names and relative times. No identifiers or URLs. */
const arms = ['control', 'transfer', 'raster', 'join', 'library', 'bytes', 'page', 'remote', 'cover', 'draft'] as const;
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

// A bounded, dev-only working set shared by the control and both reuse
// experiments. This models competition for spare cache space, not an OS
// pressure signal. Never try to exhaust the user's device or other tabs.
const MiB = 1024 * 1024;
export const trialWorkingSet = (arm: typeof scoreTrial, search: string) => {
    if (arm !== 'control' && arm !== 'bytes' && arm !== 'page') return;
    const values = new URLSearchParams(search).getAll('scoreMemory');
    if (values.length !== 1 || (values[0] !== 'pressure' && values[0] !== 'exhausted')) return;
    try {
        const occupied = new Uint8Array(16 * MiB);
        occupied.fill(0x5a);
        const budget = values[0] === 'pressure' ? 24 * MiB : 16 * MiB;
        trialTiming('memory-' + values[0]);
        return (bytes: number) => occupied.byteLength + bytes <= budget;
    } catch {
        trialTiming('memory-unavailable');
        return () => false;
    }
};
const fits = scoreTrial && trialWorkingSet(scoreTrial, window.location.search);
export const trialCacheFits = (bytes: number) => {
    if (!fits || fits(bytes)) return true;
    trialTiming('memory-skip');
    return false;
};
