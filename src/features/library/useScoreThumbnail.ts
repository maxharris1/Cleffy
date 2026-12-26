import { useEffect, useState, type RefObject } from 'react';

import {
    getThumbnail,
    getMemoryThumbnailBlob,
    getMemoryThumbnailUrl,
    readyCoverUrl,
} from '@/features/library/thumbnailService';

/** How far outside the viewport a card may be and still count as "coming up". */
const NEAR_VIEWPORT_MARGIN = '200px';

/**
 * One observer for every card on the shelf. A library of six hundred scores
 * used to create six hundred IntersectionObservers, and the browser checks
 * each one separately on every scrolled frame; one observer watching six
 * hundred targets is a single pass.
 */
let sharedObserver: IntersectionObserver | null = null;
const nearCallbacks = new Map<Element, () => void>();

const observeNear = (el: Element, onNear: () => void): (() => void) => {
    sharedObserver ??= new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) {
                    continue;
                }
                const callback = nearCallbacks.get(entry.target);
                if (callback) {
                    nearCallbacks.delete(entry.target);
                    sharedObserver?.unobserve(entry.target);
                    callback();
                }
            }
        },
        { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    nearCallbacks.set(el, onNear);
    sharedObserver.observe(el);
    return () => {
        if (nearCallbacks.delete(el)) {
            sharedObserver?.unobserve(el);
        }
    };
};

/**
 * Object URL for a score's rendered first page, or null while there is nothing
 * to show.
 *
 * Shared by the list row's thumbnail and the shelf card's cover so both go
 * through the same single-flight service. Nothing is asked for until the card
 * is near the viewport: a library of a hundred scores must not start a
 * hundred renders or downloads for cards nobody has scrolled to. The service
 * owns the last 32 URLs. A hit needs no observer, Dexie read or new decode.
 * A URL outside that cache belongs to this effect and dies with it.
 */
export const useScoreThumbnail = (
    docId: string,
    contentRev: number,
    thumbRev: number | null,
    ref: RefObject<Element | null>,
): string | null | undefined => {
    const key = `${docId}:${contentRev}:${thumbRev ?? ''}`;
    // undefined leaves just the paper while the first local read runs.
    // null asks the shelf for a typeset placeholder on a miss or slow read.
    const [initial] = useState(() => ({ key, url: readyCoverUrl(docId, contentRev, thumbRev) }));
    const ready = initial.key === key ? initial.url : undefined;
    const [image, setImage] = useState<{ key: string; url: string | null } | null>(null);

    useEffect(() => {
        const el = ref.current;
        if (!el || ready) return;
        let cancelled = false;
        let objectUrl: string | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const placeholder = () => {
            if (!cancelled) setImage({ key, url: null });
        };
        // Run the read directly from the intersection callback. A local
        // hit needs only one render and never constructs an engraved plate.
        const load = () => {
            timer = setTimeout(placeholder, 48);
            getThumbnail(docId, contentRev, thumbRev)
                .then((blob) => {
                    if (cancelled) return;
                    clearTimeout(timer);
                    if (!blob) return placeholder();
                    const shared = getMemoryThumbnailBlob(docId) === blob ? getMemoryThumbnailUrl(docId) : undefined;
                    if (shared) {
                        setImage({ key, url: shared });
                    } else {
                        objectUrl = URL.createObjectURL(blob);
                        setImage({ key, url: objectUrl });
                    }
                })
                .catch(() => {
                    clearTimeout(timer);
                    placeholder();
                });
        };
        const stop = typeof IntersectionObserver === 'undefined' ? load() : observeNear(el, load);
        return () => {
            cancelled = true;
            stop?.();
            clearTimeout(timer);
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [docId, contentRev, thumbRev, key, ref, ready]);

    return ready ?? (image?.key === key ? image.url : undefined);
};
