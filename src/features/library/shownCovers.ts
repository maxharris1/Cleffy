/** Covers this page has already shown: coming back (or reloading) is not an arrival (CoverImage). */
const STORAGE_KEY = 'cleffy:shown-covers';
const MAX_STORED = 200;
const shown = new Set<string>();
let hydrated = false;

const hydrate = (): void => {
    if (hydrated) {
        return;
    }
    hydrated = true;
    try {
        const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY);
        if (!raw) {
            return;
        }
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            for (const entry of parsed) {
                if (typeof entry === 'string') {
                    shown.add(entry);
                }
            }
        }
    } catch {
        // Private mode or storage unavailable.
    }
};

export const wasCoverShown = (key: string): boolean => {
    hydrate();
    return shown.has(key);
};

export const noteCoverShown = (key: string): void => {
    hydrate();
    if (shown.has(key)) {
        return;
    }
    shown.add(key);
    try {
        const list = [...shown].slice(-MAX_STORED);
        globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
        // Best-effort.
    }
};

/** For tests: forget which covers this page has shown. */
export const resetShownCoversForTests = (): void => {
    shown.clear();
    hydrated = false;
    try {
        globalThis.sessionStorage?.removeItem(STORAGE_KEY);
    } catch {
        // Best-effort.
    }
};
