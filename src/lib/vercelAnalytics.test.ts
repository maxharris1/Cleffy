import { describe, expect, it } from 'vitest';

import { redactPageView } from '@/lib/vercelAnalytics';

const view = (url: string) => redactPageView({ type: 'pageview', url });

describe('redactPageView', () => {
    it('drops share-link visits, matched as the router matches them', () => {
        expect(view('https://cleffy.app/join/abc')).toBeNull();
        expect(view('https://cleffy.app/Join/abc')).toBeNull();
        expect(view('https://cleffy.app/join/abc/')).toBeNull();
        expect(view('https://cleffy.app/s#t=secret')).toBeNull();
        expect(view('https://cleffy.app/s/?x=1')).toBeNull();
        expect(view('https://cleffy.app/S')).toBeNull();
    });

    it('reports the route pattern, never the record id in the path', () => {
        expect(view('https://cleffy.app/students/0b6f6a0e-1b1c-4b8e-9f39-0e8c2f7b1a11')).toEqual({
            type: 'pageview',
            url: 'https://cleffy.app/students/:studentId',
        });
        expect(view('https://cleffy.app/doc/0b6f6a0e-1b1c-4b8e-9f39-0e8c2f7b1a11?page=2')).toEqual({
            type: 'pageview',
            url: 'https://cleffy.app/doc/:documentId',
        });
    });

    it('strips the query string and hash from other pages', () => {
        expect(view('https://cleffy.app/library?code=123#access_token=y')).toEqual({
            type: 'pageview',
            url: 'https://cleffy.app/library',
        });
    });

    it('drops paths no route declares', () => {
        expect(view('https://cleffy.app/reset/some-secret')).toBeNull();
        expect(view('https://cleffy.app/students/abc/extra')).toBeNull();
    });
});
