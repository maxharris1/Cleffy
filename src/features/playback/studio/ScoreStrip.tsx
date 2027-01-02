import { RenderingCancelledException, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import {
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
    type MouseEvent,
    type TransitionEvent,
} from 'react';

import { measureIndexAtPagePoint, measureStartTick } from '@/features/playback/scoreTime';
import type { StudioSnapshot } from '@/features/playback/studio/timeline';
import { bitmapDims } from '@/features/viewer/geometry';
import { usePdf } from '@/features/viewer/pdf/pdfContext';
import { prefersReducedMotion } from '@/lib/motion';
import type { LoopRange } from '@/state/store';
import type { PageSize } from '@/types/models';
import type { ScoreData } from '@/types/scoreData';

export interface ScoreStripProps {
    readonly score: ScoreData;
    readonly snapshot: StudioSnapshot;
    readonly loopRange?: LoopRange | null;
    /** Called with the start tick of a tapped bar. */
    readonly onSeek?: (tick: number) => void;
    /** Defaults to the system's reduced-motion setting. */
    readonly reducedMotion?: boolean;
    readonly className?: string;
}

type System = ScoreData['systems'][number];

interface PageView {
    readonly doc: PDFDocumentProxy;
    readonly pageIndex: number;
    readonly pxPerBase: number;
}

interface DrawSpec {
    readonly target: PageView;
    readonly pxPerBase: number;
    readonly minPxPerBase: number;
}

interface Raster {
    readonly spec: DrawSpec;
    readonly buffer: HTMLCanvasElement;
    readonly speculative: boolean;
    readonly failed: boolean;
}

interface Travel {
    readonly score: ScoreData;
    readonly system: System;
    readonly viewHeight: number;
    readonly viewTop: number;
    readonly minViewTop: number;
    readonly maxViewTop: number;
    readonly snapped: boolean;
}

const SYSTEM_PAD = 0.025;
const ROUNDOFF = 1e-9;
const MAX_DPR = 2;
const MAX_PREPARED_PIXELS = 3_145_728;
const TOP_OF_FIRST_PAGE: System = { page: 0, y0: 0, y1: 0.38 };

const tallestSystemOnPage = (systems: readonly System[], pageIndex: number) =>
    Math.max(...systems.filter(({ page }) => page === pageIndex).map(({ y0, y1 }) => y1 - y0));

const fitStrip = (box: PageSize, page: PageSize, system: System, systems: readonly System[]) => {
    const cropHeight = Math.min(1, tallestSystemOnPage([system, ...systems], system.page) + 2 * SYSTEM_PAD);
    const middle = (system.y0 + system.y1) / 2;
    const scale = Math.min(box.width / page.width, box.height / (cropHeight * page.height));
    const height = page.height * scale;
    const viewHeight = height <= box.height * (1 + ROUNDOFF) ? 1 : cropHeight;
    return {
        scale,
        viewHeight,
        viewTop: Math.min(1 - viewHeight, Math.max(0, middle - viewHeight / 2)),
        width: page.width * scale,
        height,
        frameHeight: viewHeight * height,
    };
};

const travelTo = (
    from: Travel | null,
    score: ScoreData,
    system: System,
    { viewTop, viewHeight }: ReturnType<typeof fitStrip>,
    canGlide: boolean,
): Travel => {
    const arrived = { score, system, viewHeight, viewTop, minViewTop: viewTop, maxViewTop: viewTop };
    if (!from || from.system.page !== system.page) {
        return { ...arrived, snapped: false };
    }
    if (from.score !== score || from.viewHeight !== viewHeight) {
        return { ...arrived, snapped: true };
    }
    if (from.system === system && from.viewTop === viewTop) {
        return from;
    }
    const minViewTop = Math.min(from.minViewTop, viewTop);
    const maxViewTop = Math.max(from.maxViewTop, viewTop);
    const staysInView = maxViewTop <= system.y0 + ROUNDOFF && minViewTop + viewHeight >= system.y1 - ROUNDOFF;
    return canGlide && staysInView
        ? { ...arrived, minViewTop, maxViewTop, snapped: false }
        : { ...arrived, snapped: true };
};

const percent = (fraction: number) => `${fraction * 100}%`;

const barStyle = (measure: ScoreData['measures'][number], system: System) => ({
    left: percent(measure.x0),
    top: percent(system.y0),
    width: percent(measure.x1 - measure.x0),
    height: percent(system.y1 - system.y0),
});

const freeCanvas = (canvas: HTMLCanvasElement) => {
    canvas.width = 0;
    canvas.height = 0;
};

const samePage = (a: PageView | null, b: PageView | null) =>
    a !== null && b !== null && a.doc === b.doc && a.pageIndex === b.pageIndex;

const sameView = (a: PageView | null, b: PageView | null) => samePage(a, b) && a!.pxPerBase === b!.pxPerBase;

const pageBitmap = (pageSize: PageSize, stripScale: number) => {
    const cssScale = Math.max(0.01, Math.round(stripScale * 100) / 100);
    return {
        ...bitmapDims(pageSize, cssScale, Math.min(window.devicePixelRatio || 1, MAX_DPR)),
        minPxPerBase: cssScale,
    };
};

const preparedPxPerBase = (
    viewportWidth: number,
    viewportHeight: number,
    target: number,
    min: number,
): number | null => {
    const fits = (pxPerBase: number) => {
        const ratio = pxPerBase / target;
        return Math.floor(viewportWidth * ratio) * Math.floor(viewportHeight * ratio) <= MAX_PREPARED_PIXELS;
    };
    if (fits(target)) {
        return target;
    }
    if (min > target || !fits(min)) {
        return null;
    }
    let pxPerBase = Math.max(min, target * Math.sqrt(MAX_PREPARED_PIXELS / (viewportWidth * viewportHeight)));
    while (pxPerBase > min && !fits(pxPerBase)) {
        pxPerBase = Math.max(min, pxPerBase - 1e-6);
    }
    return fits(pxPerBase) ? pxPerBase : null;
};

const drawPage = (spec: DrawSpec, speculative: boolean, onSettled: (raster: Raster) => void) => {
    const buffer = document.createElement('canvas');
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    const draw = async () => {
        try {
            const page = await spec.target.doc.getPage(spec.target.pageIndex + 1);
            if (cancelled) {
                return;
            }
            let pxPerBase = speculative ? spec.pxPerBase : spec.target.pxPerBase;
            let viewport = page.getViewport({ scale: spec.target.pxPerBase });
            if (speculative) {
                const fitted = preparedPxPerBase(
                    viewport.width,
                    viewport.height,
                    spec.target.pxPerBase,
                    spec.minPxPerBase,
                );
                if (fitted === null) {
                    freeCanvas(buffer);
                    onSettled({ spec, buffer, speculative, failed: true });
                    return;
                }
                pxPerBase = Math.min(spec.pxPerBase, fitted);
                if (pxPerBase !== spec.target.pxPerBase) {
                    viewport = page.getViewport({ scale: pxPerBase });
                }
            }
            const width = Math.floor(viewport.width);
            const height = Math.floor(viewport.height);
            if (speculative && width * height > MAX_PREPARED_PIXELS) {
                freeCanvas(buffer);
                onSettled({ spec, buffer, speculative, failed: true });
                return;
            }
            const settledSpec = pxPerBase === spec.pxPerBase ? spec : { ...spec, pxPerBase };
            buffer.width = width;
            buffer.height = height;
            renderTask = page.render({ canvas: buffer, viewport, background: 'rgba(255,255,255,1)' });
            await renderTask.promise;
            if (!cancelled) {
                onSettled({ spec: settledSpec, buffer, speculative, failed: false });
            }
        } catch (err) {
            freeCanvas(buffer);
            if (!cancelled && !(err instanceof RenderingCancelledException)) {
                console.warn(`PDF page ${spec.target.pageIndex + 1} failed to render`, err);
                onSettled({ spec, buffer, speculative, failed: true });
            }
        }
    };
    void draw();

    return () => {
        cancelled = true;
        renderTask?.cancel();
        freeCanvas(buffer);
    };
};

export const ScoreStrip = ({ score, snapshot, loopRange, onSeek, reducedMotion, className = '' }: ScoreStripProps) => {
    const { doc, pageSizes, status, error } = usePdf();
    const boxRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [box, setBox] = useState<PageSize>({ width: 0, height: 0 });
    const [raster, setRaster] = useState<Raster | null>(null);
    const [latest, setLatest] = useState<Raster | null>(null);

    const anchor = snapshot.pageAnchor;
    const [held, setHeld] = useState({ score, systemIndex: 0 });
    const systemIndex = anchor?.systemIndex ?? (held.score === score ? held.systemIndex : 0);
    if (held.score !== score || held.systemIndex !== systemIndex) {
        setHeld({ score, systemIndex });
    }
    const system = score.systems[systemIndex] ?? TOP_OF_FIRST_PAGE;
    const pageIndex = system.page;
    const pageSize = pageSizes[pageIndex];
    const strip =
        doc && pageSize && box.width > 0 && box.height > 0 ? fitStrip(box, pageSize, system, score.systems) : null;

    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => {
            if (entry) {
                setBox({ width: entry.contentRect.width, height: entry.contentRect.height });
            }
        });
        observer.observe(boxRef.current!);
        return () => observer.disconnect();
    }, []);

    const hasStrip = strip !== null;
    // Not a ref cleanup: StrictMode replays those on a new canvas after its bitmap is copied.
    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        return () => {
            if (canvas) {
                freeCanvas(canvas);
            }
        };
    }, [hasStrip, pageIndex]);

    const shownBitmap = doc && pageSize && strip ? pageBitmap(pageSize, strip.scale) : null;
    const shown: PageView | null = doc && shownBitmap ? { doc, pageIndex, pxPerBase: shownBitmap.pxPerBase } : null;

    const nextPage = (): DrawSpec | null => {
        const nextIndex = snapshot.performedIndex === loopRange?.b ? loopRange.a : snapshot.performedIndex + 1;
        const bar = score.measures[nextIndex];
        const nextSystem = bar && bar.page >= 0 ? score.systems[bar.sys] : undefined;
        const nextSize = nextSystem && pageSizes[nextSystem.page];
        if (!doc || !anchor || !nextSize || nextSystem.page === pageIndex) {
            return null;
        }
        const { pxPerBase: targetPxPerBase, minPxPerBase } = pageBitmap(
            nextSize,
            fitStrip(box, nextSize, nextSystem, score.systems).scale,
        );
        const pxPerBase = preparedPxPerBase(
            nextSize.width * targetPxPerBase,
            nextSize.height * targetPxPerBase,
            targetPxPerBase,
            minPxPerBase,
        );
        return pxPerBase === null
            ? null
            : {
                  target: { doc, pageIndex: nextSystem.page, pxPerBase: targetPxPerBase },
                  pxPerBase,
                  minPxPerBase,
              };
    };

    const onShownPage = raster && samePage(raster.spec.target, shown) ? raster : null;
    const unprepared = latest !== null && latest.speculative && latest.failed;
    const hasPreview = onShownPage !== null && !onShownPage.failed && sameView(onShownPage.spec.target, shown);
    const upgradeFailed =
        hasPreview && latest !== null && !latest.speculative && latest.failed && sameView(latest.spec.target, shown);
    const settled =
        latest && !unprepared && !upgradeFailed && sameView(latest.spec.target, shown) ? latest : onShownPage;
    const drawn = settled !== null && !settled.failed;
    const upToDate =
        settled !== null && sameView(settled.spec.target, shown) && settled.spec.pxPerBase === shown!.pxPerBase;
    const next = drawn && upToDate ? nextPage() : null;
    if (raster !== settled) {
        setRaster(settled);
    }
    if (latest && !sameView(latest.spec.target, shown) && !sameView(latest.spec.target, next?.target ?? null)) {
        setLatest(null);
    }

    const specToDraw: DrawSpec | null = upToDate
        ? next
        : shown && shownBitmap
          ? { target: shown, pxPerBase: shown.pxPerBase, minPxPerBase: shownBitmap.minPxPerBase }
          : null;
    const pageToDraw = specToDraw?.target.pageIndex ?? -1;
    const targetPxPerBase = specToDraw?.target.pxPerBase ?? 0;
    const drawPxPerBase = specToDraw?.pxPerBase ?? 0;
    const drawsOnDemand =
        (unprepared && sameView(latest.spec.target, shown)) || (settled !== null && !settled.failed && !upToDate);
    const startDraw = useEffectEvent(() => (specToDraw ? drawPage(specToDraw, upToDate, setLatest) : undefined));
    useEffect(() => {
        if (!doc || pageToDraw < 0) {
            return;
        }
        return startDraw();
    }, [doc, pageToDraw, targetPxPerBase, drawPxPerBase, drawsOnDemand]);

    // React runs this before the paint and before the cleanup above frees the bitmap.
    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        if (!settled || settled.failed) {
            freeCanvas(canvas);
            return;
        }
        canvas.width = settled.buffer.width;
        canvas.height = settled.buffer.height;
        canvas.getContext('2d')?.drawImage(settled.buffer, 0, 0);
    }, [settled]);

    const canGlide = drawn && !(reducedMotion ?? prefersReducedMotion());
    const [lastTravel, setTravel] = useState<Travel | null>(null);
    const travel = strip && travelTo(lastTravel, score, system, strip, canGlide);
    if (travel !== lastTravel) {
        setTravel(travel);
    }
    const glides = canGlide && !travel?.snapped;

    const endGlide = (event: TransitionEvent<HTMLDivElement>) => {
        // Chromium can deliver the previous glide's transitionend after the next glide has started.
        if (event.currentTarget.getAnimations().length === 0) {
            setTravel((last) => last && { ...last, minViewTop: last.viewTop, maxViewTop: last.viewTop });
        }
    };

    const seekToTap = (event: MouseEvent<HTMLDivElement>) => {
        const sheet = event.currentTarget.getBoundingClientRect();
        const index = measureIndexAtPagePoint(
            score,
            pageIndex,
            (event.clientX - sheet.left) / sheet.width,
            (event.clientY - sheet.top) / sheet.height,
            snapshot.tick,
        );
        if (index >= 0) {
            onSeek?.(measureStartTick(score.measures, index));
        }
    };

    const current = anchor ? score.measures[snapshot.performedIndex] : undefined;
    const looped = loopRange
        ? score.measures
              .map((measure, index) => ({ measure, index, system: score.systems[measure.sys] }))
              .slice(loopRange.a, loopRange.b + 1)
        : [];

    return (
        <div ref={boxRef} className={`relative flex items-center justify-center overflow-hidden bg-paper ${className}`}>
            {strip ? (
                <div
                    data-strip-frame
                    className="relative flex-none overflow-hidden rounded-lg bg-white shadow-sm ring-1 ring-hairline"
                    style={{ width: strip.width, height: strip.frameHeight }}
                >
                    <div
                        key={pageIndex}
                        onClick={onSeek ? seekToTap : undefined}
                        onTransitionEnd={endGlide}
                        className={`absolute left-0 top-0 ${onSeek ? 'cursor-pointer' : ''} ${
                            glides ? 'transition-transform duration-200 ease-out' : 'transition-none'
                        }`}
                        style={{
                            width: strip.width,
                            height: strip.height,
                            transform: `translateY(${-strip.viewTop * 100}%)`,
                        }}
                    >
                        <canvas
                            ref={canvasRef}
                            data-strip-page={pageIndex}
                            className="block h-full w-full"
                            style={{ visibility: drawn ? 'visible' : 'hidden' }}
                        />
                        {looped.map(({ measure, index, system: loopSystem }) =>
                            loopSystem?.page === pageIndex ? (
                                <div
                                    key={index}
                                    data-strip-loop={index}
                                    className={`pointer-events-none absolute bg-amber-400/15 ${
                                        index === loopRange?.a ? 'rounded-l-sm border-l-2 border-amber-500' : ''
                                    } ${index === loopRange?.b ? 'rounded-r-sm border-r-2 border-amber-500' : ''}`}
                                    style={barStyle(measure, loopSystem)}
                                />
                            ) : null,
                        )}
                        {anchor && current ? (
                            <>
                                <div
                                    data-strip-highlight
                                    className="pointer-events-none absolute rounded-[2px] bg-accent/10"
                                    style={barStyle(current, system)}
                                />
                                <div
                                    data-strip-playhead
                                    className="pointer-events-none absolute w-[2px] -translate-x-1/2 rounded-full bg-accent/70"
                                    style={{
                                        left: percent(anchor.x),
                                        top: percent(system.y0),
                                        height: percent(system.y1 - system.y0),
                                    }}
                                />
                            </>
                        ) : null}
                    </div>
                </div>
            ) : null}
            {status === 'error' || settled?.failed ? (
                <p role="alert" className="absolute inset-x-0 text-center text-sm text-red-700">
                    {status === 'error' ? error : `Page ${pageIndex + 1} couldn't render`}
                </p>
            ) : null}
        </div>
    );
};
