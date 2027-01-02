import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeScoreDataParts } from '../../../services/omr-service/src/mergeScoreData';
import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { CURRENT_ENGINE_GENERATION, saveBpmOverride } from '@/features/playback/scoreAnalysisService';
import {
    buildMeasureLabeler,
    clampLoopEdge,
    defaultLoopRange,
    ReviewBeforePlay,
    reviewBeforePlayReason,
    TransportBar,
    WARNING_COPY,
} from '@/features/playback/TransportBar';
import type { TransportBarProps } from '@/features/playback/TransportBar';
import { startingBpmCue, usePlayback } from '@/features/playback/usePlayback';
import type { ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';

vi.mock('@/features/playback/scoreAnalysisService', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    saveBpmOverride: vi.fn(async () => undefined),
}));

const PICKUP_REASON = 'The metronome mark may have been read as a note. Check the pickup and tempo against the score.';
const METER_SUSPECT_REASON = "Some bars don't match their time signature. Rhythms in that section may be off.";
const TIE_STOP_COPY = 'Some tied notes may play again instead of staying held. Check them against the score.';
const LONG_BAR_REASON = 'A long bar may put later notes off the beat. Check the rhythm before playing.';
const CUMULATIVE_BARS_REASON = 'Several bars run long in a row. Check the beat before playing.';
const DROPPED_PITCH_REASON = 'Playback skips notes with unreadable pitches. Check the notes against the score.';
const SIX_BARS = [2080, 2080, 2080, 1920, 1920, 1920].map((dTicks) => ({ dTicks }));
const CURRENT_ENGINE = `audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`;

const makeMeasuresScore = (
    bars: Array<{ n?: number; dTicks: number; srcIndex?: number }>,
    overrides: Partial<ScoreData> = {},
): ScoreData => {
    let tick = 0;
    const measures = bars.map((bar, i) => {
        const measure = {
            n: bar.n ?? i + 1,
            tick,
            dTicks: bar.dTicks,
            page: 0,
            sys: 0,
            x0: 0.1,
            x1: 0.9,
            ...(bar.srcIndex !== undefined ? { srcIndex: bar.srcIndex } : {}),
        };
        tick += bar.dTicks;
        return measure;
    });
    return {
        ...tinyScore,
        ticksPerQuarter: 480,
        timeSignatures: [{ tick: 0, num: 4, den: 4 }],
        measures,
        totalTicks: Math.max(1, tick),
        warnings: [],
        ...overrides,
    };
};

const deepFreeze = <T,>(value: T): T => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) {
            deepFreeze(child);
        }
    }
    return value;
};

const makeEngine = () => {
    return {
        play: vi.fn(async () => {}),
        pause: vi.fn(),
        stop: vi.fn(),
        seek: vi.fn(),
        getPositionTicks: vi.fn(() => 0),
    } as unknown as PlaybackEngine;
};

const renderBar = (overrides: Partial<TransportBarProps> = {}) => {
    const engine = makeEngine();
    const props: TransportBarProps = {
        state: {
            kind: 'ready',
            score: tinyScore,
            bpmDefault: 90,
            bpmOverride: null,
            engineVersion: CURRENT_ENGINE,
        },
        role: 'owner',
        onGenerate: vi.fn(),
        getEngine: () => engine,
        pageCount: 2,
        warning: null,
        onDismissWarning: vi.fn(),
        ...overrides,
    };
    const utils = render(<TransportBar {...props} />);
    return { engine, props, ...utils };
};

beforeEach(() => {
    act(() => useViewerStore.getState().resetPlayback());
});

afterEach(cleanup);

const setStore = (mutate: () => void) => act(mutate);

describe('TransportBar states', () => {
    it('renders nothing when unavailable', () => {
        const { container } = renderBar({ state: { kind: 'unavailable' } });
        expect(container).toBeEmptyDOMElement();
    });

    it('offers Generate to owners, passive text to viewers', async () => {
        const onGenerate = vi.fn();
        renderBar({ state: { kind: 'none' }, onGenerate });
        await userEvent.click(screen.getByRole('button', { name: /generate play-along/i }));
        expect(onGenerate).toHaveBeenCalled();

        renderBar({ state: { kind: 'none' }, role: 'viewer' });
        expect(screen.getByText(/no play-along for this score yet/i)).toBeInTheDocument();
        expect(screen.queryAllByRole('button', { name: /generate/i })).toHaveLength(1); // only the owner's
    });

    it('shows analysis progress', () => {
        renderBar({ state: { kind: 'processing', progress: 2 } });
        expect(screen.getByRole('status')).toHaveTextContent('Analyzing score… 2 / 2 pages');
    });

    it('maps failure codes to friendly copy with Retry for editors only', () => {
        renderBar({ state: { kind: 'failed', code: 'no_staves_found' }, role: 'editor' });
        expect(screen.getByText(/couldn't find readable music/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();

        renderBar({ state: { kind: 'failed', code: 'queue_full' }, role: 'viewer' });
        expect(screen.getByText(/busy/i)).toBeInTheDocument();
        expect(screen.queryAllByRole('button', { name: /retry/i })).toHaveLength(1);
    });
});

describe('TransportBar reduced motion', () => {
    it.each([
        ['Play', 'Play'],
        ['step', 'Next measure'],
        ['pill', 'Stop looping'],
        ['loop-nudge', 'Move loop end forward one bar'],
    ])('stills the %s button', (_kind, name) => {
        setStore(() => useViewerStore.getState().setLoopRange({ a: 2, b: 3 }));
        renderBar();
        expect(screen.getByRole('button', { name })).toHaveClass(
            'motion-reduce:transition-none',
            'motion-reduce:active:scale-100',
        );
    });

    it.each<[string, ScoreAnalysisState]>([
        ['pending', { kind: 'pending' }],
        ['processing', { kind: 'processing', progress: 2 }],
    ])('stills the %s analysis dot', (_kind, state) => {
        const { container } = renderBar({ state });
        expect(container.querySelector('.animate-pulse')).toHaveClass('motion-reduce:animate-none');
    });

    it('stills the Play button while audio loads', () => {
        setStore(() => useViewerStore.getState().setPlaybackStatus('loading'));
        renderBar();
        expect(screen.getByRole('button', { name: 'Play' })).toHaveClass('animate-pulse', 'motion-reduce:animate-none');
    });
});

describe('TransportBar ready controls', () => {
    it('play, pause and rewind are separate controls that each hit the engine', async () => {
        const { engine } = renderBar();
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });

        await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
        expect(engine.pause).toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', { name: /rewind to start/i }));
        expect(engine.stop).toHaveBeenCalled();
    });

    it('does not restart playback when Play is pressed mid-play', async () => {
        const { engine } = renderBar();
        setStore(() => useViewerStore.getState().setPlaybackStatus('playing'));
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).not.toHaveBeenCalled();
    });

    it('measure steppers hit the engine', async () => {
        const { engine } = renderBar();
        await userEvent.click(screen.getByRole('button', { name: /next measure/i }));
        expect(engine.seek).toHaveBeenCalledWith(480); // m0 → m1 barline
    });

    it('shows the printed measure number and total', () => {
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(5));
        renderBar();
        expect(screen.getByText('m. 5 / 8')).toBeInTheDocument();
    });

    it('shows the time signature in force at the playhead', () => {
        const shifting = {
            ...tinyScore,
            timeSignatures: [
                { tick: 0, num: 4, den: 4 },
                { tick: 960, num: 3, den: 8 },
            ],
        };
        renderBar({
            state: {
                kind: 'ready',
                score: shifting,
                bpmDefault: null,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByLabelText('Time signature 4/4')).toBeInTheDocument();

        cleanup();
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(3)); // tick 1440
        renderBar({
            state: {
                kind: 'ready',
                score: shifting,
                bpmDefault: null,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByLabelText('Time signature 3/8')).toBeInTheDocument();
    });

    it('bpm steps by one and clamps into range', async () => {
        renderBar();
        setStore(() => useViewerStore.getState().setBpm(100));
        await userEvent.click(screen.getByRole('button', { name: 'Faster' }));
        expect(useViewerStore.getState().bpm).toBe(101);
        await userEvent.click(screen.getByRole('button', { name: 'Slower' }));
        expect(useViewerStore.getState().bpm).toBe(100);

        setStore(() => useViewerStore.getState().setBpm(41));
        await userEvent.click(screen.getByRole('button', { name: 'Slower' }));
        expect(useViewerStore.getState().bpm).toBe(40);
        await userEvent.click(screen.getByRole('button', { name: 'Slower' }));
        expect(useViewerStore.getState().bpm).toBe(40); // clamped at BPM_MIN
    });

    it('bpm can be typed, and commits clamped on blur', async () => {
        renderBar();
        const field = screen.getByRole('textbox', { name: /tempo in beats per minute/i });
        await userEvent.clear(field);
        await userEvent.type(field, '137');
        expect(useViewerStore.getState().bpm).toBe(100); // uncommitted while typing
        await userEvent.tab();
        expect(useViewerStore.getState().bpm).toBe(137);

        await userEvent.clear(field);
        await userEvent.type(field, '900');
        await userEvent.tab();
        expect(useViewerStore.getState().bpm).toBe(240); // clamped at BPM_MAX
    });

    it('hand mutes toggle store state with aria-pressed', async () => {
        renderBar();
        const lh = screen.getByRole('button', { name: /mute left hand/i });
        expect(lh).toHaveAttribute('aria-pressed', 'false');
        await userEvent.click(lh);
        expect(useViewerStore.getState().muteLH).toBe(true);
        expect(screen.getByRole('button', { name: /mute left hand/i })).toHaveAttribute('aria-pressed', 'true');
    });

    it('disables the left hand for single-staff scores', () => {
        const rhOnly = { ...tinyScore, notes: tinyScore.notes.filter((n) => n.h === 0) };
        renderBar({
            state: {
                kind: 'ready',
                score: rhOnly,
                bpmDefault: null,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByRole('button', { name: /mute left hand/i })).toBeDisabled();
    });

    it('loop is a plain on/off toggle that opens a real range at the playhead', async () => {
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(2));
        renderBar();
        await userEvent.click(screen.getByRole('button', { name: /loop a few bars/i }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 2, b: 5 }); // four bars

        await userEvent.click(screen.getByRole('button', { name: /turn off the loop/i }));
        expect(useViewerStore.getState().loopRange).toBeNull();
    });

    it('clamps a loop opened on the last bar of the score', async () => {
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(8)); // last index
        renderBar();
        await userEvent.click(screen.getByRole('button', { name: /loop a few bars/i }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 8, b: 8 });
    });

    it('nudges each loop edge by a bar, never letting them cross', async () => {
        setStore(() => useViewerStore.getState().setLoopRange({ a: 2, b: 3 }));
        renderBar();
        await userEvent.click(screen.getByRole('button', { name: /move loop end forward one bar/i }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 2, b: 4 });
        await userEvent.click(screen.getByRole('button', { name: /move loop start back one bar/i }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 1, b: 4 });

        // Dragging the end below the start carries the start with it.
        for (let i = 0; i < 4; i++) {
            await userEvent.click(screen.getByRole('button', { name: /move loop end back one bar/i }));
        }
        expect(useViewerStore.getState().loopRange).toEqual({ a: 0, b: 0 });
    });

    it('"Start here" moves the loop start to the playhead', async () => {
        setStore(() => {
            useViewerStore.getState().setLoopRange({ a: 0, b: 5 });
            useViewerStore.getState().setCurrentMeasureIndex(3);
        });
        renderBar();
        await userEvent.click(screen.getByRole('button', { name: /start here/i }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 3, b: 5 });
    });

    it('shows the dotted-quarter equivalent for compound meters', () => {
        setStore(() => useViewerStore.getState().setBpm(90));
        const compound = { ...tinyScore, timeSignatures: [{ tick: 0, num: 6, den: 8 }] };
        renderBar({
            state: {
                kind: 'ready',
                score: compound,
                bpmDefault: null,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByText(/♩· = 60/)).toBeInTheDocument();

        cleanup();
        renderBar(); // 4/4 score — quarter display only
        expect(screen.queryByText(/♩· =/)).not.toBeInTheDocument();
    });

    it('surfaces the resume-follow affordance when following is suspended', async () => {
        setStore(() => useViewerStore.getState().setFollowMode('suspended'));
        renderBar();
        const resume = screen.getByRole('button', { name: /resume auto-follow/i });
        await userEvent.click(resume);
        expect(useViewerStore.getState().followMode).toBe('on');
    });
});

describe('analysis warnings', () => {
    const withWarnings = (warnings: string[]) =>
        renderBar({
            state: {
                kind: 'ready',
                score: { ...tinyScore, warnings },
                bpmDefault: 90,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });

    it('says nothing when the analysis was clean', () => {
        withWarnings([]);
        expect(screen.queryByRole('button', { name: /things? to know/i })).toBeNull();
    });

    it('discloses that repeats were dropped, collapsed until asked', () => {
        withWarnings(['repeats_ignored']);
        const toggle = screen.getByRole('button', { name: /1 thing to know/i });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('list')).toBeNull();
    });

    it('keeps informational warning text collapsed until asked', () => {
        withWarnings(['measure_underfull']);
        const toggle = screen.getByRole('button', { name: /1 thing to know/i });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(/padded, so notes there may fall early/i)).toBeNull();
    });

    it('explains each warning once expanded', async () => {
        withWarnings(['repeats_ignored', 'measure_underfull']);
        await userEvent.click(screen.getByRole('button', { name: /2 things to know/i }));
        const list = screen.getByRole('list');
        expect(within(list).getByText(/first and second endings/i)).toBeInTheDocument();
        expect(within(list).getByText(/padded, so notes there may fall early/i)).toBeInTheDocument();
    });

    it('ranks the most misleading warning first', async () => {
        withWarnings(['grace_notes_skipped', 'no_geometry', 'repeats_ignored']);
        await userEvent.click(screen.getByRole('button', { name: /3 things to know/i }));
        const items = screen.getAllByRole('listitem').map((li) => li.textContent ?? '');
        expect(items[0]).toMatch(/repeats/i);
    });

    it('ignores codes it has no copy for rather than leaking them raw', () => {
        withWarnings(['something_new_from_the_service']);
        expect(screen.queryByRole('button', { name: /things? to know/i })).toBeNull();
        expect(screen.queryByText(/something_new_from_the_service/)).toBeNull();
    });

    it('discloses check_tie_stop once for duplicate warnings without blocking Play or Studio', async () => {
        const warnings = ['check_tie_stop', 'check_tie_stop'];
        const onOpenStudio = vi.fn();
        expect(reviewBeforePlayReason({ ...tinyScore, warnings })).toBeNull();

        const { engine } = renderBar({
            state: {
                kind: 'ready',
                score: { ...tinyScore, warnings },
                bpmDefault: 90,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
            onOpenStudio,
        });

        expect(screen.queryByRole('button', { name: /preview anyway/i })).toBeNull();
        const toggle = screen.getByRole('button', { name: '1 thing to know about this play-along' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(TIE_STOP_COPY)).toBeNull();

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        const items = within(screen.getByRole('list')).getAllByRole('listitem');
        expect(items.map((li) => li.textContent)).toEqual([TIE_STOP_COPY]);

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(TIE_STOP_COPY)).toBeNull();

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);

        await userEvent.click(screen.getByRole('button', { name: 'Studio' }));
        expect(onOpenStudio).toHaveBeenCalledTimes(1);
    });
});

const noTempo: ScoreData = { ...tinyScore, defaultBpm: null, tempos: undefined };
const wordTempo: ScoreData = { ...tinyScore, defaultBpm: 94, tempos: [{ tick: 0, bpm: 94, src: 'word' }] };
const FALLBACK_DESCRIPTION = 'No starting tempo detected. Using the app default.';

type ReadyState = Extract<ScoreAnalysisState, { kind: 'ready' }>;

const openScore = (changes: Partial<ReadyState> = {}, docId = 'doc-a') => {
    const stateWith = (over: Partial<ReadyState>): ReadyState => ({
        kind: 'ready',
        score: noTempo,
        bpmDefault: null,
        bpmOverride: null,
        engineVersion: CURRENT_ENGINE,
        ...over,
    });
    let engine: PlaybackEngine | null = null;
    const Practice = ({ docId, state, bar = true }: { docId: string; state: ReadyState; bar?: boolean }) => {
        const { getEngine } = usePlayback(docId, state);
        return bar ? (
            <TransportBar
                state={state}
                role="owner"
                onGenerate={vi.fn()}
                getEngine={() => (engine = getEngine())}
                pageCount={2}
                warning={null}
                onDismissWarning={vi.fn()}
            />
        ) : null;
    };
    const state = stateWith(changes);
    const utils = render(<Practice docId={docId} state={state} />);
    return {
        unmount: utils.unmount,
        engineBpm: () => {
            fireEvent.click(screen.getByRole('button', { name: 'Rewind to start' }));
            return engine?.getBpm();
        },
        showBar: (bar: boolean) => utils.rerender(<Practice docId={docId} state={state} bar={bar} />),
        switchTo: (nextDocId: string, next: Partial<ReadyState>) =>
            utils.rerender(<Practice docId={nextDocId} state={stateWith(next)} />),
    };
};

const tempoField = () => screen.getByRole('textbox', { name: 'Tempo in beats per minute' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('startingBpmCue', () => {
    it.each<[string, ScoreData, number | null | undefined, number | null, ReturnType<typeof startingBpmCue>]>([
        ['an explicit 100', { ...tinyScore, defaultBpm: 100 }, 100, null, null],
        ['a saved 100', noTempo, null, 100, null],
        ['a saved tempo over a word estimate', wordTempo, 94, 100, null],
        ['a word estimate', wordTempo, 94, null, 'inferred'],
        ['a word estimate of 100', { ...wordTempo, defaultBpm: 100 }, 100, null, 'inferred'],
        ['no tempo at all', noTempo, null, null, 'default'],
        ['an empty tempo map', { ...noTempo, tempos: [] }, null, null, 'default'],
        ['a missing column with a score default', { ...noTempo, defaultBpm: 96 }, null, null, null],
        ['a missing column with a tick-zero map', { ...wordTempo, defaultBpm: null }, null, null, null],
        [
            'a missing column with later-only changes',
            { ...noTempo, tempos: [{ tick: 480, bpm: 80, src: 'metronome' }] },
            null,
            null,
            'default',
        ],
        [
            'an omitted column with later-only changes',
            { ...noTempo, tempos: [{ tick: 480, bpm: 80, src: 'metronome' }] },
            undefined,
            null,
            'default',
        ],
        ['an omitted column with a score default', { ...noTempo, defaultBpm: 96 }, undefined, null, null],
        ['an omitted column with a tick-zero map', { ...wordTempo, defaultBpm: null }, undefined, null, null],
        ['a saved 100 over an omitted column', noTempo, undefined, 100, null],
    ])('reads %s', (_name, score, bpmDefault, bpmOverride, expected) => {
        expect(startingBpmCue(score, bpmDefault, bpmOverride)).toBe(expected);
    });
});

describe('starting tempo cue through usePlayback', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.mocked(saveBpmOverride).mockClear();
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const expectFallbackCue = () => {
        expect(screen.getByText('App default')).toBeInTheDocument();
        expect(tempoField()).toHaveAccessibleDescription(FALLBACK_DESCRIPTION);
    };
    const expectNoCue = () => {
        expect(screen.queryByText('App default')).toBeNull();
        expect(screen.queryByText('est. from marking')).toBeNull();
        expect(tempoField()).not.toHaveAttribute('aria-describedby');
    };

    it('explains the fallback and saves nothing on open', () => {
        const { engineBpm } = openScore();
        expect(tempoField()).toHaveValue('100');
        expectFallbackCue();
        expect(engineBpm()).toBe(100);
        vi.advanceTimersByTime(1000);
        expect(saveBpmOverride).not.toHaveBeenCalled();
    });

    it.each([
        ['the fallback', {}, 100],
        ['a word estimate', { score: wordTempo, bpmDefault: 94 }, 94],
    ])('drops the cue for good once Faster then Slower returns to %s', (_name, changes, start) => {
        const { engineBpm, showBar } = openScore(changes);
        press('Faster');
        expectNoCue();
        expect(engineBpm()).toBe(start + 1);
        press('Slower');
        expect(tempoField()).toHaveValue(String(start));
        expectNoCue();
        expect(engineBpm()).toBe(start);

        showBar(false);
        showBar(true);
        expectNoCue();

        vi.advanceTimersByTime(499);
        expect(saveBpmOverride).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(saveBpmOverride).toHaveBeenCalledExactlyOnceWith('doc-a', start);
    });

    it('keeps an untouched cue while the bar is away for Studio', () => {
        const { showBar } = openScore();
        showBar(false);
        showBar(true);
        expectFallbackCue();
    });

    it('shows no cue when a score reopens with a saved 100', () => {
        openScore().unmount();
        openScore({ bpmOverride: 100 });
        expect(tempoField()).toHaveValue('100');
        expectNoCue();
    });

    it.each([
        ['left alone', null],
        ['retyped', '100'],
        ['cleared', ''],
    ])('restores the cue after a blur with the tempo %s', (_name, typed) => {
        const { engineBpm } = openScore();
        fireEvent.focus(tempoField());
        if (typed !== null) {
            fireEvent.change(tempoField(), { target: { value: `${typed}1` } });
            fireEvent.change(tempoField(), { target: { value: typed } });
            expectNoCue();
        }
        fireEvent.blur(tempoField());
        expect(tempoField()).toHaveValue('100');
        expectFallbackCue();
        expect(engineBpm()).toBe(100);
        vi.advanceTimersByTime(1000);
        expect(saveBpmOverride).not.toHaveBeenCalled();
    });

    it.each([
        ['20', 40],
        ['900', 240],
    ])('hides the cue while typing %s and commits it in range', (typed, committed) => {
        const { engineBpm } = openScore();
        fireEvent.change(tempoField(), { target: { value: typed } });
        expectNoCue();
        expect(engineBpm()).toBe(100);
        fireEvent.blur(tempoField());
        expect(tempoField()).toHaveValue(String(committed));
        expectNoCue();
        expect(engineBpm()).toBe(committed);
        vi.advanceTimersByTime(500);
        expect(saveBpmOverride).toHaveBeenCalledExactlyOnceWith('doc-a', committed);
    });

    it('keeps the cue when a step is clamped back to the same tempo', () => {
        openScore({ score: { ...wordTempo, defaultBpm: 240 }, bpmDefault: 240 });
        press('Faster');
        expect(tempoField()).toHaveValue('240');
        expect(screen.getByText('est. from marking')).toBeInTheDocument();
    });

    it('gives each document its own cue, and resetPlayback clears it', () => {
        const { switchTo } = openScore();
        press('Faster');
        switchTo('doc-b', { score: wordTempo, bpmDefault: 94 });
        expect(tempoField()).toHaveValue('94');
        expect(screen.getByText('est. from marking')).toBeInTheDocument();
        switchTo('doc-c', { score: tinyScore, bpmDefault: 90 });
        expectNoCue();
        switchTo('doc-d', {});
        expectFallbackCue();
        setStore(() => useViewerStore.getState().resetPlayback());
        expectNoCue();
    });

    it('shows the cue beside the compound beat, which stays while typing', () => {
        openScore({ score: { ...noTempo, timeSignatures: [{ tick: 0, num: 6, den: 8 }] } });
        expect(screen.getByText('(♩· = 67)')).toBeInTheDocument();
        expectFallbackCue();
        fireEvent.change(tempoField(), { target: { value: '9' } });
        expect(screen.getByText('(♩· = 67)')).toBeInTheDocument();
        expectNoCue();
    });

    it('still forwards the click to the engine and leaves the cue alone', () => {
        const setMetronome = vi.spyOn(PlaybackEngine.prototype, 'setMetronome');
        openScore();
        press('Metronome');
        expect(setMetronome).toHaveBeenCalledExactlyOnceWith(true);
        expectFallbackCue();
    });
});

describe('tempo disclosure and stale analyses', () => {
    const ready = (
        over: Partial<Parameters<typeof renderBar>[0]> = {},
        score = tinyScore,
        engine: string | null = CURRENT_ENGINE,
    ) =>
        renderBar({
            state: { kind: 'ready', score, bpmDefault: 90, bpmOverride: null, engineVersion: engine },
            ...over,
        });

    it('marks a tempo estimated from a word rather than passing it off as printed', () => {
        openScore({ score: { ...tinyScore, tempos: [{ tick: 0, bpm: 94, src: 'word' }] }, bpmDefault: 94 });
        expect(screen.getByText('est. from marking')).toBeInTheDocument();
        expect(tempoField()).toHaveAccessibleDescription('Estimated from the tempo marking, which prints no number.');
    });

    it('does not mark a printed tempo as estimated', () => {
        openScore({ score: { ...tinyScore, tempos: [{ tick: 0, bpm: 94, src: 'metronome' }] }, bpmDefault: 94 });
        expect(screen.queryByText('est. from marking')).toBeNull();
        expect(tempoField()).not.toHaveAttribute('aria-describedby');
    });

    it('offers to regenerate an analysis made by an older engine', async () => {
        const onGenerate = vi.fn();
        ready({ onGenerate }, tinyScore, 'audiveris-5.6.1+svc-2');
        await userEvent.click(screen.getByRole('button', { name: /regenerate it/i }));
        expect(onGenerate).toHaveBeenCalled();
    });

    it('says nothing when the analysis is current', () => {
        ready();
        expect(screen.queryByRole('button', { name: /regenerate it/i })).toBeNull();
    });

    it('offers a re-run for an analysis with no engine stamp at all', () => {
        // The oldest rows predate version stamping; they are the ones that most
        // need regenerating, and a null must not read as "current".
        ready({}, tinyScore, null);
        expect(screen.getByRole('button', { name: /regenerate it/i })).toBeInTheDocument();
    });

    it('does not offer a re-run to someone who cannot start one', () => {
        ready({ role: 'viewer' }, tinyScore, 'audiveris-5.6.1+svc-2');
        expect(screen.queryByRole('button', { name: /regenerate it/i })).toBeNull();
    });
});

const shift = tinyScore.totalTicks;
const repeated = {
    ...tinyScore,
    measures: [
        ...tinyScore.measures.map((m, i) => ({ ...m, srcIndex: i })),
        ...tinyScore.measures.slice(0, 3).map((m, i) => ({ ...m, srcIndex: i, tick: m.tick + shift })),
    ].sort((a, b) => a.tick - b.tick),
    totalTicks: shift * 2,
};

describe('measure labels and suggested loops across recognition ranges', () => {
    const range = (...sources: number[]) => ({
        ...tinyScore,
        version: 3,
        timeSignatures: [{ tick: 0, num: 4, den: 4 }],
        totalTicks: sources.length * 1920,
        notes: [],
        measures: sources.map((srcIndex, i) => ({
            n: srcIndex + 1,
            srcIndex,
            tick: i * 1920,
            dTicks: 1920,
            page: Math.floor(srcIndex / 2),
            sys: Math.floor(srcIndex / 2),
            x0: (srcIndex % 2) / 2,
            x1: ((srcIndex % 2) + 1) / 2,
        })),
        systems: Array.from({ length: new Set(sources).size / 2 }, (_, page) => ({ page, y0: 0.1, y1: 0.4 })),
    });
    const join = (...later: number[]) =>
        mergeScoreDataParts([
            { pages: 'shard', score: range(0, 1, 2, 3), sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: range(0, 1, ...later), sheets: { from: 2, to: 4 } },
        ]);

    it('labels bar five once and suggests bars four through seven across the join', () => {
        const score = join(2, 3, 4, 5);
        expect.soft(buildMeasureLabeler(score)(4)).toBe('5');
        expect(defaultLoopRange(score, 3)).toEqual({ a: 3, b: 6 });
    });

    it('labels both passes and stops only at the real backward jump', () => {
        const score = join(2, 3, 2, 3, 4, 5);
        const label = buildMeasureLabeler(score);
        expect([3, 4, 6, 8].map(label)).toEqual(['4', '5 (1st)', '7 (2nd)', '9']);
        expect(defaultLoopRange(score, 3)).toEqual({ a: 3, b: 5 });
    });

    it('uses array positions for scores without printed identities', () => {
        expect(buildMeasureLabeler(tinyScore)(4)).toBe('4');
        expect(defaultLoopRange(tinyScore, 3)).toEqual({ a: 3, b: 6 });
    });
});

describe('repeated bars in the measure counter', () => {
    const renderWith = (score: typeof tinyScore) =>
        renderBar({
            state: { kind: 'ready', score, bpmDefault: 90, bpmOverride: null, engineVersion: CURRENT_ENGINE },
        });

    it('marks which pass of a repeated bar the loop range names', async () => {
        renderWith(repeated);
        // The loop labels name bars; a bar performed twice must say which time.
        act(() => useViewerStore.getState().setLoopRange({ a: 0, b: 2 }));
        expect(document.body.textContent).toMatch(/\(1st\)/);
    });

    it('leaves bar numbers alone when nothing repeats', () => {
        renderWith(tinyScore);
        act(() => useViewerStore.getState().setLoopRange({ a: 0, b: 2 }));
        expect(document.body.textContent).not.toMatch(/\(1st\)|\(2nd\)/);
    });
});

describe('review before playing an uncertain score', () => {
    const readyState = (
        warnings: string[],
        engineVersion: string | null = CURRENT_ENGINE,
    ): TransportBarProps['state'] => ({
        kind: 'ready',
        score: { ...tinyScore, warnings },
        bpmDefault: 90,
        bpmOverride: null,
        engineVersion,
    });

    it.each([
        ['meter_suspect', /don't match their time signature/i],
        ['check_pickup', PICKUP_REASON],
        ['repeats_ignored', /first and second endings/i],
        ['measure_geometry_mismatch', /stopped lining up with the page/i],
        ['missing_duration', /skips notes with unreadable lengths/i],
        [
            'uncertain_timed_note',
            /some pitches or note lengths were unclear\. check the notes and rhythm against the score\./i,
        ],
        ['dropped_pitch', DROPPED_PITCH_REASON],
    ])('blocks Play for %s until Preview anyway is chosen', async (code, reasonPattern) => {
        const { engine } = renderBar({ state: readyState([code]) });

        expect(screen.getByText(/playback waits until you choose to preview it/i)).toBeInTheDocument();
        expect(screen.getByText(reasonPattern)).toBeInTheDocument();

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();

        await userEvent.click(play);
        fireEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.queryByRole('button', { name: /preview anyway/i })).toBeNull();
        expect(screen.getByRole('button', { name: /1 thing to know/i })).toHaveAttribute('aria-expanded', 'false');
        expect(play).toBeEnabled();

        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a numeric opening tempo', 90],
        ['no opening tempo', null],
    ])('gives the same pickup and tempo advice before and after preview with %s', async (_label, bpm) => {
        renderBar({
            state: {
                kind: 'ready',
                score: { ...tinyScore, defaultBpm: bpm, tempos: undefined, warnings: ['check_pickup'] },
                bpmDefault: bpm,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByText(PICKUP_REASON)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.queryByText(PICKUP_REASON)).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: /1 thing to know/i }));
        expect(within(screen.getByRole('list')).getByText(PICKUP_REASON)).toBeInTheDocument();
    });

    it('leads with the meter reason and lists the pickup advice when both are flagged', async () => {
        renderBar({ state: readyState(['check_pickup', 'meter_suspect']) });
        expect(screen.getByText(/don't match their time signature/i)).toBeInTheDocument();
        expect(screen.queryByText(PICKUP_REASON)).toBeNull();

        await userEvent.click(screen.getByRole('button', { name: /2 things to know/i }));
        const list = screen.getByRole('list');
        expect(within(list).getByText(/don't match their time signature/i)).toBeInTheDocument();
        expect(within(list).getByText(PICKUP_REASON)).toBeInTheDocument();
    });

    it.each<[string, string[]]>([
        ['tie then meter', ['check_tie_stop', 'meter_suspect']],
        ['meter then tie', ['meter_suspect', 'check_tie_stop']],
    ])('keeps meter_suspect review priority ahead of check_tie_stop (%s)', async (_label, warnings) => {
        expect(reviewBeforePlayReason({ ...tinyScore, warnings })).toBe(METER_SUSPECT_REASON);
        const { engine } = renderBar({ state: readyState(warnings) });

        expect(screen.getByText(METER_SUSPECT_REASON)).toBeInTheDocument();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();
        await userEvent.click(play);
        expect(engine.play).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', { name: '2 things to know about this play-along' }));
        const items = within(screen.getByRole('list')).getAllByRole('listitem');
        expect(items.map((li) => li.textContent)).toEqual([METER_SUSPECT_REASON, TIE_STOP_COPY]);

        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.queryByRole('button', { name: /preview anyway/i })).toBeNull();
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it('shows the top-ranked high-risk reason and keeps every warning discoverable', async () => {
        renderBar({
            state: readyState(['repeats_unrolled', 'measure_geometry_mismatch', 'meter_suspect', 'measure_underfull']),
        });

        expect(screen.getByText(/don't match their time signature/i)).toBeInTheDocument();
        expect(screen.queryByText(/stopped lining up with the page/i)).toBeNull();

        const toggle = screen.getByRole('button', { name: /4 things to know/i });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await userEvent.click(toggle);

        const list = screen.getByRole('list');
        expect(within(list).getAllByRole('listitem')).toHaveLength(4);
        expect(within(list).getByText(/stopped lining up with the page/i)).toBeInTheDocument();
    });

    it('clears consent when the analysis is replaced with a new score object', async () => {
        const { props, rerender } = renderBar({ state: readyState(['meter_suspect']) });
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        rerender(<TransportBar {...props} state={readyState(['meter_suspect'])} />);
        expect(screen.getByRole('button', { name: /preview anyway/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it.each(['missing_duration', 'uncertain_timed_note', 'dropped_pitch'])(
        'previews a %s score from the keyboard and asks again for a different score',
        async (code) => {
            const { props, rerender } = renderBar({ state: readyState([code]) });
            const preview = () => screen.getByRole('button', { name: /preview anyway/i });
            const play = () => screen.getByRole('button', { name: 'Play' });
            for (const key of ['{Enter}', ' ']) {
                expect(play()).toBeDisabled();
                preview().focus();
                await userEvent.keyboard(key);
                expect(play()).toBeEnabled();
                rerender(<TransportBar {...props} state={readyState([code])} />);
                expect(preview()).toBeInTheDocument();
            }
            expect(play()).toBeDisabled();
        },
    );

    it('clears consent across a regeneration cycle', async () => {
        const initial = readyState(['meter_suspect']);
        const { props, rerender } = renderBar({ state: initial });
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        rerender(<TransportBar {...props} state={{ kind: 'pending' }} />);
        rerender(<TransportBar {...props} state={initial} />);
        expect(screen.getByRole('button', { name: /preview anyway/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('clears consent when switching documents', async () => {
        const { props, rerender } = renderBar({ state: readyState(['meter_suspect']) });
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        rerender(<TransportBar {...props} state={{ kind: 'none' }} />);
        rerender(<TransportBar {...props} state={readyState(['check_pickup'])} />);
        expect(screen.getByRole('button', { name: /preview anyway/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it.each([
        ['clean analysis', []],
        ['informational repeats_unrolled only', ['repeats_unrolled']],
    ])('keeps %s directly playable without review', async (_label, warnings) => {
        const { engine } = renderBar({ state: readyState(warnings) });
        expect(screen.queryByRole('button', { name: /preview anyway/i })).toBeNull();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it.each([['viewer' as const], [null]])(
        'lets role %s preview and play without gaining generation controls',
        async (role) => {
            const { engine, props, rerender } = renderBar({
                role,
                state: readyState(['meter_suspect'], 'audiveris-5.6.1+svc-2'),
            });

            expect(screen.queryByRole('button', { name: /regenerate it/i })).toBeNull();
            expect(screen.queryByRole('button', { name: /generate play-along/i })).toBeNull();
            expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();

            await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
            await userEvent.click(screen.getByRole('button', { name: 'Play' }));
            expect(engine.play).toHaveBeenCalledTimes(1);

            rerender(<TransportBar {...props} state={{ kind: 'none' }} />);
            expect(screen.queryByRole('button', { name: /generate play-along/i })).toBeNull();

            rerender(<TransportBar {...props} state={{ kind: 'failed', code: 'internal' }} />);
            expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
        },
    );
});

describe('review consent held by the parent', () => {
    const state: TransportBarProps['state'] = {
        kind: 'ready',
        score: { ...tinyScore, warnings: ['meter_suspect'] },
        bpmDefault: 90,
        bpmOverride: null,
        engineVersion: CURRENT_ENGINE,
    };

    it('keeps Play blocked until the parent approves', async () => {
        const onApproveReview = vi.fn();
        const { engine, props, rerender } = renderBar({ state, reviewApproved: false, onApproveReview });
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(onApproveReview).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        rerender(<TransportBar {...props} reviewApproved />);
        expect(screen.queryByRole('button', { name: /preview anyway/i })).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledTimes(1);

        rerender(<TransportBar {...props} reviewApproved={false} />);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('reports approval while keeping its own consent when uncontrolled', async () => {
        const onApproveReview = vi.fn();
        renderBar({ state, onApproveReview });
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(onApproveReview).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    });

    it('offers Studio only when it can open, even while review is pending', async () => {
        renderBar({ state });
        expect(screen.queryByRole('button', { name: 'Studio' })).toBeNull();
        cleanup();

        const onOpenStudio = vi.fn();
        const studioButtonRef = createRef<HTMLButtonElement>();
        renderBar({ state, onOpenStudio, studioButtonRef });
        const studio = screen.getByRole('button', { name: 'Studio' });
        expect(studioButtonRef.current).toBe(studio);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
        await userEvent.click(studio);
        expect(onOpenStudio).toHaveBeenCalledTimes(1);
    });
});

describe('shared playback helpers', () => {
    const withWarnings = (warnings: string[]): ScoreData => ({ ...tinyScore, warnings });

    it('picks the most misleading reason that needs review', () => {
        expect(
            reviewBeforePlayReason(withWarnings(['measure_geometry_mismatch', 'repeats_unrolled', 'meter_suspect'])),
        ).toMatch(/don't match their time signature/i);
        expect(reviewBeforePlayReason(withWarnings(['repeats_unrolled', 'unknown_code']))).toBeNull();
    });

    it.each([
        [['check_pickup', 'meter_suspect'], /don't match their time signature/i],
        [['check_pickup', 'meter_suspect', 'repeats_ignored'], /first and second endings/i],
        [['measure_geometry_mismatch', 'check_pickup'], PICKUP_REASON],
        [['missing_duration', 'repeats_ignored'], /first and second endings/i],
        [['missing_duration', 'meter_suspect'], /don't match their time signature/i],
        [['missing_duration', 'check_pickup'], PICKUP_REASON],
        [
            ['measure_geometry_mismatch', 'missing_duration'],
            /^Playback skips notes with unreadable lengths\. Later notes may start too early\.$/,
        ],
        [['uncertain_timed_note', 'repeats_ignored'], /first and second endings/i],
        [['uncertain_timed_note', 'meter_suspect'], /don't match their time signature/i],
        [['uncertain_timed_note', 'check_pickup'], PICKUP_REASON],
        [['uncertain_timed_note', 'missing_duration'], /skips notes with unreadable lengths/i],
        [
            ['measure_geometry_mismatch', 'uncertain_timed_note'],
            /^Some pitches or note lengths were unclear\. Check the notes and rhythm against the score\.$/,
        ],
        [['dropped_pitch', 'missing_duration'], /skips notes with unreadable lengths/i],
        [['dropped_pitch', 'measure_geometry_mismatch'], /stopped lining up with the page/i],
        [['dropped_pitch', 'uncertain_timed_note'], /some pitches or note lengths were unclear/i],
        [['dropped_pitch', 'meter_suspect'], METER_SUSPECT_REASON],
        [['dropped_pitch', 'check_pickup'], PICKUP_REASON],
        [['dropped_pitch', 'repeats_ignored'], /first and second endings/i],
        [
            ['repeats_unrolled', 'dropped_pitch'],
            /^Playback skips notes with unreadable pitches\. Check the notes against the score\.$/,
        ],
    ])('ranks the review reasons among %j', (warnings, reason) => {
        expect(reviewBeforePlayReason(withWarnings(warnings))).toMatch(reason);
        expect(reviewBeforePlayReason(withWarnings([...warnings].reverse()))).toMatch(reason);
    });

    it.each([
        [['dropped_pitch', 'measure_overfull'], 'a long bar', [1920, 2400, 1920], LONG_BAR_REASON],
        [
            ['dropped_pitch', 'measure_overfull'],
            'consecutive long bars',
            SIX_BARS.map((bar) => bar.dTicks),
            CUMULATIVE_BARS_REASON,
        ],
        [['dropped_pitch', 'measure_overfull'], 'no long bar', [1920, 1920, 1920], DROPPED_PITCH_REASON],
    ])('ranks the review reasons among %j with %s', (warnings, _label, bars, reason) => {
        for (const order of [warnings, [...warnings].reverse()]) {
            const score = makeMeasuresScore(
                bars.map((dTicks) => ({ dTicks })),
                { warnings: order },
            );
            expect(reviewBeforePlayReason(score)).toBe(reason);
        }
    });

    it('requests review for uncertain_timed_note even on a single overfull bar', () => {
        const singleOverfull = makeMeasuresScore([{ dTicks: 1200 }], {
            timeSignatures: [{ tick: 0, num: 2, den: 4 }],
            warnings: ['measure_overfull', 'uncertain_timed_note'],
        });
        expect(reviewBeforePlayReason(singleOverfull)).toBe(
            'Some pitches or note lengths were unclear. Check the notes and rhythm against the score.',
        );
    });

    it('leaves warning-free and meter-only scores without the pickup advice', () => {
        expect(reviewBeforePlayReason(withWarnings([]))).toBeNull();
        expect(reviewBeforePlayReason(withWarnings(['meter_suspect']))).toBe(
            "Some bars don't match their time signature. Rhythms in that section may be off.",
        );
    });

    it('triggers review at 240 excess ticks (one eighth at 480 PPQ) and stays playable at 239', () => {
        const belowThreshold = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 + 239 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull'],
        });
        const atThreshold = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 + 240 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull'],
        });
        const extraQuarter = makeMeasuresScore(
            [
                { dTicks: 1920 },
                { dTicks: 2400 },
                { dTicks: 1920 },
                { dTicks: 1920 },
                { dTicks: 1920 },
                { dTicks: 1920 },
            ],
            { warnings: ['measure_overfull'] },
        );

        expect(reviewBeforePlayReason(belowThreshold)).toBeNull();
        expect(reviewBeforePlayReason(atThreshold)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(extraQuarter)).toBe(LONG_BAR_REASON);
    });

    it('evaluates each bar against the active time signature at the bar start in mixed meter', () => {
        const cleanMixed = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1440 }, { dTicks: 1440 }, { dTicks: 1440 }], {
            timeSignatures: [
                { tick: 0, num: 4, den: 4 },
                { tick: 1920, num: 3, den: 4 },
                { tick: 3360, num: 6, den: 8 },
            ],
            warnings: ['measure_overfull'],
        });
        const fourBeatsIn34 = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 }, { dTicks: 1440 }], {
            timeSignatures: [
                { tick: 0, num: 4, den: 4 },
                { tick: 1920, num: 3, den: 4 },
            ],
            warnings: ['measure_overfull'],
        });
        const sevenEighthsIn68 = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1680 }, { dTicks: 1440 }], {
            timeSignatures: [
                { tick: 0, num: 4, den: 4 },
                { tick: 1920, num: 6, den: 8 },
            ],
            warnings: ['measure_overfull'],
        });
        const underThresholdIn68 = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1679 }, { dTicks: 1440 }], {
            timeSignatures: [
                { tick: 0, num: 4, den: 4 },
                { tick: 1920, num: 6, den: 8 },
            ],
            warnings: ['measure_overfull'],
        });

        expect(reviewBeforePlayReason(cleanMixed)).toBeNull();
        expect(reviewBeforePlayReason(fourBeatsIn34)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(sevenEighthsIn68)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(underThresholdIn68)).toBeNull();
    });

    it('uses 4/4 before a delayed meter so final-only excess stays playable', () => {
        const finalOnlyDelayed34 = deepFreeze(
            makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1680 }], {
                timeSignatures: [{ tick: 1920, num: 3, den: 4 }],
                warnings: ['measure_overfull'],
            }),
        );
        const nonfinalLongAtDelayed34 = deepFreeze(
            makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1680 }, { dTicks: 1440 }], {
                timeSignatures: [{ tick: 1920, num: 3, den: 4 }],
                warnings: ['measure_overfull'],
            }),
        );
        const nonfinalBelowThresholdAtDelayed34 = deepFreeze(
            makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1679 }, { dTicks: 1440 }], {
                timeSignatures: [{ tick: 1920, num: 3, den: 4 }],
                warnings: ['measure_overfull'],
            }),
        );

        expect(reviewBeforePlayReason(finalOnlyDelayed34)).toBeNull();
        expect(reviewBeforePlayReason(nonfinalLongAtDelayed34)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(nonfinalBelowThresholdAtDelayed34)).toBeNull();

        renderBar({
            state: {
                kind: 'ready',
                score: finalOnlyDelayed34,
                bpmDefault: 96,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    });

    it('uses 4/4 before a delayed meter so an overfull opening requests review', () => {
        const openingLongBeforeDelayed64 = deepFreeze(
            makeMeasuresScore([{ dTicks: 2160 }, { dTicks: 2880 }], {
                timeSignatures: [{ tick: 2160, num: 6, den: 4 }],
                warnings: ['measure_overfull'],
            }),
        );
        const openingBelowThresholdBeforeDelayed64 = deepFreeze(
            makeMeasuresScore([{ dTicks: 2159 }, { dTicks: 2880 }], {
                timeSignatures: [{ tick: 2159, num: 6, den: 4 }],
                warnings: ['measure_overfull'],
            }),
        );

        expect(reviewBeforePlayReason(openingLongBeforeDelayed64)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(openingBelowThresholdBeforeDelayed64)).toBeNull();

        renderBar({
            state: {
                kind: 'ready',
                score: openingLongBeforeDelayed64,
                bpmDefault: 96,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
        });
        expect(screen.getByText(LONG_BAR_REASON)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('handles pickups without false positives and still flags a later nonfinal long bar', () => {
        const cleanWithPickup = makeMeasuresScore(
            [
                { n: 0, dTicks: 480 },
                { n: 1, dTicks: 1920 },
                { n: 2, dTicks: 1920 },
            ],
            { warnings: ['measure_overfull'] },
        );
        const longAfterPickup = makeMeasuresScore(
            [
                { n: 0, dTicks: 480 },
                { n: 1, dTicks: 2400 },
                { n: 2, dTicks: 1920 },
            ],
            { warnings: ['measure_overfull'] },
        );

        expect(reviewBeforePlayReason(cleanWithPickup)).toBeNull();
        expect(reviewBeforePlayReason(longAfterPickup)).toBe(LONG_BAR_REASON);
    });

    it('checks performed order when a printed final bar repeats before another performance', () => {
        const repeatedOverfullEarlier = makeMeasuresScore(
            [
                { n: 1, srcIndex: 0, dTicks: 1920 },
                { n: 2, srcIndex: 1, dTicks: 2400 },
                { n: 2, srcIndex: 1, dTicks: 1920 },
            ],
            { warnings: ['measure_overfull'] },
        );
        const repeatedOverfullOnlyLast = makeMeasuresScore(
            [
                { n: 1, srcIndex: 0, dTicks: 1920 },
                { n: 2, srcIndex: 1, dTicks: 1920 },
                { n: 2, srcIndex: 1, dTicks: 2400 },
            ],
            { warnings: ['measure_overfull'] },
        );

        expect(reviewBeforePlayReason(repeatedOverfullEarlier)).toBe(LONG_BAR_REASON);
        expect(reviewBeforePlayReason(repeatedOverfullOnlyLast)).toBeNull();
    });

    it('keeps the eighth-note tick threshold independent of tempo changes and fermata holds', () => {
        const expressive = {
            defaultBpm: 42,
            tempos: [
                { tick: 0, bpm: 42, src: 'metronome' as const },
                { tick: 1920, bpm: 184, src: 'metronome' as const },
            ],
            holds: [{ tick: 1920, beats: 4 }],
            warnings: ['measure_overfull'],
        };
        const under = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 + 239 }, { dTicks: 1920 }], expressive);
        const at = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 + 240 }, { dTicks: 1920 }], expressive);

        expect(reviewBeforePlayReason(under)).toBeNull();
        expect(reviewBeforePlayReason(at)).toBe(LONG_BAR_REASON);
    });

    it('handles an intentional long implicit opening with measure_overfull or an unrelated warning', () => {
        const longImplicitWithOverfull = makeMeasuresScore(
            [
                { n: 0, dTicks: 2400 },
                { n: 1, dTicks: 1920 },
                { n: 2, dTicks: 1940 },
            ],
            { warnings: ['measure_overfull'] },
        );
        const longImplicitWithUnrelated = makeMeasuresScore(
            [
                { n: 0, dTicks: 2400 },
                { n: 1, dTicks: 1920 },
                { n: 2, dTicks: 1920 },
            ],
            { warnings: ['grace_notes_skipped'] },
        );

        const reason = reviewBeforePlayReason(longImplicitWithOverfull);
        expect(reason).toBe(LONG_BAR_REASON);
        expect(reason).toMatch(/\bmay\b/i);
        expect(reviewBeforePlayReason(longImplicitWithUnrelated)).toBeNull();
    });

    it('keeps final-only, absent warning, isolated short excesses, and clean scores directly playable unless another reason applies', () => {
        const finalOnly = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 }, { dTicks: 2400 }], {
            warnings: ['measure_overfull'],
        });
        const singleBar = makeMeasuresScore([{ dTicks: 2400 }], { warnings: ['measure_overfull'] });
        const absentWarning = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], {
            warnings: [],
        });
        const isolatedShort = makeMeasuresScore([{ dTicks: 2120 }, { dTicks: 2120 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull'],
        });
        const clean = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 1920 }], { warnings: [] });
        const finalOnlyWithExistingReason = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }], {
            warnings: ['measure_overfull', 'measure_geometry_mismatch'],
        });
        const shortWithMeterSuspect = makeMeasuresScore([{ dTicks: 2120 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull', 'meter_suspect'],
        });

        expect(reviewBeforePlayReason(finalOnly)).toBeNull();
        expect(reviewBeforePlayReason(singleBar)).toBeNull();
        expect(reviewBeforePlayReason(absentWarning)).toBeNull();
        expect(reviewBeforePlayReason(isolatedShort)).toBeNull();
        expect(reviewBeforePlayReason(clean)).toBeNull();
        expect(reviewBeforePlayReason(finalOnlyWithExistingReason)).toMatch(/stopped lining up with the page/i);
        expect(reviewBeforePlayReason(shortWithMeterSuspect)).toMatch(/don't match their time signature/i);
    });

    it.each([
        [['measure_overfull', 'repeats_ignored'], /first and second endings/i],
        [['measure_overfull', 'meter_suspect'], /don't match their time signature/i],
        [['measure_overfull', 'check_pickup'], PICKUP_REASON],
        [['measure_geometry_mismatch', 'measure_overfull'], LONG_BAR_REASON],
    ])('preserves warning priority for long-bar scores among %j', (warnings, expected) => {
        const score = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], { warnings });
        const reversed = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], {
            warnings: [...warnings].reverse(),
        });

        expect(reviewBeforePlayReason(score)).toMatch(expected);
        expect(reviewBeforePlayReason(reversed)).toMatch(expected);
    });

    it.each<[string, Parameters<typeof makeMeasuresScore>[0], Partial<ScoreData>, string | null]>([
        ['three excesses of 160', SIX_BARS, {}, CUMULATIVE_BARS_REASON],
        ['479 extra ticks', [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2079 }, { dTicks: 1920 }], {}, null],
        [
            '480 extra ticks',
            [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 1920 }],
            {},
            CUMULATIVE_BARS_REASON,
        ],
        ['two excesses of 200', [{ dTicks: 2120 }, { dTicks: 2120 }, { dTicks: 1920 }, { dTicks: 1920 }], {}, null],
        [
            'a normal bar between long bars',
            [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 1920 }, { dTicks: 2080 }, { dTicks: 1920 }],
            {},
            null,
        ],
        [
            'a short bar between long bars',
            [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 1900 }, { dTicks: 2080 }, { dTicks: 1920 }],
            {},
            null,
        ],
        [
            'a run that needs the final bar',
            [{ dTicks: 1920 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2080 }],
            {},
            null,
        ],
        [
            'a pickup before the run',
            [{ n: 0, dTicks: 480 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 1920 }],
            {},
            CUMULATIVE_BARS_REASON,
        ],
        [
            'a run across a change from 4/4 to 3/4',
            [{ dTicks: 2080 }, { dTicks: 1600 }, { dTicks: 1600 }, { dTicks: 1440 }],
            {
                timeSignatures: [
                    { tick: 0, num: 4, den: 4 },
                    { tick: 2080, num: 3, den: 4 },
                ],
            },
            CUMULATIVE_BARS_REASON,
        ],
        [
            'default 4/4 before a delayed first signature',
            [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 1440 }],
            { timeSignatures: [{ tick: 6240, num: 3, den: 4 }] },
            CUMULATIVE_BARS_REASON,
        ],
        [
            'performed order across a repeat seam',
            [
                { n: 1, srcIndex: 0, dTicks: 2080 },
                { n: 2, srcIndex: 1, dTicks: 2080 },
                { n: 1, srcIndex: 0, dTicks: 2080 },
                { n: 2, srcIndex: 1, dTicks: 1920 },
            ],
            {},
            CUMULATIVE_BARS_REASON,
        ],
        ['no measure_overfull warning', SIX_BARS, { warnings: [] }, null],
        [
            'a single long bar after the run',
            [{ dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2080 }, { dTicks: 2400 }, { dTicks: 1920 }],
            {},
            LONG_BAR_REASON,
        ],
    ])(
        'reviews consecutive overlong nonfinal bars that add a quarter note: %s',
        (_label, bars, overrides, expected) => {
            const score = makeMeasuresScore(bars, { warnings: ['measure_overfull'], ...overrides });
            expect(reviewBeforePlayReason(score)).toBe(expected);
        },
    );

    it.each([
        ['repeats_ignored', /first and second endings/i],
        ['meter_suspect', /don't match their time signature/i],
        ['check_pickup', PICKUP_REASON],
        ['measure_geometry_mismatch', CUMULATIVE_BARS_REASON],
    ])('preserves warning priority for consecutive long bars with %s', (code, expected) => {
        const score = makeMeasuresScore(SIX_BARS, { warnings: ['measure_overfull', code] });
        const reversed = makeMeasuresScore(SIX_BARS, { warnings: [code, 'measure_overfull'] });

        expect(reviewBeforePlayReason(score)).toMatch(expected);
        expect(reviewBeforePlayReason(reversed)).toMatch(expected);
    });

    it('never mutates ScoreData when evaluating review reasons', () => {
        const frozen = deepFreeze(
            makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], {
                warnings: ['measure_overfull'],
            }),
        );
        expect(reviewBeforePlayReason(frozen)).toBe(LONG_BAR_REASON);
    });

    it('blocks Play on long-bar scores, supports keyboard Preview anyway, resets on new analysis, and avoids per-render rescans', async () => {
        let dTicksReads = 0;
        const longScore = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull'],
        });
        const secondBar = longScore.measures[1]!;
        const storedDTicks = secondBar.dTicks;
        Object.defineProperty(secondBar, 'dTicks', {
            configurable: true,
            enumerable: true,
            get: () => {
                dTicksReads += 1;
                return storedDTicks;
            },
        });

        const ready = (score: ScoreData): TransportBarProps['state'] => ({
            kind: 'ready',
            score,
            bpmDefault: 96,
            bpmOverride: null,
            engineVersion: CURRENT_ENGINE,
        });

        const { engine, props, rerender } = renderBar({ state: ready(longScore) });
        expect(dTicksReads).toBe(1);
        expect(screen.getByText(LONG_BAR_REASON)).toBeInTheDocument();

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();

        setStore(() => {
            useViewerStore.getState().setCurrentMeasureIndex(1);
            useViewerStore.getState().setBpm(104);
        });
        expect(dTicksReads).toBe(1);

        await userEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        const preview = screen.getByRole('button', { name: 'Preview anyway' });
        preview.focus();
        await userEvent.keyboard('{Enter}');

        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);

        const nextAnalysis = makeMeasuresScore([{ dTicks: 1920 }, { dTicks: 2400 }, { dTicks: 1920 }], {
            warnings: ['measure_overfull'],
        });
        rerender(<TransportBar {...props} state={ready(nextAnalysis)} />);
        expect(screen.getByRole('button', { name: 'Preview anyway' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('blocks Play for consecutive long bars, supports keyboard Preview anyway, resets on new analysis, and avoids per-render rescans', async () => {
        const score = makeMeasuresScore(SIX_BARS, { warnings: ['measure_overfull'] });
        const reads = score.measures.map(() => 0);
        score.measures.forEach((measure, i) => {
            const { dTicks } = measure;
            Object.defineProperty(measure, 'dTicks', {
                enumerable: true,
                get: () => {
                    reads[i]! += 1;
                    return dTicks;
                },
            });
        });
        const ready = (next: ScoreData): TransportBarProps['state'] => ({
            kind: 'ready',
            score: next,
            bpmDefault: 96,
            bpmOverride: null,
            engineVersion: CURRENT_ENGINE,
        });

        const { engine, props, rerender } = renderBar({ state: ready(score) });
        expect(screen.getByText(CUMULATIVE_BARS_REASON)).toBeInTheDocument();
        expect(reads).toEqual([1, 1, 1, 1, 1, 0]);
        setStore(() => {
            useViewerStore.getState().setCurrentMeasureIndex(1);
            useViewerStore.getState().setBpm(104);
        });
        expect(reads).toEqual([1, 1, 1, 1, 1, 0]);

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();
        await userEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        screen.getByRole('button', { name: 'Preview anyway' }).focus();
        await userEvent.keyboard('{Enter}');
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);

        rerender(
            <TransportBar {...props} state={ready(makeMeasuresScore(SIX_BARS, { warnings: ['measure_overfull'] }))} />,
        );
        expect(screen.getByText(CUMULATIVE_BARS_REASON)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('renders a reason with its approval', async () => {
        const onPreview = vi.fn();
        render(<ReviewBeforePlay reason="The meter is unclear." onPreview={onPreview} />);
        expect(screen.getByRole('status')).toHaveTextContent('The meter is unclear.');
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(onPreview).toHaveBeenCalledTimes(1);
    });

    it('shares the copy for playback warnings', () => {
        expect(WARNING_COPY['audio_context_unavailable']).toBe('Audio could not start. Press Play to try again.');
        expect(WARNING_COPY['samples_unavailable']).toMatch(/piano sounds could not be loaded/i);
        expect(WARNING_COPY['too_many_voices']).toMatch(/some notes were skipped/i);
    });

    it('renders and dismisses the audio context retry warning without blocking Play or altering count-in', async () => {
        const onDismissWarning = vi.fn();
        const { engine, props, rerender } = renderBar({
            warning: 'audio_context_unavailable',
            onDismissWarning,
        });

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('Audio could not start. Press Play to try again.');
        expect(status.textContent).not.toMatch(/NotSupportedError|DOMException|audio_context_unavailable/i);

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();

        await userEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }));
        expect(onDismissWarning).toHaveBeenCalledTimes(1);

        rerender(<TransportBar {...props} warning={null} />);
        expect(screen.queryByText('Audio could not start. Press Play to try again.')).toBeNull();

        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });

        await userEvent.click(screen.getByRole('button', { name: 'Count-in before playing' }));
        await userEvent.click(play);
        expect(engine.play).toHaveBeenLastCalledWith({ countIn: false });
    });

    it('keeps unrelated warnings and review gates intact alongside playback warnings', async () => {
        const onDismissWarning = vi.fn();
        const { engine, props, rerender } = renderBar({
            state: {
                kind: 'ready',
                score: { ...tinyScore, warnings: ['meter_suspect'] },
                bpmDefault: 90,
                bpmOverride: null,
                engineVersion: CURRENT_ENGINE,
            },
            warning: 'audio_context_unavailable',
            onDismissWarning,
        });

        expect(screen.getByText('Audio could not start. Press Play to try again.')).toBeInTheDocument();
        expect(screen.getByText(/don't match their time signature/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        await userEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }));
        expect(onDismissWarning).toHaveBeenCalledTimes(1);

        rerender(<TransportBar {...props} warning={null} />);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });

        rerender(<TransportBar {...props} warning="samples_unavailable" />);
        expect(screen.getByText(/piano sounds could not be loaded/i)).toBeInTheDocument();

        rerender(<TransportBar {...props} warning="too_many_voices" />);
        expect(screen.getByText(/some notes were skipped/i)).toBeInTheDocument();
    });

    it('labels each pass of a repeated bar and leaves other bars plain', () => {
        const label = buildMeasureLabeler(repeated);
        expect([0, 2, 3, 8, 9, 11].map(label)).toEqual(['0 (1st)', '2 (1st)', '3', '8', '0 (2nd)', '2 (2nd)']);
        expect([null, -1, 12].map(label)).toEqual(['–', '–', '–']);
    });

    it('opens a loop of up to four bars that stops at a repeat seam', () => {
        expect(defaultLoopRange(repeated, null)).toEqual({ a: 0, b: 3 });
        expect(defaultLoopRange(repeated, 7)).toEqual({ a: 7, b: 8 });
        expect(defaultLoopRange(repeated, 99)).toEqual({ a: 11, b: 11 });
        expect(defaultLoopRange({ ...tinyScore, measures: [] }, 0)).toBeNull();
    });

    it('keeps a moved loop edge in the score and carries the other edge along', () => {
        expect(clampLoopEdge({ a: 2, b: 4 }, 'a', 6, 8)).toEqual({ a: 6, b: 6 });
        expect(clampLoopEdge({ a: 2, b: 4 }, 'b', 1, 8)).toEqual({ a: 1, b: 1 });
        expect(clampLoopEdge({ a: 2, b: 4 }, 'a', -1, 8)).toEqual({ a: 0, b: 4 });
        expect(clampLoopEdge({ a: 2, b: 4 }, 'b', 99, 8)).toEqual({ a: 2, b: 8 });
    });
});
