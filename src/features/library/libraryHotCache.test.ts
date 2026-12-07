// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';

import {
    clearHotCaches,
    readHotEntitlements,
    readHotLibraryList,
    writeHotEntitlements,
    writeHotLibraryList,
} from '@/features/library/libraryHotCache';
import type { DocumentRow, Entitlements } from '@/types/database';

const makeDoc = (i: number): DocumentRow => ({
    id: `doc-${i}`,
    owner_id: 'user-a',
    title: `Piece ${i}`,
    storage_path: `user-a/doc-${i}.pdf`,
    page_count: 4,
    content_rev: 0,
    thumb_rev: null,
    archived_at: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
});

const ENTITLEMENTS = {
    user_id: 'user-a',
    tier: 'teacher',
    limits: {
        cloud_scores: 500,
        smart_imports_per_month: 100,
        students: 30,
        storage_bytes: 5_000_000_000,
    },
} as unknown as Entitlements;

describe('libraryHotCache', () => {
    afterEach(() => {
        clearHotCaches('user-a');
        window.localStorage.clear();
    });

    it('hydrates top 24 rows for the same user and rejects other users', () => {
        const docs = Array.from({ length: 30 }, (_, i) => makeDoc(i));
        writeHotLibraryList('user-a', {
            documents: docs,
            hasMore: true,
            tags: [],
            documentTags: new Map([['doc-0', ['tag-1']]]),
            favoriteIds: new Set(['doc-0']),
        });

        const hit = readHotLibraryList('user-a');
        expect(hit).not.toBeNull();
        expect(hit?.documents).toHaveLength(24);
        expect(hit?.hasMore).toBe(true);
        expect([...(hit?.favoriteIds ?? [])]).toEqual(['doc-0']);
        expect(hit?.documentTags.get('doc-0')).toEqual(['tag-1']);

        // Never leaks across accounts on a shared device.
        expect(readHotLibraryList('user-b')).toBeNull();
    });

    it('stores and clears hot entitlements per user', () => {
        writeHotEntitlements('user-a', ENTITLEMENTS);
        expect(readHotEntitlements('user-a')?.tier).toBe('teacher');
        expect(readHotEntitlements('user-b')).toBeNull();

        clearHotCaches('user-a');
        expect(readHotEntitlements('user-a')).toBeNull();
    });

    it('returns null gracefully on corrupted localStorage payloads', () => {
        window.localStorage.setItem('cleffy:hot-lib:user-a', '{not valid json');
        window.localStorage.setItem('cleffy:hot-ent:user-a', 'null');
        expect(readHotLibraryList('user-a')).toBeNull();
        expect(readHotEntitlements('user-a')).toBeNull();
    });
});
