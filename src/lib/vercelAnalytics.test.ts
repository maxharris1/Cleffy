import { describe, expect, it } from 'vitest';

import { redactPageView } from '@/lib/vercelAnalytics';

const view = (url: string) => redactPageView({ type: 'pageview', url });

describe('redactPageView', () => {
    it('drops share-link visits', () => {
        expect(view('https://cleffy.app/join/abc')).toBeNull();
        expect(view('https://cleffy.app/s#t=secret')).toBeNull();
        expect(view('https://cleffy.app/s/?x=1')).toBeNull();
    });

    it('strips the query string and hash from other pages', () => {
        expect(view('https://cleffy.app/library?code=123#access_token=y')).toEqual({
            type: 'pageview',
            url: 'https://cleffy.app/library',
        });
    });
});
