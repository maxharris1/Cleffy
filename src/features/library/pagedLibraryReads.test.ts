import { expect, it } from 'vitest';

import { listFavoriteDocumentIds } from '@/features/library/documentsService';
import { listDocumentTagMap, listLibraryTags } from '@/features/library/tagsService';
import { serveRows } from '@/features/student/pagedStudentReads.fixture';

const numbered = (prefix: string, n: number) => `${prefix}-${String(n).padStart(4, '0')}`;

it('lists all 1500 tags once, A–Z by name', async () => {
    const tags = Array.from({ length: 1500 }, (_, n) => ({
        id: numbered('tag', 1499 - n),
        user_id: 'teacher',
        name: numbered('Name', n),
        created_at: '2026-01-01T00:00:00Z',
    }));
    serveRows({ library_tags: [...tags].reverse() });

    expect(await listLibraryTags()).toEqual(tags);
});

it('maps every tag of every document in the order it was added, across a page boundary', async () => {
    const tagIds = ['tag-b', 'tag-c', 'tag-a'];
    const documentIds = Array.from({ length: 500 }, (_, n) => numbered('doc', n));
    const rows = tagIds.flatMap((tag_id, n) =>
        documentIds.map((document_id) => ({
            id: `${document_id}/${tag_id}`,
            document_id,
            tag_id,
            created_at: `2026-01-0${n + 1}T00:00:00Z`,
        })),
    );
    serveRows({ document_tags: rows.reverse() });

    expect(await listDocumentTagMap()).toEqual(new Map(documentIds.map((id) => [id, tagIds])));
});

it('lists all 1500 favorites', async () => {
    const documentIds = Array.from({ length: 1500 }, (_, n) => numbered('doc', n));
    serveRows({ document_favorites: documentIds.map((document_id) => ({ id: document_id, document_id })) });

    expect(await listFavoriteDocumentIds()).toEqual(new Set(documentIds));
});
