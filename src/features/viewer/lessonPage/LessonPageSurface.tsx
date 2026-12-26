import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { computeDocumentLayout, pagePointToViewport, type DocumentLayout } from '@/features/viewer/geometry';
import { CanvasRegistry } from '@/features/viewer/ink/CanvasRegistry';
import { GestureController } from '@/features/viewer/ink/GestureController';
import { InkController, type RemoteCursor, type TextIntent } from '@/features/viewer/ink/InkController';
import { commitTextIntent } from '@/features/viewer/ink/commitTextIntent';
import { TextEditorOverlay } from '@/features/viewer/ink/TextEditorOverlay';
import { paperPdf } from '@/features/viewer/lessonPage/paperPdf';
import { PageView } from '@/features/viewer/pdf/PageView';
import { usePdf } from '@/features/viewer/pdf/pdfContext';
import { PdfProvider } from '@/features/viewer/pdf/PdfProvider';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import type { ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import { useViewerStore } from '@/state/store';
import type { AnnotationStore } from '@/sync/annotationStore';
import type { LessonPageRow } from '@/types/database';
import type { ViewState } from '@/types/models';
import { SkeletonBlock } from '@/ui/Skeleton';

export interface LessonPageSurfaceProps {
    page: LessonPageRow;
    /** The page's own store, owned by the caller so it can show the store's save errors. */
    store: AnnotationStore;
    handle: ViewerSyncHandle | null;
    readOnly?: boolean;
    remoteCursorLabel?: string;
}

const noop = () => undefined;

/** Pages are fixed size: the whole sheet shows, with no pan or zoom. */
const containView = (layout: DocumentLayout, width: number, height: number): ViewState | null => {
    const page = layout.layouts[0];
    if (!page || width <= 0 || height <= 0) {
        return null;
    }
    const scale = Math.min(width / page.width, height / page.height);
    return {
        scale,
        scrollX: page.left * scale - (width - page.width * scale) / 2,
        scrollY: page.top * scale - (height - page.height * scale) / 2,
    };
};

const Sheet = ({ store, handle, readOnly = false, remoteCursorLabel }: Omit<LessonPageSurfaceProps, 'page'>) => {
    const { doc, pageSizes } = usePdf();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const inkRef = useRef<InkController | null>(null);
    const [registry] = useState(() => new CanvasRegistry());
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [cursor, setCursor] = useState<RemoteCursor | null>(null);
    const [textIntent, setTextIntent] = useState<TextIntent | null>(null);
    const textIntentHandled = useRef(false);
    const layout = useMemo(() => computeDocumentLayout(pageSizes), [pageSizes]);
    const view = containView(layout, size.width, size.height);
    const viewRef = useRef<ViewState>({ scale: 1, scrollX: 0, scrollY: 0 });
    const layoutRef = useRef(layout);
    const readOnlyRef = useRef(readOnly);
    useLayoutEffect(() => {
        layoutRef.current = layout;
        readOnlyRef.current = readOnly;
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
            isReadOnly: () => readOnlyRef.current,
            panKeyHeld: () => false,
            getView: () => viewRef.current,
            getLayout: () => layoutRef.current,
            toLocal: (e) => {
                const rect = el.getBoundingClientRect();
                return { x: e.clientX - rect.left, y: e.clientY - rect.top };
            },
            onTextIntent: (intent) => {
                textIntentHandled.current = false;
                setTextIntent(intent);
            },
            onFingeringSelect: noop,
            onRemoteCursor: remoteCursorLabel ? setCursor : undefined,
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
    }, [store, registry, remoteCursorLabel]);

    useEffect(() => {
        const ink = inkRef.current;
        const detach = handle && ink ? handle.attachPage(store, ink) : undefined;
        // Read the mirror only once attached: a pull before then mirrors the
        // page's rows without drawing them, and the store keeps its first read.
        store.load().catch((err: unknown) => console.warn('Could not load the marks on this page', err));
        return detach;
    }, [handle, store, remoteCursorLabel]);

    const commitText = (text: string, at?: { nx: number; ny: number }) => {
        if (!textIntent || textIntentHandled.current) {
            return;
        }
        textIntentHandled.current = true;
        setTextIntent(null);
        const createdId = commitTextIntent({
            store,
            intent: textIntent,
            text,
            at,
            color: useViewerStore.getState().color,
        });
        if (createdId) {
            inkRef.current?.selectTextNote(createdId, textIntent.pageIndex);
        }
    };

    const pageLayout = layout.layouts[0];
    const tip = cursor && view && pageLayout ? pagePointToViewport(view, pageLayout, cursor.nx, cursor.ny) : null;
    return (
        <div ref={containerRef} data-lesson-page-surface="" className="relative h-full touch-none overflow-clip">
            {doc && view && pageLayout ? (
                <div
                    className="absolute left-0 top-0 [&>div]:shadow-none"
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
            {remoteCursorLabel && tip ? (
                <span
                    className="pointer-events-none absolute rounded-md bg-[#2563eb] px-1.5 py-0.5 text-[11px] font-bold leading-tight text-white"
                    style={{
                        left: tip.x,
                        top: tip.y,
                        transform: `translate(${tip.x > size.width - 60 ? '-100%' : '0'}, -50%)`,
                    }}
                >
                    {remoteCursorLabel}
                </span>
            ) : null}
            {!readOnly && textIntent && view && pageLayout ? (
                <TextEditorOverlay
                    intent={textIntent}
                    layout={pageLayout}
                    view={view}
                    store={store}
                    viewportWidth={size.width}
                    viewportHeight={size.height}
                    onCommit={commitText}
                    onCancel={() => {
                        textIntentHandled.current = true;
                        setTextIntent(null);
                    }}
                />
            ) : null}
            {!readOnly ? <Toolbar store={store} dock="bottom" /> : null}
        </div>
    );
};

/**
 * A lesson page to write on with the score's own ink tools: its paper renders
 * through the PDF pipeline and its marks go to the page's store.
 * Key it by the page's id.
 */
export const LessonPageSurface = ({ page, ...sheet }: LessonPageSurfaceProps) => {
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
            <Sheet {...sheet} />
        </PdfProvider>
    );
};
