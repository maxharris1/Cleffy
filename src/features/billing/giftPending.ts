const PENDING_GIFT_KEY = 'cleffy:gift-pending';
const PENDING_GIFT_TTL_MS = 30 * 60_000;

/** Carries an invite through /login or Google. Kept out of the URL query so servers and Referer never see it. */
export const rememberPendingGift = (token: string): void => {
    try {
        sessionStorage.setItem(PENDING_GIFT_KEY, JSON.stringify({ token, savedAt: Date.now() }));
    } catch {
        // Storage blocked.
    }
};

export const clearPendingGift = (): void => {
    try {
        sessionStorage.removeItem(PENDING_GIFT_KEY);
    } catch {
        // Storage blocked.
    }
};

export const pendingGiftToken = (): string | null => {
    let raw: string | null;
    try {
        raw = sessionStorage.getItem(PENDING_GIFT_KEY);
    } catch {
        return null;
    }
    if (raw === null) {
        return null;
    }
    let record: unknown = null;
    try {
        record = JSON.parse(raw);
    } catch {
        // Malformed; dropped below.
    }
    if (
        typeof record === 'object' &&
        record !== null &&
        'token' in record &&
        'savedAt' in record &&
        typeof record.token === 'string' &&
        record.token !== '' &&
        typeof record.savedAt === 'number' &&
        Date.now() - record.savedAt <= PENDING_GIFT_TTL_MS
    ) {
        return record.token;
    }
    clearPendingGift();
    return null;
};
