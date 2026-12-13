import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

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
        expect(digest).toBe('58978987bf4f546ba7f4ffc122fa9d52dd5fe43954c52f740628d7bdb57ef922');
    });
});
