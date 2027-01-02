/**
 * Lazy features register once at module load. Clear their in-memory entries
 * synchronously on an identity change, including sign-out in a different tab,
 * without importing those features into the login bundle.
 */
const resets = new Set<() => void>();

export const onAccountChange = (clear: () => void): void => {
    resets.add(clear);
};

export const clearAccountMemory = (): void => {
    for (const clear of resets) clear();
};
