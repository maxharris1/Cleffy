import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
    computeDocumentLayout,
    NO_OBSCURED,
    type DocumentLayout,
    type ObscuredEdges,
} from '@/features/viewer/geometry';
import { CanvasRegistry } from '@/features/viewer/ink/CanvasRegistry';
import { GestureController } from '@/features/viewer/ink/GestureController';
import { InkController } from '@/features/viewer/ink/InkController';
import { paperPdf } from '@/features/viewer/lessonPage/paperPdf';
import { PageView } from '@/features/viewer/pdf/PageView';
import { usePdf } from '@/features/viewer/pdf/pdfContext';
import { PdfProvider } from '@/features/viewer/pdf/PdfProvider';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import { useViewerBackend, type ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import { AnnotationStore } from '@/sync/annotationStore';
import type { LessonPageRow } from '@/types/database';
import type { ViewState } from '@/types/models';
import { SkeletonBlock } from '@/ui/Skeleton';

export interface LessonPageSurfaceProps {
    page: LessonPageRow;
    authorId: string | null;
    handle: ViewerSyncHandle | null;
}

const noop = () => undefined;

/** Pages are fixed size: the whole sheet shows, with no pan or zoom. */
const containView = (
    layout: DocumentLayout,
    width: number,
    height: number,
    obscured: ObscuredEdges,
): ViewState | null => {
    const page = layout.layouts[0];
    const top = Math.max(0, obscured.top);
    const room = height - top - Math.max(0, obscured.bottom);
    if (!page || width <= 0 || room <= 0) {
        return null;
    }
    const scale = Math.min(width / page.width, room / page.height);
    return {
        scale,
        scrollX: page.left * scale - (width - page.width * scale) / 2,
        scrollY: page.top * scale - top - (room - page.height * scale) / 2,
    };
};

const Sheet = ({ store, handle }: { store: AnnotationStore; handle: ViewerSyncHandle | null }) => {
    const { doc, pageSizes } = usePdf();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const inkRef = useRef<InkController | null>(null);
    const [registry] = useState(() => new CanvasRegistry());
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [obscured, setObscured] = useState<ObscuredEdges>(NO_OBSCURED);
    const layout = useMemo(() => computeDocumentLayout(pageSizes), [pageSizes]);
    const view = containView(layout, size.width, size.height, obscured);
    const viewRef = useRef<ViewState>({ scale: 1, scrollX: 0, scrollY: 0 });
    const layoutRef = useRef(layout);
    useLayoutEffect(() => {
        layoutRef.current = layout;
        if (view) {
            viewRef.current = view;
        }
    });

    useEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return;
        }
        const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return;
        }
        const ink = new InkController({
            store,
            registry,
            isReadOnly: () => false,
            panKeyHeld: () => false,
            getView: () => viewRef.current,
            getLayout: () => layoutRef.current,
            toLocal: (e) => {
                const rect = el.getBoundingClientRect();
                return { x: e.clientX - rect.left, y: e.clientY - rect.top };
            },
            // Typed notes on a page are a follow-up: they need PdfViewport's text commit pulled out.
            onTextIntent: noop,
            onFingeringSelect: noop,
        });
        const gestures = new GestureController(el, {
            onPan: noop,
            onZoomBy: noop,
            onWheelScroll: noop,
            onGestureEnd: noop,
        });
        gestures.setInkDelegate(ink.delegate);
        inkRef.current = ink;
        return () => {
            inkRef.current = null;
            gestures.destroy();
            ink.destroy();
        };
    }, [store, registry]);

    useEffect(() => {
        const ink = inkRef.current;
        const detach = handle && ink ? handle.attachPage(store, ink) : undefined;
        // Read the mirror only once attached: a pull before then mirrors the
        // page's rows without drawing them, and the store keeps its first read.
        store.load().catch((err: unknown) => console.warn('Could not load the marks on this page', err));
        return detach;
    }, [handle, store]);

    const pageLayout = layout.layouts[0];
    return (
        <div ref={containerRef} data-lesson-page-surface="" className="relative h-full touch-none overflow-clip">
            {doc && view && pageLayout ? (
                <div
                    className="absolute left-0 top-0"
                    style={{ transform: `translate(${-view.scrollX}px, ${-view.scrollY}px)` }}
                >
                    <PageView
                        doc={doc}
                        pageIndex={0}
                        layout={pageLayout}
                        scale={view.scale}
                        pixelRatio={Math.min(window.devicePixelRatio || 1, 3)}
                        registry={registry}
                    />
                </div>
            ) : null}
            <Toolbar store={store} onObscuredChange={setObscured} />
        </div>
    );
};

/**
 * A lesson page to write on with the score's own ink tools: its paper renders
 * through the PDF pipeline and its marks go to a store scoped to the page.
 * Key it by the page's id.
 */
export const LessonPageSurface = ({ page, authorId, handle }: LessonPageSurfaceProps) => {
    const backend = useViewerBackend();
    const [store] = useState(() => {
        const pageStore = new AnnotationStore(backend.db, page.document_id, page.id);
        pageStore.setAuthor(authorId);
        return pageStore;
    });
    const [paper, setPaper] = useState<{ kind: LessonPageRow['paper']; bytes: ArrayBuffer } | null>(null);

    useEffect(() => {
        let live = true;
        void paperPdf(page.paper).then((bytes) => {
            if (live) {
                setPaper({ kind: page.paper, bytes });
            }
        });
        return () => {
            live = false;
        };
    }, [page.paper]);

    if (paper?.kind !== page.paper) {
        return <SkeletonBlock className="mx-auto aspect-[8.5/11] h-full max-w-full rounded-none" />;
    }
    return (
        <PdfProvider data={paper.bytes}>
            <Sheet store={store} handle={handle} />
        </PdfProvider>
    );
};
