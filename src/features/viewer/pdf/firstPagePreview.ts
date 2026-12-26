import { useEffect, useState } from 'react';
import { fetchPublishedThumbnail } from '@/features/library/thumbnailRemote';
import { originalPath } from '@/lib/sharedOriginalPath';
import { trialTiming } from '@/lib/scoreTrial';
import type { DocumentRow, MemberRole } from '@/types/database';

type PageIdentity = Pick<DocumentRow, 'id' | 'owner_id' | 'storage_path' | 'content_rev' | 'archived_at'>;

/** Only a signed online stream for the exact confirmed, immutable original.
 * The thumbnail still requires its own caller-authorized Storage read. */
export const previewAllowed = (
    account: string | undefined,
    role: MemberRole | null,
    confirmed: boolean,
    row: PageIdentity,
    stream: PageIdentity | undefined,
) =>
    Boolean(
        confirmed &&
        account &&
        role === 'owner' &&
        row.owner_id === account &&
        !row.archived_at &&
        originalPath.test(row.storage_path) &&
        stream &&
        !stream.archived_at &&
        stream.owner_id === account &&
        stream.id === row.id &&
        stream.storage_path === row.storage_path &&
        stream.content_rev === row.content_rev,
    );

export const usePublishedPreview = (row: DocumentRow | null) => {
    const [value, setValue] = useState<{ key: string; url: string } | null>(null);
    const id = row?.id;
    const rev = row?.thumb_rev;
    const key =
        row && rev != null && rev === row.content_rev
            ? JSON.stringify([row.owner_id, id, row.storage_path, rev])
            : null;
    useEffect(() => {
        if (!id || !key || rev == null) return;
        let active = true;
        let url: string | undefined;
        trialTiming('cover-start');
        void fetchPublishedThumbnail(id, rev)
            .then((result) => {
                if (!active) return;
                if (
                    result.status !== 'found' ||
                    result.blob.type !== 'image/jpeg' ||
                    !result.blob.size ||
                    result.blob.size > 512 * 1024
                ) {
                    trialTiming('cover-miss');
                    return;
                }
                url = URL.createObjectURL(result.blob);
                setValue({ key, url });
                trialTiming('cover-ready');
            })
            .catch(() => {
                if (active) trialTiming('cover-miss');
            });
        return () => {
            active = false;
            if (url) URL.revokeObjectURL(url);
        };
    }, [id, rev, key]);
    return value && value.key === key ? value.url : undefined;
};

// Count a preview only when it survives a frame. A decode promise or a
// queued React update alone is not evidence that the page could be seen.
export const observePreview = (element: HTMLElement) => {
    const present = () =>
        element.isConnected &&
        element.getBoundingClientRect().bottom > 0 &&
        element.getBoundingClientRect().top < window.innerHeight &&
        element.getBoundingClientRect().left < window.innerWidth &&
        element.getBoundingClientRect().right > 0 &&
        getComputedStyle(element).visibility === 'visible' &&
        element.clientWidth > 0 &&
        element.clientHeight > 0 &&
        document.visibilityState === 'visible';
    requestAnimationFrame(() => {
        if (!present()) return;
        requestAnimationFrame(() => {
            if (present()) trialTiming('preview-frame');
        });
    });
};
