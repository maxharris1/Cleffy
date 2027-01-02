// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearPendingGift, pendingGiftToken, rememberPendingGift } from '@/features/billing/giftPending';

const KEY = 'cleffy:gift-pending';

afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
});

describe('pending gift token', () => {
    it('remembers a token in session storage and reads it back', () => {
        rememberPendingGift('invite-1');
        expect(JSON.parse(sessionStorage.getItem(KEY) ?? '')).toMatchObject({ token: 'invite-1' });
        expect(pendingGiftToken()).toBe('invite-1');
    });

    it('keeps the token for 30 minutes, then drops it', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-17T10:00:00Z'));
        rememberPendingGift('invite-1');

        vi.setSystemTime(new Date('2026-12-17T10:30:00Z'));
        expect(pendingGiftToken()).toBe('invite-1');

        vi.setSystemTime(new Date('2026-12-17T10:30:01Z'));
        expect(pendingGiftToken()).toBeNull();
        expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('drops malformed or wrongly shaped records', () => {
        for (const raw of ['not json', '{"token":5,"savedAt":1}', '{"token":"x"}', '{"token":"","savedAt":0}']) {
            vi.useFakeTimers();
            vi.setSystemTime(0);
            sessionStorage.setItem(KEY, raw);
            expect(pendingGiftToken()).toBeNull();
            expect(sessionStorage.getItem(KEY)).toBeNull();
        }
    });

    it('clears the token', () => {
        rememberPendingGift('invite-1');
        clearPendingGift();
        expect(pendingGiftToken()).toBeNull();
    });

    it('treats blocked storage as nothing pending', () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError');
        });
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError');
        });
        expect(() => rememberPendingGift('invite-1')).not.toThrow();
        expect(pendingGiftToken()).toBeNull();
        vi.restoreAllMocks();
    });
});
