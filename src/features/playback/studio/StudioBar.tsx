import { useId, useMemo, useRef, useState } from 'react';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { measureIndexAtTick, stepMeasure } from '@/features/playback/scoreTime';
import {
    buildMeasureLabeler,
    clampLoopEdge,
    defaultLoopRange,
    ReviewBeforePlay,
    reviewBeforePlayReason,
    ScoreWarnings,
    WARNING_COPY,
} from '@/features/playback/TransportBar';
import { BPM_MAX, BPM_MIN, useViewerStore } from '@/state/store';
import type { TempoCue } from '@/state/store';
import { hasLeftHand } from '@/types/scoreData';
import type { ScoreData } from '@/types/scoreData';
import { fieldClassName } from '@/ui/classNames';
import { CloseButton } from '@/ui/CloseButton';
import {
    ChevronLeftIcon,
    ChevronRightIcon,
    CloseIcon,
    HourglassIcon,
    MetronomeIcon,
    PauseIcon,
    PlayIcon,
    RepeatIcon,
    SkipBackIcon,
    Volume2Icon,
    VolumeXIcon,
} from '@/ui/icons';

export interface StudioBarProps {
    readonly score: ScoreData;
    readonly tick: number;
    readonly getEngine: () => PlaybackEngine | null;
    readonly warning?: string | null;
    readonly onDismissWarning?: () => void;
    /** Review consent held by the parent. Omit it and the bar keeps its own, cleared with each new score. */
    readonly reviewApproved?: boolean;
    readonly onApproveReview?: () => void;
}

const isCompoundMeter = (score: ScoreData): boolean => {
    const sig = score.timeSignatures[0];
    return Boolean(sig && sig.den >= 8 && sig.num >= 6 && sig.num % 3 === 0);
};

const pillButton = (active: boolean): string =>
    [
        'flex h-8 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-[color,background-color,border-color,scale] duration-(--duration-press) ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 pointer-coarse:hit-44',
        active ? 'border-accent bg-accent-soft text-accent' : 'border-hairline text-ink-soft hover:bg-ink/5',
    ].join(' ');

const squareButton = (active: boolean): string =>
    [
        'flex h-8 w-8 items-center justify-center rounded-lg transition-[color,background-color,border-color,scale] duration-(--duration-press) ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 pointer-coarse:hit-44',
        active ? 'bg-accent-soft text-accent' : 'text-ink-soft hover:bg-ink/5',
    ].join(' ');

const roundButton = (primary: boolean): string =>
    [
        'flex h-10 w-10 items-center justify-center rounded-full transition-[color,background-color,border-color,scale] duration-(--duration-press) ease-out active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:active:scale-100 pointer-coarse:hit-44',
        primary
            ? 'bg-accent text-white shadow-sm hover:bg-accent-hover'
            : 'border border-hairline text-ink-soft hover:bg-ink/5',
    ].join(' ');

const stepperButton =
    'flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition-[color,background-color,border-color,scale] duration-(--duration-press) ease-out active:scale-[0.97] hover:bg-ink/10 motion-reduce:transition-none motion-reduce:active:scale-100 pointer-coarse:size-8 pointer-coarse:hit-44';

const LoopEdge = ({
    edge,
    label,
    onNudge,
}: {
    edge: 'start' | 'end';
    label: string;
    onNudge: (delta: -1 | 1) => void;
}) => (
    <div className="flex items-center gap-0.5">
        <button
            type="button"
            aria-label={`Move loop ${edge} back one bar`}
            onClick={() => onNudge(-1)}
            className={stepperButton}
        >
            −
        </button>
        <span className="min-w-[3rem] text-center text-xs tabular-nums text-ink-soft">m. {label}</span>
        <button
            type="button"
            aria-label={`Move loop ${edge} forward one bar`}
            onClick={() => onNudge(1)}
            className={stepperButton}
        >
            +
        </button>
    </div>
);

const HandLevelControl = ({
    label,
    fullLabel,
    sliderLabel,
    muted,
    volume,
    disabled,
    onMute,
    onVolume,
}: {
    label: string;
    fullLabel: string;
    sliderLabel: string;
    muted: boolean;
    volume: number;
    disabled: boolean;
    onMute: (muted: boolean) => void;
    onVolume: (volume: number) => void;
}) => (
    <div className="flex min-w-0 items-center gap-1.5">
        <button
            type="button"
            aria-label={`Mute ${fullLabel}`}
            aria-pressed={muted}
            disabled={disabled}
            title={disabled ? 'No left-hand staff detected in this score' : `Mute the ${fullLabel} to play it yourself`}
            onClick={() => onMute(!muted)}
            className={`${pillButton(muted)} shrink-0 disabled:opacity-40`}
        >
            {muted ? <VolumeXIcon size={14} /> : <Volume2Icon size={14} />}
            {label}
        </button>
        <input
            type="range"
            aria-label={sliderLabel}
            min={0}
            max={100}
            value={Math.round(volume * 100)}
            disabled={disabled || muted}
            onChange={(e) => onVolume(Number(e.target.value) / 100)}
            className="w-full min-w-0 flex-1 accent-accent disabled:opacity-40 lg:w-16 lg:flex-none"
        />
    </div>
);

const TEMPO_CUE_COPY: Record<TempoCue, { label: string; description: string; title: string }> = {
    default: {
        label: 'App default',
        description: 'No starting tempo detected. Using the app default.',
        title: 'Tempo (quarter note BPM) — no starting tempo detected; using the app default',
    },
    inferred: {
        label: 'est. from marking',
        description: 'Estimated from the tempo marking, which prints no number.',
        title: 'Tempo (quarter note BPM) — estimated from the tempo marking, which prints no number',
    },
};

const TempoControl = ({
    bpm,
    onBpm,
    compound,
    cue,
}: {
    bpm: number;
    onBpm: (bpm: number) => void;
    compound: boolean;
    cue: TempoCue | null;
}) => {
    const [draft, setDraft] = useState<string | null>(null);
    const cancellingRef = useRef(false);
    const cueDescriptionId = useId();
    const activeCue = draft === null && cue !== null ? TEMPO_CUE_COPY[cue] : null;
    const [heldCue, setHeldCue] = useState(cue);
    if (cue !== null && cue !== heldCue) {
        setHeldCue(cue);
    }

    const commit = (text: string) => {
        const parsed = Number.parseInt(text, 10);
        if (Number.isFinite(parsed)) {
            onBpm(parsed);
        }
        setDraft(null);
    };

    return (
        <div
            className="relative flex flex-wrap items-center gap-0.5 pointer-coarse:gap-1.5"
            title={activeCue?.title ?? 'Tempo (quarter note BPM)'}
        >
            <span className="text-sm text-ink-muted">♩=</span>
            <button type="button" aria-label="Slower" onClick={() => onBpm(bpm - 1)} className={squareButton(false)}>
                −
            </button>
            <input
                type="text"
                inputMode="numeric"
                aria-label="Tempo in beats per minute"
                aria-describedby={activeCue ? cueDescriptionId : undefined}
                min={BPM_MIN}
                max={BPM_MAX}
                value={draft ?? String(bpm)}
                onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
                onBlur={(e) => {
                    if (!cancellingRef.current) {
                        commit(e.target.value);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        e.currentTarget.blur();
                    } else if (e.key === 'Escape' && draft !== null) {
                        e.preventDefault();
                        setDraft(null);
                        cancellingRef.current = true;
                        e.currentTarget.blur();
                        cancellingRef.current = false;
                    } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setDraft(null);
                        onBpm(bpm + 1);
                    } else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setDraft(null);
                        onBpm(bpm - 1);
                    }
                }}
                className={fieldClassName('inline', 'w-11')}
            />
            <button type="button" aria-label="Faster" onClick={() => onBpm(bpm + 1)} className={squareButton(false)}>
                +
            </button>
            {compound ? <span className="ml-0.5 text-xs text-ink-muted">(♩· = {Math.round(bpm / 1.5)})</span> : null}
            {activeCue ? (
                <>
                    <span className="ml-0.5 text-xs text-ink-muted">{activeCue.label}</span>
                    <span id={cueDescriptionId} className="sr-only">
                        {activeCue.description}
                    </span>
                </>
            ) : heldCue ? (
                <span
                    aria-hidden="true"
                    data-held-cue={TEMPO_CUE_COPY[heldCue].label}
                    className="invisible ml-0.5 text-xs before:content-[attr(data-held-cue)]"
                />
            ) : null}
        </div>
    );
};

export const StudioBar = ({
    score,
    tick,
    getEngine,
    warning = null,
    onDismissWarning,
    reviewApproved,
    onApproveReview,
}: StudioBarProps) => {
    const playbackStatus = useViewerStore((s) => s.playbackStatus);
    const bpm = useViewerStore((s) => s.bpm);
    const bpmCue = useViewerStore((s) => s.bpmCue);
    const currentMeasureIndex = useViewerStore((s) => s.currentMeasureIndex);
    const muteRH = useViewerStore((s) => s.muteRH);
    const muteLH = useViewerStore((s) => s.muteLH);
    const volRH = useViewerStore((s) => s.volRH);
    const volLH = useViewerStore((s) => s.volLH);
    const metronomeOn = useViewerStore((s) => s.metronomeOn);
    const countInOn = useViewerStore((s) => s.countInOn);
    const loopRange = useViewerStore((s) => s.loopRange);
    const { setBpm, setHandMuted, setHandVolume, setMetronomeOn, setCountInOn, setLoopRange } =
        useViewerStore.getState();

    const [previewed, setPreviewed] = useState(false);
    const [consentScore, setConsentScore] = useState(score);
    if (consentScore !== score) {
        setConsentScore(score);
        setPreviewed(false);
    }

    const reviewReason = useMemo(() => reviewBeforePlayReason(score), [score]);
    const blocked = reviewReason !== null && !(reviewApproved ?? previewed);

    const approveReview = () => {
        if (reviewApproved === undefined) {
            setPreviewed(true);
        }
        onApproveReview?.();
    };

    const running = playbackStatus === 'playing' || playbackStatus === 'counting';
    const loading = playbackStatus === 'loading';
    const lhAvailable = hasLeftHand(score);
    const tickMeasureIndex = score.measures.length > 0 ? measureIndexAtTick(score.measures, tick) : null;
    const activeMeasureIndex =
        playbackStatus === 'paused'
            ? (tickMeasureIndex ?? currentMeasureIndex)
            : (currentMeasureIndex ?? tickMeasureIndex);
    const lastMeasure = score.measures[score.measures.length - 1];
    const clampedTick = Math.min(score.totalTicks, Math.max(0, Math.round(tick)));
    const measureLabel = useMemo(() => buildMeasureLabeler(score), [score]);

    const togglePlay = () => {
        const engine = getEngine();
        if (!engine) {
            return;
        }
        if (running) {
            engine.pause();
            return;
        }
        if (blocked || loading) {
            return;
        }
        void engine.play({ countIn: countInOn });
    };

    const step = (direction: -1 | 1) => {
        const engine = getEngine();
        if (!engine) {
            return;
        }
        engine.seek(stepMeasure(score.measures, engine.getPositionTicks(), direction));
    };

    const toggleLoop = () => setLoopRange(loopRange ? null : defaultLoopRange(score, activeMeasureIndex));

    const moveLoopEdge = (edge: 'a' | 'b', to: number) => {
        if (loopRange) {
            setLoopRange(clampLoopEdge(loopRange, edge, to, score.measures.length - 1));
        }
    };

    return (
        <div className="flex-none border-t border-hairline bg-paper/95 px-3 pb-[max(var(--safe-bottom),0.5rem)] pt-2 text-ink">
            <div className="flex flex-col gap-2">
                {warning ? (
                    <div
                        className="flex items-center justify-center gap-2 text-xs text-amber-700 pointer-coarse:min-h-11"
                        role="status"
                    >
                        <span>{WARNING_COPY[warning] ?? warning}</span>
                        {onDismissWarning ? (
                            <CloseButton
                                label="Dismiss warning"
                                iconSize={12}
                                onClick={onDismissWarning}
                                className="size-6 rounded text-amber-700 hover:bg-amber-100"
                            />
                        ) : null}
                    </div>
                ) : null}

                {blocked ? <ReviewBeforePlay reason={reviewReason} onPreview={approveReview} /> : null}
                <ScoreWarnings warnings={score.warnings} />

                {loopRange ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-accent/30 bg-accent-soft/50 px-2 py-1 pointer-coarse:gap-y-3">
                        <span className="flex items-center gap-1 text-xs font-medium text-accent">
                            <RepeatIcon size={13} />
                            Looping bars
                        </span>
                        <LoopEdge
                            edge="start"
                            label={measureLabel(loopRange.a)}
                            onNudge={(delta) => moveLoopEdge('a', loopRange.a + delta)}
                        />
                        <div className="flex items-center gap-1">
                            <span className="text-xs text-ink-muted">to</span>
                            <LoopEdge
                                edge="end"
                                label={measureLabel(loopRange.b)}
                                onNudge={(delta) => moveLoopEdge('b', loopRange.b + delta)}
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => moveLoopEdge('a', activeMeasureIndex ?? 0)}
                            className="rounded-full px-2 py-0.5 text-xs text-ink-soft underline-offset-2 hover:bg-ink/5 hover:underline pointer-coarse:hit-44-y"
                        >
                            Start here
                        </button>
                        <button
                            type="button"
                            aria-label="Turn off the loop"
                            onClick={() => setLoopRange(null)}
                            className="ml-auto flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5 pointer-coarse:hit-44-y"
                        >
                            <CloseIcon size={12} />
                            Turn off
                        </button>
                    </div>
                ) : null}

                <div className="flex items-center gap-2.5">
                    <input
                        type="range"
                        aria-label="Seek position"
                        min={0}
                        max={Math.max(1, score.totalTicks)}
                        value={clampedTick}
                        onChange={(e) => getEngine()?.seek(Number(e.target.value))}
                        className="min-w-0 flex-1 accent-accent"
                    />
                    <span className="shrink-0 text-right text-xs font-medium tabular-nums text-ink-soft">
                        m. {measureLabel(activeMeasureIndex)} / {lastMeasure ? lastMeasure.n : '–'}
                    </span>
                </div>

                <div className="grid grid-cols-1 gap-2 lg:grid-cols-[1fr_auto_1fr] lg:items-center">
                    <div
                        role="group"
                        aria-label="Playback controls"
                        className="order-1 flex min-w-0 items-center justify-center gap-2 lg:order-2"
                    >
                        <button
                            type="button"
                            aria-label="Rewind to start"
                            title={loopRange ? 'Rewind to the start of the loop' : 'Rewind to the start'}
                            onClick={() => getEngine()?.stop()}
                            className={roundButton(false)}
                        >
                            <SkipBackIcon size={16} />
                        </button>
                        <button
                            type="button"
                            aria-label="Previous measure"
                            onClick={() => step(-1)}
                            className={squareButton(false)}
                        >
                            <ChevronLeftIcon size={16} />
                        </button>
                        <button
                            type="button"
                            aria-label={running ? 'Pause' : 'Play'}
                            aria-pressed={running}
                            disabled={loading || (!running && blocked)}
                            title={
                                running
                                    ? 'Pause'
                                    : blocked
                                      ? 'Review the warning above and choose Preview anyway to play'
                                      : countInOn
                                        ? 'Play (with count-in)'
                                        : 'Play'
                            }
                            onClick={togglePlay}
                            className={`${roundButton(!blocked)}${loading ? ' animate-pulse motion-reduce:animate-none' : ''}`}
                        >
                            {running ? <PauseIcon size={18} /> : <PlayIcon size={18} className="translate-x-[1px]" />}
                        </button>
                        <button
                            type="button"
                            aria-label="Next measure"
                            onClick={() => step(1)}
                            className={squareButton(false)}
                        >
                            <ChevronRightIcon size={16} />
                        </button>
                        <button
                            type="button"
                            aria-label={loopRange ? 'Stop looping' : 'Loop a few bars'}
                            aria-pressed={loopRange !== null}
                            title="Repeat a range of bars over and over"
                            onClick={toggleLoop}
                            className={squareButton(loopRange !== null)}
                        >
                            <RepeatIcon size={16} />
                        </button>
                    </div>

                    <div
                        role="group"
                        aria-label="Hand levels"
                        className="order-2 grid min-w-0 grid-cols-2 gap-2 lg:order-1 lg:flex lg:items-center lg:gap-3"
                    >
                        <HandLevelControl
                            label="LH"
                            fullLabel="left hand"
                            sliderLabel="Left hand volume"
                            muted={muteLH}
                            volume={volLH}
                            disabled={!lhAvailable}
                            onMute={(muted) => setHandMuted(1, muted)}
                            onVolume={(volume) => setHandVolume(1, volume)}
                        />
                        <HandLevelControl
                            label="RH"
                            fullLabel="right hand"
                            sliderLabel="Right hand volume"
                            muted={muteRH}
                            volume={volRH}
                            disabled={false}
                            onMute={(muted) => setHandMuted(0, muted)}
                            onVolume={(volume) => setHandVolume(0, volume)}
                        />
                    </div>

                    <div
                        role="group"
                        aria-label="Tempo and practice controls"
                        className="order-3 flex min-w-0 flex-wrap items-center justify-center gap-2 lg:justify-end"
                    >
                        <TempoControl bpm={bpm} onBpm={setBpm} compound={isCompoundMeter(score)} cue={bpmCue} />
                        <button
                            type="button"
                            aria-label="Count-in before playing"
                            aria-pressed={countInOn}
                            title="Count-in: one measure of clicks before playback"
                            onClick={() => setCountInOn(!countInOn)}
                            className={pillButton(countInOn)}
                        >
                            <HourglassIcon size={14} />
                            <span>Count-in</span>
                        </button>
                        <button
                            type="button"
                            aria-label="Metronome"
                            aria-pressed={metronomeOn}
                            title="Metronome click during playback"
                            onClick={() => setMetronomeOn(!metronomeOn)}
                            className={pillButton(metronomeOn)}
                        >
                            <MetronomeIcon size={14} />
                            <span>Click</span>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};
