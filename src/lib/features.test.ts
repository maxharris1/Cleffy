import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CHILDREN_NOTICE } from '@/features/legal/childrenNotice';
import { TERMS_OF_SERVICE } from '@/features/legal/termsOfService';
import { features } from '@/lib/features';

describe('the Share v2 flag', () => {
    it('is off unless VITE_FEATURE_SHARE_V2 is set', () => {
        expect(features.shareV2).toBe(false);
    });

    it('leaves the published Children’s Notice and Terms exactly as on dev while off', () => {
        const digest = createHash('sha256')
            .update(JSON.stringify([CHILDREN_NOTICE, TERMS_OF_SERVICE]))
            .digest('hex');
        expect(digest).toBe('9c58f9c5eb39115ff3bda985ebdb5b1225e6475bc058f8fea17d1f0cf5773e71');
    });
});

describe('the lesson call flag', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const lessonCall = async (value?: string): Promise<boolean> => {
        if (value !== undefined) vi.stubEnv('VITE_FEATURE_LESSON_CALL', value);
        vi.resetModules();
        const { features: fresh } = await import('@/lib/features');
        return fresh.lessonCall;
    };

    it('is on when VITE_FEATURE_LESSON_CALL is 1', async () => {
        expect(await lessonCall('1')).toBe(true);
    });

    it('is off when VITE_FEATURE_LESSON_CALL is 0', async () => {
        expect(await lessonCall('0')).toBe(false);
    });

    it('is off when VITE_FEATURE_LESSON_CALL is unset', async () => {
        expect(await lessonCall()).toBe(false);
    });
});
