import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { CURRENT_ENGINE_GENERATION, saveBpmOverride } from '@/features/playback/scoreAnalysisService';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import type { StudioBarProps } from '@/features/playback/studio/StudioBar';
import { TransportBar } from '@/features/playback/TransportBar';
import { usePlayback } from '@/features/playback/usePlayback';
import type { ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';

vi.mock('@/features/playback/scoreAnalysisService', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    saveBpmOverride: vi.fn(async () => undefined),
}));

const CURRENT_ENGINE = `audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`;
const LONG_BAR_REASON = 'A long bar may put later notes off the beat. Check the rhythm before playing.';
const CUMULATIVE_BARS_REASON = 'Several bars run long in a row. Check the beat before playing.';
const DROPPED_PITCH_REASON = 'Playback skips notes with unreadable pitches. Check the notes against the score.';
const TIE_STOP_COPY = 'Some tied notes may play again instead of staying held. Check them against the score.';
const METER_SUSPECT_COPY = "Some bars don't match their time signature. Rhythms in that section may be off.";

const makeLongBarScore = (overrides: Partial<ScoreData> = {}): ScoreData => ({
    ...tinyScore,
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    measures: [
        { n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0.1, x1: 0.4 },
        { n: 2, tick: 1920, dTicks: 2400, page: 0, sys: 0, x0: 0.4, x1: 0.7 },
        { n: 3, tick: 4320, dTicks: 1920, page: 0, sys: 0, x0: 0.7, x1: 0.9 },
    ],
    totalTicks: 6240,
    warnings: ['measure_overfull'],
    ...overrides,
});

const makeCumulativeBarsScore = (): ScoreData => ({
    ...tinyScore,
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    measures: [
        { n: 1, tick: 0, dTicks: 2080, page: 0, sys: 0, x0: 0.1, x1: 0.2 },
        { n: 2, tick: 2080, dTicks: 2080, page: 0, sys: 0, x0: 0.2, x1: 0.3 },
        { n: 3, tick: 4160, dTicks: 2080, page: 0, sys: 0, x0: 0.3, x1: 0.4 },
        { n: 4, tick: 6240, dTicks: 1920, page: 0, sys: 0, x0: 0.4, x1: 0.5 },
        { n: 5, tick: 8160, dTicks: 1920, page: 0, sys: 0, x0: 0.5, x1: 0.6 },
        { n: 6, tick: 10080, dTicks: 1920, page: 0, sys: 0, x0: 0.6, x1: 0.7 },
    ],
    totalTicks: 12000,
    warnings: ['measure_overfull'],
});

const makeEngine = (positionTicks = 0) =>
    ({
        play: vi.fn(async () => {}),
        pause: vi.fn(),
        stop: vi.fn(),
        seek: vi.fn(),
        getPositionTicks: vi.fn(() => positionTicks),
    }) as unknown as PlaybackEngine;

const renderStudioBar = (overrides: Partial<StudioBarProps> = {}, positionTicks = 0) => {
    const engine = makeEngine(positionTicks);
    const props: StudioBarProps = {
        score: tinyScore,
        tick: positionTicks,
        getEngine: () => engine,
        ...overrides,
    };
    const utils = render(<StudioBar {...props} />);
    return { engine, props, ...utils };
};

const shift = tinyScore.totalTicks;
const repeatedScore: ScoreData = {
    ...tinyScore,
    measures: [
        ...tinyScore.measures.map((m, i) => ({ ...m, srcIndex: i })),
        ...tinyScore.measures.slice(0, 3).map((m, i) => ({ ...m, srcIndex: i, tick: m.tick + shift })),
    ].sort((a, b) => a.tick - b.tick),
    totalTicks: shift * 2,
};

beforeEach(() => {
    act(() => useViewerStore.getState().resetPlayback());
});

afterEach(cleanup);

const setStore = (mutate: () => void) => act(mutate);

describe('StudioBar playback and practice bindings', () => {
    it('binds the seek rail and displays repeat-aware measure numbers', () => {
        const { engine, props, rerender } = renderStudioBar({ tick: 2400 }, 2400);
        const rail = screen.getByRole('slider', { name: 'Seek position' });
        expect(rail).toHaveAttribute('min', '0');
        expect(rail).toHaveAttribute('max', String(tinyScore.totalTicks));
        expect(rail).toHaveValue('2400');
        expect(screen.getByText('m. 2 / 8')).toBeInTheDocument();

        fireEvent.change(rail, { target: { value: '6240' } });
        expect(engine.seek).toHaveBeenCalledWith(6240);

        rerender(<StudioBar {...props} score={repeatedScore} tick={shift} />);
        expect(screen.getByText('m. 0 (2nd) / 2')).toBeInTheDocument();
    });

    it('clamps out-of-range ticks on the seek rail and respects store currentMeasureIndex', () => {
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(5));
        renderStudioBar({ tick: tinyScore.totalTicks + 500 });
        expect(screen.getByRole('slider', { name: 'Seek position' })).toHaveValue(String(tinyScore.totalTicks));
        expect(screen.getByText('m. 5 / 8')).toBeInTheDocument();
    });

    it('wires rewind, previous, Play/Pause toggle, next, and loop controls to the engine and store', async () => {
        const { engine } = renderStudioBar({}, 2400);

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toHaveAttribute('aria-pressed', 'false');
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });

        setStore(() => useViewerStore.getState().setPlaybackStatus('playing'));
        const pause = screen.getByRole('button', { name: 'Pause' });
        expect(pause).toHaveAttribute('aria-pressed', 'true');
        await userEvent.click(pause);
        expect(engine.pause).toHaveBeenCalledTimes(1);

        setStore(() => useViewerStore.getState().setPlaybackStatus('paused'));
        await userEvent.click(screen.getByRole('button', { name: 'Rewind to start' }));
        expect(engine.stop).toHaveBeenCalledTimes(1);

        await userEvent.click(screen.getByRole('button', { name: 'Previous measure' }));
        expect(engine.seek).toHaveBeenCalledWith(480);

        await userEvent.click(screen.getByRole('button', { name: 'Next measure' }));
        expect(engine.seek).toHaveBeenCalledWith(4320);

        setStore(() => useViewerStore.getState().setPlaybackStatus('loading'));
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('toggles loops and adjusts loop edges without crossing', async () => {
        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(2));
        renderStudioBar();

        const loopToggle = screen.getByRole('button', { name: 'Loop a few bars' });
        expect(loopToggle).toHaveAttribute('aria-pressed', 'false');
        await userEvent.click(loopToggle);
        expect(useViewerStore.getState().loopRange).toEqual({ a: 2, b: 5 });
        expect(screen.getByRole('button', { name: 'Stop looping' })).toHaveAttribute('aria-pressed', 'true');

        await userEvent.click(screen.getByRole('button', { name: 'Move loop end forward one bar' }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 2, b: 6 });

        await userEvent.click(screen.getByRole('button', { name: 'Move loop start back one bar' }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 1, b: 6 });

        setStore(() => useViewerStore.getState().setCurrentMeasureIndex(4));
        await userEvent.click(screen.getByRole('button', { name: 'Start here' }));
        expect(useViewerStore.getState().loopRange).toEqual({ a: 4, b: 6 });

        await userEvent.click(screen.getByRole('button', { name: 'Turn off the loop' }));
        expect(useViewerStore.getState().loopRange).toBeNull();
    });

    it('binds LH and RH mute toggles and volume sliders, disabling LH on single-staff scores', async () => {
        renderStudioBar();

        const muteLH = screen.getByRole('button', { name: 'Mute left hand' });
        const muteRH = screen.getByRole('button', { name: 'Mute right hand' });
        const volLH = screen.getByRole('slider', { name: 'Left hand volume' });
        const volRH = screen.getByRole('slider', { name: 'Right hand volume' });

        expect(volLH).toBeEnabled();
        expect(volRH).toBeEnabled();

        fireEvent.change(volLH, { target: { value: '65' } });
        fireEvent.change(volRH, { target: { value: '80' } });
        expect(useViewerStore.getState().volLH).toBeCloseTo(0.65);
        expect(useViewerStore.getState().volRH).toBeCloseTo(0.8);

        await userEvent.click(muteLH);
        expect(useViewerStore.getState().muteLH).toBe(true);
        expect(muteLH).toHaveAttribute('aria-pressed', 'true');
        expect(volLH).toBeDisabled();

        await userEvent.click(muteRH);
        expect(useViewerStore.getState().muteRH).toBe(true);
        expect(volRH).toBeDisabled();

        cleanup();
        const rhOnly: ScoreData = { ...tinyScore, notes: tinyScore.notes.filter((note) => note.h === 0) };
        renderStudioBar({ score: rhOnly });
        expect(screen.getByRole('button', { name: 'Mute left hand' })).toBeDisabled();
        expect(screen.getByRole('slider', { name: 'Left hand volume' })).toBeDisabled();
    });

    it('binds tempo steppers, typed BPM, compound/inferred cues, count-in, and metronome click', async () => {
        setStore(() => useViewerStore.getState().initBpm(96, 'inferred'));
        const { engine } = renderStudioBar({
            score: {
                ...tinyScore,
                timeSignatures: [{ tick: 0, num: 6, den: 8 }],
                tempos: [{ tick: 0, bpm: 96, src: 'word' }],
            },
        });

        expect(screen.getByText('(♩· = 64)')).toBeInTheDocument();
        expect(screen.getByText('est. from marking')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: 'Faster' }));
        expect(useViewerStore.getState().bpm).toBe(97);
        expect(screen.queryByText('est. from marking')).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'Slower' }));
        expect(useViewerStore.getState().bpm).toBe(96);

        const bpmField = screen.getByRole('textbox', { name: 'Tempo in beats per minute' });
        await userEvent.clear(bpmField);
        await userEvent.type(bpmField, '132{Enter}');
        expect(useViewerStore.getState().bpm).toBe(132);

        fireEvent.keyDown(bpmField, { key: 'ArrowUp' });
        expect(useViewerStore.getState().bpm).toBe(133);
        fireEvent.keyDown(bpmField, { key: 'ArrowDown' });
        expect(useViewerStore.getState().bpm).toBe(132);

        const countIn = screen.getByRole('button', { name: 'Count-in before playing' });
        expect(countIn).toHaveAttribute('aria-pressed', 'true');
        await userEvent.click(countIn);
        expect(useViewerStore.getState().countInOn).toBe(false);
        expect(countIn).toHaveAttribute('aria-pressed', 'false');

        const click = screen.getByRole('button', { name: 'Metronome' });
        expect(click).toHaveAttribute('aria-pressed', 'false');
        await userEvent.click(click);
        expect(useViewerStore.getState().metronomeOn).toBe(true);
        expect(click).toHaveAttribute('aria-pressed', 'true');

        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledWith({ countIn: false });
    });

    describe('typed tempo drafts', () => {
        const originalSetBpm = useViewerStore.getState().setBpm;
        const setBpm = vi.fn(originalSetBpm);
        const closeStudio = vi.fn();
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
                closeStudio();
            }
        };

        const pressEscape = (target: HTMLElement) => {
            const event = createEvent.keyDown(target, { key: 'Escape' });
            fireEvent(target, event);
            return event;
        };

        const focusTempoAt96 = async () => {
            setStore(() => useViewerStore.getState().initBpm(96, null));
            renderStudioBar();
            await userEvent.click(tempoField());
            expect(tempoField()).toHaveFocus();
        };

        const typeDraft = async (text: string) => {
            await userEvent.clear(tempoField());
            await userEvent.type(tempoField(), text);
            expect(tempoField()).toHaveValue(text);
            expect(setBpm).not.toHaveBeenCalled();
        };

        beforeEach(() => {
            setBpm.mockClear();
            closeStudio.mockClear();
            setStore(() => useViewerStore.setState({ setBpm }));
            window.addEventListener('keydown', closeOnEscape);
        });
        afterEach(() => {
            window.removeEventListener('keydown', closeOnEscape);
            setStore(() => useViewerStore.setState({ setBpm: originalSetBpm }));
        });

        it('cancels the draft on Escape without closing Studio, then lets the next Escape close it', async () => {
            await focusTempoAt96();
            await typeDraft('8');

            expect(pressEscape(tempoField()).defaultPrevented).toBe(true);
            expect(closeStudio).not.toHaveBeenCalled();
            expect(tempoField()).toHaveValue('96');
            expect(tempoField()).not.toHaveFocus();
            expect(setBpm).not.toHaveBeenCalled();
            expect(useViewerStore.getState().bpm).toBe(96);

            expect(pressEscape(document.body).defaultPrevented).toBe(false);
            expect(closeStudio).toHaveBeenCalledOnce();
        });

        it('leaves Escape to Studio when the tempo is focused without a draft', async () => {
            await focusTempoAt96();
            expect(pressEscape(tempoField()).defaultPrevented).toBe(false);
            expect(closeStudio).toHaveBeenCalledOnce();
        });

        it.each([
            ['Enter', () => userEvent.keyboard('{Enter}')],
            ['blur', () => userEvent.tab()],
        ])('commits a draft typed after a cancelled one on %s', async (_name, commit) => {
            await focusTempoAt96();
            await typeDraft('8');
            pressEscape(tempoField());

            await userEvent.click(tempoField());
            await typeDraft('112');
            await commit();
            expect(setBpm).toHaveBeenCalledExactlyOnceWith(112);
            expect(tempoField()).toHaveValue('112');
        });

        it.each([
            ['ArrowUp', 97],
            ['ArrowDown', 95],
        ])('steps from the current tempo and clears the draft on %s', async (key, stepped) => {
            await focusTempoAt96();
            await typeDraft('8');
            await userEvent.keyboard(`{${key}}`);
            expect(setBpm).toHaveBeenCalledExactlyOnceWith(stepped);
            expect(tempoField()).toHaveValue(String(stepped));
            expect(pressEscape(tempoField()).defaultPrevented).toBe(false);
        });
    });

    it('persists changes made in StudioBar when returning to TransportBar', async () => {
        setStore(() => {
            useViewerStore.getState().setBpm(96);
            useViewerStore.getState().setCurrentMeasureIndex(2);
        });
        const { engine, unmount } = renderStudioBar();

        await userEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
        fireEvent.change(screen.getByRole('slider', { name: 'Right hand volume' }), { target: { value: '75' } });
        const bpmField = screen.getByRole('textbox', { name: 'Tempo in beats per minute' });
        await userEvent.clear(bpmField);
        await userEvent.type(bpmField, '112{Enter}');
        await userEvent.click(screen.getByRole('button', { name: 'Count-in before playing' }));
        await userEvent.click(screen.getByRole('button', { name: 'Metronome' }));
        await userEvent.click(screen.getByRole('button', { name: 'Loop a few bars' }));

        unmount();

        render(
            <TransportBar
                state={{
                    kind: 'ready',
                    score: tinyScore,
                    bpmDefault: 96,
                    bpmOverride: null,
                    engineVersion: CURRENT_ENGINE,
                }}
                role="owner"
                onGenerate={vi.fn()}
                getEngine={() => engine}
                pageCount={2}
                warning={null}
                onDismissWarning={vi.fn()}
            />,
        );

        expect(screen.getByRole('button', { name: 'Mute left hand' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: /right hand volume/i })).toHaveValue('75');
        expect(screen.getByRole('textbox', { name: /tempo in beats per minute/i })).toHaveValue('112');
        expect(screen.getByRole('button', { name: 'Count-in before playing' })).toHaveAttribute(
            'aria-pressed',
            'false',
        );
        expect(screen.getByRole('button', { name: 'Metronome' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Stop looping' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('renders and dismisses transient playback warnings', async () => {
        const onDismissWarning = vi.fn();
        const { engine, props, rerender } = renderStudioBar({ warning: 'samples_unavailable', onDismissWarning });

        expect(screen.getByRole('status')).toHaveTextContent(/piano sounds could not be loaded/i);
        await userEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }));
        expect(onDismissWarning).toHaveBeenCalledTimes(1);

        rerender(<StudioBar {...props} warning="too_many_voices" />);
        expect(screen.getByRole('status')).toHaveTextContent(/some notes were skipped/i);

        rerender(<StudioBar {...props} warning="audio_context_unavailable" />);
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('Audio could not start. Press Play to try again.');
        expect(status.textContent).not.toMatch(/NotSupportedError|DOMException|audio_context_unavailable/i);

        const dismiss = screen.getByRole('button', { name: 'Dismiss warning' });
        expect(dismiss.className).toContain('shrink-0');
        expect(screen.getByRole('group', { name: 'Playback controls' }).className).toContain('order-1');
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();

        await userEvent.click(dismiss);
        expect(onDismissWarning).toHaveBeenCalledTimes(2);

        rerender(<StudioBar {...props} warning={null} />);
        expect(screen.queryByRole('status')).toBeNull();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });

        await userEvent.click(screen.getByRole('button', { name: 'Count-in before playing' }));
        await userEvent.click(play);
        expect(engine.play).toHaveBeenLastCalledWith({ countIn: false });
    });

    it('keeps review gating intact when dismissing the audio context warning in Studio', async () => {
        const onDismissWarning = vi.fn();
        const { engine, props, rerender } = renderStudioBar({
            score: { ...tinyScore, warnings: ['meter_suspect'] },
            warning: 'audio_context_unavailable',
            onDismissWarning,
        });

        expect(screen.getByText('Audio could not start. Press Play to try again.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        await userEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }));
        expect(onDismissWarning).toHaveBeenCalledTimes(1);

        rerender(<StudioBar {...props} warning={null} />);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledWith({ countIn: true });
    });

    it('groups transport, hand levels, and practice controls with mobile-first stacking order', () => {
        renderStudioBar();
        const transport = screen.getByRole('group', { name: 'Playback controls' });
        const hands = screen.getByRole('group', { name: 'Hand levels' });
        const practice = screen.getByRole('group', { name: 'Tempo and practice controls' });

        expect(transport.className).toContain('order-1');
        expect(hands.className).toContain('order-2');
        expect(practice.className).toContain('order-3');
    });
});

describe('StudioBar while paused ahead of the stored bar', () => {
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    const loopRange = () => useViewerStore.getState().loopRange;
    const pauseAt = (storedIndex: number, overrides: Partial<StudioBarProps>) => {
        setStore(() => {
            useViewerStore.getState().setPlaybackStatus('paused');
            useViewerStore.getState().setCurrentMeasureIndex(storedIndex);
        });
        return renderStudioBar(overrides);
    };
    const startHereFrom = (range: { a: number; b: number }) => {
        setStore(() => useViewerStore.getState().setLoopRange(range));
        press('Start here');
        return loopRange();
    };

    afterEach(() => vi.restoreAllMocks());

    it.each([shift, shift + 0.25])(
        'loops from the second-pass pickup at tick %s before and after the stored bar catches up',
        (tick) => {
            const { engine, props, rerender } = pauseAt(8, { score: repeatedScore, tick });
            const scheduled = [
                vi.spyOn(window, 'requestAnimationFrame'),
                vi.spyOn(globalThis, 'setTimeout'),
                vi.spyOn(globalThis, 'setInterval'),
            ];
            expect(screen.getByText('m. 0 (2nd) / 2')).toBeInTheDocument();

            press('Loop a few bars');
            expect(loopRange()).toEqual({ a: 9, b: 11 });

            setStore(() => useViewerStore.getState().setCurrentMeasureIndex(9));
            rerender(<StudioBar {...props} />);
            expect(loopRange()).toEqual({ a: 9, b: 11 });
            expect(screen.getByText('m. 0 (2nd) / 2')).toBeInTheDocument();

            for (const call of [...scheduled, ...Object.values(engine)]) {
                expect(call).not.toHaveBeenCalled();
            }
        },
    );

    it.each([shift, shift + 0.25])('starts an existing loop at the second-pass pickup at tick %s', (tick) => {
        pauseAt(8, { score: repeatedScore, tick });
        expect(startHereFrom({ a: 0, b: 11 })).toEqual({ a: 9, b: 11 });
    });

    it('keeps the fractional tick just before the seam in the prior bar', () => {
        pauseAt(8, { score: repeatedScore, tick: shift - 0.25 });
        expect(screen.getByText('m. 8 / 2')).toBeInTheDocument();
        press('Loop a few bars');
        expect(loopRange()).toEqual({ a: 8, b: 8 });
        expect(startHereFrom({ a: 0, b: 11 })).toEqual({ a: 8, b: 11 });
    });

    it.each([
        { move: 'an ordinary forward crossing', stored: 1, tick: 2400.25, bar: 2, end: 5 },
        { move: 'a backwards jump', stored: 5, tick: 1000, bar: 1, end: 4 },
        { move: 'the same bar', stored: 3, tick: 5000, bar: 3, end: 6 },
        { move: 'a position past the last bar', stored: 2, tick: tinyScore.totalTicks + 500, bar: 8, end: 8 },
    ])('follows the held tick after $move', ({ stored, tick, bar, end }) => {
        pauseAt(stored, { tick });
        expect(screen.getByText(`m. ${bar} / 8`)).toBeInTheDocument();
        press('Loop a few bars');
        expect(loopRange()).toEqual({ a: bar, b: end });
        expect(startHereFrom({ a: 0, b: 8 })).toEqual({ a: bar, b: 8 });
    });

    it('shows no bar and makes no loop on an empty score', () => {
        setStore(() => useViewerStore.getState().setPlaybackStatus('paused'));
        renderStudioBar({ score: { ...tinyScore, measures: [] } });
        expect(screen.getByText('m. – / –')).toBeInTheDocument();
        press('Loop a few bars');
        expect(loopRange()).toBeNull();
    });

    it.each(['idle', 'loading', 'counting', 'playing', 'ended'] as const)(
        'keeps the stored bar ahead of the tick while %s',
        (status) => {
            pauseAt(5, { tick: 2400 });
            setStore(() => useViewerStore.getState().setPlaybackStatus(status));
            expect(screen.getByText('m. 5 / 8')).toBeInTheDocument();
            press('Loop a few bars');
            expect(loopRange()).toEqual({ a: 5, b: 8 });
        },
    );
});

describe('StudioBar review-before-play gate', () => {
    const scoreWithWarnings = (warnings: string[]): ScoreData => ({ ...tinyScore, warnings });

    it.each([
        ['meter_suspect', /don't match their time signature/i],
        ['check_pickup', /pickup/i],
        ['repeats_ignored', /first and second endings/i],
        ['measure_geometry_mismatch', /stopped lining up with the page/i],
        ['missing_duration', /skips notes with unreadable lengths/i],
        [
            'uncertain_timed_note',
            /some pitches or note lengths were unclear\. check the notes and rhythm against the score\./i,
        ],
        ['dropped_pitch', DROPPED_PITCH_REASON],
    ])('renders ReviewBeforePlay, disables Play, and guards engine.play() for %s', async (code, reasonPattern) => {
        const { engine } = renderStudioBar({ score: scoreWithWarnings([code]) });

        expect(screen.getByText(/playback waits until you choose to preview it/i)).toBeInTheDocument();
        expect(screen.getByText(reasonPattern)).toBeInTheDocument();

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();

        await userEvent.click(play);
        fireEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();

        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it('supports controlled review approval from the parent', async () => {
        const onApproveReview = vi.fn();
        const { engine, props, rerender } = renderStudioBar({
            score: scoreWithWarnings(['meter_suspect']),
            reviewApproved: false,
            onApproveReview,
        });

        await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
        expect(onApproveReview).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        rerender(<StudioBar {...props} reviewApproved />);
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(engine.play).toHaveBeenCalledTimes(1);

        rerender(<StudioBar {...props} reviewApproved={false} />);
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('resets uncontrolled review approval when score identity changes', async () => {
        const { props, rerender } = renderStudioBar({ score: scoreWithWarnings(['meter_suspect']) });

        await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        rerender(<StudioBar {...props} score={scoreWithWarnings(['meter_suspect'])} />);
        expect(screen.getByRole('button', { name: 'Preview anyway' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it.each(['missing_duration', 'uncertain_timed_note', 'dropped_pitch'])(
        'previews a %s score from the keyboard and asks again for a different score',
        async (code) => {
            const { props, rerender } = renderStudioBar({ score: scoreWithWarnings([code]) });

            screen.getByRole('button', { name: 'Preview anyway' }).focus();
            await userEvent.keyboard(' ');
            expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

            rerender(<StudioBar {...props} score={scoreWithWarnings([code])} />);
            expect(screen.getByRole('button', { name: 'Preview anyway' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
        },
    );

    it.each([
        ['clean analysis', []],
        ['informational repeats_unrolled only', ['repeats_unrolled']],
    ])('allows immediate playback for %s', async (_label, warnings) => {
        const { engine } = renderStudioBar({ score: scoreWithWarnings(warnings) });
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it('blocks Play for long-bar measure_overfull, supports keyboard Preview anyway, and keeps final-only playable', async () => {
        const { engine, props, rerender } = renderStudioBar({ score: makeLongBarScore() });

        expect(screen.getByText(LONG_BAR_REASON)).toBeInTheDocument();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();

        await userEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        const preview = screen.getByRole('button', { name: 'Preview anyway' });
        preview.focus();
        await userEvent.keyboard(' ');

        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);

        rerender(<StudioBar {...props} score={makeLongBarScore()} />);
        expect(screen.getByRole('button', { name: 'Preview anyway' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

        const finalOnly = makeLongBarScore({
            measures: [
                { n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0.1, x1: 0.5 },
                { n: 2, tick: 1920, dTicks: 2400, page: 0, sys: 0, x0: 0.5, x1: 0.9 },
            ],
            totalTicks: 4320,
        });
        rerender(<StudioBar {...props} score={finalOnly} />);
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    });

    it('uses 4/4 before a delayed meter signature when gating Play', () => {
        const finalOnlyDelayed34 = makeLongBarScore({
            timeSignatures: [{ tick: 1920, num: 3, den: 4 }],
            measures: [
                { n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0.1, x1: 0.5 },
                { n: 2, tick: 1920, dTicks: 1680, page: 0, sys: 0, x0: 0.5, x1: 0.9 },
            ],
            totalTicks: 3600,
        });
        const openingLongBeforeDelayed64 = makeLongBarScore({
            timeSignatures: [{ tick: 2160, num: 6, den: 4 }],
            measures: [
                { n: 1, tick: 0, dTicks: 2160, page: 0, sys: 0, x0: 0.1, x1: 0.5 },
                { n: 2, tick: 2160, dTicks: 2880, page: 0, sys: 0, x0: 0.5, x1: 0.9 },
            ],
            totalTicks: 5040,
        });

        const { props, rerender } = renderStudioBar({ score: finalOnlyDelayed34 });
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        rerender(<StudioBar {...props} score={openingLongBeforeDelayed64} />);
        expect(screen.getByText(LONG_BAR_REASON)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it('blocks Play for consecutive long bars, supports keyboard Preview anyway, and resets on a new analysis', async () => {
        const { engine, props, rerender } = renderStudioBar({ score: makeCumulativeBarsScore() });

        expect(screen.getByText(CUMULATIVE_BARS_REASON)).toBeInTheDocument();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();
        await userEvent.click(play);
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.keyDown(play, { key: ' ' });
        expect(engine.play).not.toHaveBeenCalled();

        screen.getByRole('button', { name: 'Preview anyway' }).focus();
        await userEvent.keyboard(' ');
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();
        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);

        rerender(<StudioBar {...props} score={makeCumulativeBarsScore()} />);
        expect(screen.getByText(CUMULATIVE_BARS_REASON)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    });

    it.each([
        ['long-bar', makeLongBarScore, LONG_BAR_REASON],
        ['consecutive-bar', makeCumulativeBarsScore, CUMULATIVE_BARS_REASON],
        ['dropped-pitch', () => scoreWithWarnings(['dropped_pitch']), DROPPED_PITCH_REASON],
    ])(
        'shares %s review consent between Studio and Practice and resets on a new analysis',
        async (_label, makeScore, reason) => {
            const engine = makeEngine();
            const firstScore = makeScore();
            const secondScore = makeScore();

            const Harness = () => {
                const [score, setScore] = useState(firstScore);
                const [studioOpen, setStudioOpen] = useState(false);
                const [approvedScore, setApprovedScore] = useState<ScoreData | null>(null);
                const reviewApproved = approvedScore === score;

                return (
                    <div>
                        <button type="button" onClick={() => setScore(secondScore)}>
                            Replace analysis
                        </button>
                        {studioOpen ? (
                            <>
                                <button type="button" onClick={() => setStudioOpen(false)}>
                                    Back to score
                                </button>
                                <StudioBar
                                    score={score}
                                    tick={0}
                                    getEngine={() => engine}
                                    reviewApproved={reviewApproved}
                                    onApproveReview={() => setApprovedScore(score)}
                                />
                            </>
                        ) : (
                            <TransportBar
                                state={{
                                    kind: 'ready',
                                    score,
                                    bpmDefault: 96,
                                    bpmOverride: null,
                                    engineVersion: CURRENT_ENGINE,
                                }}
                                role="owner"
                                onGenerate={vi.fn()}
                                getEngine={() => engine}
                                pageCount={1}
                                warning={null}
                                onDismissWarning={vi.fn()}
                                reviewApproved={reviewApproved}
                                onApproveReview={() => setApprovedScore(score)}
                                onOpenStudio={() => setStudioOpen(true)}
                            />
                        )}
                    </div>
                );
            };

            render(<Harness />);

            expect(screen.getByText(reason)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

            await userEvent.click(screen.getByRole('button', { name: 'Studio' }));
            expect(screen.getByText(reason)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

            await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
            expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

            await userEvent.click(screen.getByRole('button', { name: 'Back to score' }));
            expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
            const practicePlay = screen.getByRole('button', { name: 'Play' });
            expect(practicePlay).toBeEnabled();
            await userEvent.click(practicePlay);
            expect(engine.play).toHaveBeenCalledTimes(1);

            await userEvent.click(screen.getByRole('button', { name: 'Replace analysis' }));
            expect(screen.getByText(reason)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

            await userEvent.click(screen.getByRole('button', { name: 'Preview anyway' }));
            await userEvent.click(screen.getByRole('button', { name: 'Studio' }));
            expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
            expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
        },
    );

    it('memoizes long-bar review evaluation across per-frame tick updates and recomputes on a new score', () => {
        const makeTrackedScore = () => {
            let reads = 0;
            const score = makeLongBarScore();
            const secondBar = score.measures[1]!;
            const value = secondBar.dTicks;
            Object.defineProperty(secondBar, 'dTicks', {
                configurable: true,
                enumerable: true,
                get: () => {
                    reads += 1;
                    return value;
                },
            });
            return { score, getReads: () => reads };
        };

        const first = makeTrackedScore();
        const { props, rerender } = renderStudioBar({ score: first.score, tick: 0 });
        expect(first.getReads()).toBe(1);

        for (const frameTick of [120, 240, 480, 960, 1440]) {
            rerender(<StudioBar {...props} score={first.score} tick={frameTick} />);
        }
        expect(first.getReads()).toBe(1);

        const second = makeTrackedScore();
        rerender(<StudioBar {...props} score={second.score} tick={0} />);
        expect(first.getReads()).toBe(1);
        expect(second.getReads()).toBe(1);
    });
});

describe('StudioBar score warnings disclosure', () => {
    it('discloses check_tie_stop collapsed by default and expands to exact copy while Play stays enabled', async () => {
        const { engine } = renderStudioBar({ score: { ...tinyScore, warnings: ['check_tie_stop'] } });

        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeEnabled();

        const toggle = screen.getByRole('button', { name: '1 thing to know about this play-along' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(TIE_STOP_COPY)).toBeNull();

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(
            within(screen.getByRole('list'))
                .getAllByRole('listitem')
                .map((li) => li.textContent),
        ).toEqual([TIE_STOP_COPY]);
        expect(play).toBeEnabled();

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(TIE_STOP_COPY)).toBeNull();

        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });

    it('renders plural disclosure copy for multiple non-blocking warnings', async () => {
        renderStudioBar({ score: { ...tinyScore, warnings: ['repeats_unrolled', 'grace_notes_skipped'] } });

        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

        const toggle = screen.getByRole('button', { name: '2 things to know about this play-along' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');

        await userEvent.click(toggle);
        expect(
            within(screen.getByRole('list'))
                .getAllByRole('listitem')
                .map((li) => li.textContent),
        ).toEqual([
            'Repeats and endings are played as written, so bar numbers go back on each repeat.',
            'Some grace notes had nothing to attach to and were left out.',
        ]);
    });

    it('renders no ScoreWarnings disclosure when warnings is empty', () => {
        renderStudioBar({ score: { ...tinyScore, warnings: [] } });

        expect(screen.queryByRole('button', { name: /things? to know about this play-along/i })).toBeNull();
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('keeps ScoreWarnings collapsed below ReviewBeforePlay before and after Preview anyway', async () => {
        const { engine } = renderStudioBar({ score: { ...tinyScore, warnings: ['meter_suspect'] } });

        const play = screen.getByRole('button', { name: 'Play' });
        expect(play).toBeDisabled();

        const preview = screen.getByRole('button', { name: 'Preview anyway' });
        const toggle = screen.getByRole('button', { name: '1 thing to know about this play-along' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(preview.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        await userEvent.click(preview);
        expect(screen.queryByRole('button', { name: 'Preview anyway' })).toBeNull();
        expect(play).toBeEnabled();
        expect(toggle).toHaveAttribute('aria-expanded', 'false');

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(within(screen.getByRole('list')).getByText(METER_SUSPECT_COPY)).toBeInTheDocument();

        await userEvent.click(play);
        expect(engine.play).toHaveBeenCalledTimes(1);
    });
});

type ReadyState = Extract<ScoreAnalysisState, { kind: 'ready' }>;

const noTempo: ScoreData = { ...tinyScore, defaultBpm: null, tempos: undefined };
const wordTempo: ScoreData = { ...tinyScore, defaultBpm: 100, tempos: [{ tick: 0, bpm: 100, src: 'word' }] };
const explicitTempo: ScoreData = { ...tinyScore, defaultBpm: 100, tempos: [{ tick: 0, bpm: 100, src: 'metronome' }] };
const WORD_ESTIMATE: Partial<ReadyState> = { score: wordTempo, bpmDefault: 100 };

const CUES = {
    default: { label: 'App default', description: 'No starting tempo detected. Using the app default.' },
    inferred: {
        label: 'est. from marking',
        description: 'Estimated from the tempo marking, which prints no number.',
    },
};

const openScore = (changes: Partial<ReadyState> = {}) => {
    const stateWith = (over: Partial<ReadyState>): ReadyState => ({
        kind: 'ready',
        score: noTempo,
        bpmDefault: null,
        bpmOverride: null,
        engineVersion: CURRENT_ENGINE,
        ...over,
    });
    let engine: PlaybackEngine | null = null;
    const Viewer = ({ docId, state, studio }: { docId: string; state: ReadyState; studio: boolean }) => {
        const playback = usePlayback(docId, state);
        const getEngine = () => (engine = playback.getEngine());
        return studio ? (
            <StudioBar score={state.score} tick={0} getEngine={getEngine} />
        ) : (
            <TransportBar
                state={state}
                role="owner"
                onGenerate={vi.fn()}
                getEngine={getEngine}
                pageCount={2}
                warning={null}
                onDismissWarning={vi.fn()}
            />
        );
    };
    const state = stateWith(changes);
    const { rerender, unmount } = render(<Viewer docId="doc-a" state={state} studio />);
    return {
        unmount,
        engineBpm: () => {
            press('Rewind to start');
            return engine?.getBpm();
        },
        showPractice: () => rerender(<Viewer docId="doc-a" state={state} studio={false} />),
        showStudio: () => rerender(<Viewer docId="doc-a" state={state} studio />),
        switchTo: (docId: string, next: Partial<ReadyState>) =>
            rerender(<Viewer docId={docId} state={stateWith(next)} studio />),
    };
};

const tempoField = () => screen.getByRole('textbox', { name: 'Tempo in beats per minute' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

const expectCue = (cue: keyof typeof CUES | null) => {
    for (const [name, { label }] of Object.entries(CUES)) {
        expect(screen.queryAllByText(label)).toHaveLength(name === cue ? 1 : 0);
    }
    if (cue) {
        expect(tempoField()).toHaveAccessibleDescription(CUES[cue].description);
    } else {
        expect(tempoField()).not.toHaveAttribute('aria-describedby');
    }
};

describe('starting tempo cue in Studio', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.mocked(saveBpmOverride).mockClear();
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it.each<[string, Partial<ReadyState>, keyof typeof CUES | null]>([
        ['an explicit 100', { score: explicitTempo, bpmDefault: 100 }, null],
        ['a saved 100', { bpmOverride: 100 }, null],
        ['a saved 100 over a word estimate', { ...WORD_ESTIMATE, bpmOverride: 100 }, null],
        ['a word estimate of 100', WORD_ESTIMATE, 'inferred'],
        ['the fallback 100', {}, 'default'],
        [
            'a missing column with a score default',
            { score: { ...noTempo, defaultBpm: 100 }, bpmDefault: undefined },
            null,
        ],
        [
            'a missing column with a tick-zero map',
            { score: { ...wordTempo, defaultBpm: null }, bpmDefault: undefined },
            null,
        ],
        [
            'a missing column with later-only changes',
            { score: { ...noTempo, tempos: [{ tick: 480, bpm: 80, src: 'metronome' }] }, bpmDefault: undefined },
            'default',
        ],
    ])('tells %s from its origin, not its number', (_name, changes, cue) => {
        const { engineBpm } = openScore(changes);
        expect(tempoField()).toHaveValue('100');
        expectCue(cue);
        expect(engineBpm()).toBe(100);
        vi.advanceTimersByTime(1000);
        expect(saveBpmOverride).not.toHaveBeenCalled();
    });

    it.each<[string, Partial<ReadyState>]>([
        ['the fallback', {}],
        ['a word estimate', WORD_ESTIMATE],
    ])('drops the cue in both bars once Faster then Slower returns to %s', (_name, changes) => {
        const { engineBpm, showPractice, showStudio } = openScore(changes);
        press('Faster');
        expectCue(null);
        expect(engineBpm()).toBe(101);
        press('Slower');
        expect(tempoField()).toHaveValue('100');
        expectCue(null);
        expect(engineBpm()).toBe(100);

        showPractice();
        expectCue(null);
        showStudio();
        expectCue(null);

        vi.advanceTimersByTime(499);
        expect(saveBpmOverride).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(saveBpmOverride).toHaveBeenCalledExactlyOnceWith('doc-a', 100);
    });

    it.each<[keyof typeof CUES, Partial<ReadyState>]>([
        ['default', {}],
        ['inferred', WORD_ESTIMATE],
    ])('says the same about an untouched %s cue in Studio and Practice', (cue, changes) => {
        const title = () => tempoField().closest('[title]')?.getAttribute('title');
        const { showPractice, showStudio } = openScore(changes);
        expectCue(cue);
        const studioTitle = title();
        showPractice();
        expectCue(cue);
        expect(title()).toBe(studioTitle);
        showStudio();
        expectCue(cue);
    });

    it('holds the space of a cleared cue so a second press still lands on Faster', () => {
        const heldLabel = () => document.querySelector('[data-held-cue]')?.getAttribute('data-held-cue');
        const { showPractice, showStudio } = openScore();
        expect(heldLabel()).toBeUndefined();
        press('Faster');
        expectCue(null);
        expect(heldLabel()).toBe('App default');

        showPractice();
        showStudio();
        expect(heldLabel()).toBeUndefined();
    });

    it('shows no cue when a score reopens with a saved 100', () => {
        openScore().unmount();
        openScore({ bpmOverride: 100 });
        expect(tempoField()).toHaveValue('100');
        expectCue(null);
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
            expectCue(null);
        }
        fireEvent.blur(tempoField());
        expect(tempoField()).toHaveValue('100');
        expectCue('default');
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
        expectCue(null);
        expect(engineBpm()).toBe(100);
        fireEvent.blur(tempoField());
        expect(tempoField()).toHaveValue(String(committed));
        expectCue(null);
        expect(engineBpm()).toBe(committed);
        vi.advanceTimersByTime(500);
        expect(saveBpmOverride).toHaveBeenCalledExactlyOnceWith('doc-a', committed);
    });

    it('gives each document its own cue', () => {
        const { switchTo } = openScore();
        expectCue('default');
        switchTo('doc-b', WORD_ESTIMATE);
        expectCue('inferred');
        switchTo('doc-c', { score: explicitTempo, bpmDefault: 100 });
        expectCue(null);
        switchTo('doc-d', {});
        expectCue('default');
    });

    it('shows the cue beside the compound beat, which stays while typing', () => {
        openScore({ score: { ...noTempo, timeSignatures: [{ tick: 0, num: 6, den: 8 }] } });
        expect(screen.getByText('(♩· = 67)')).toBeInTheDocument();
        expectCue('default');
        fireEvent.change(tempoField(), { target: { value: '9' } });
        expect(screen.getByText('(♩· = 67)')).toBeInTheDocument();
        expectCue(null);
    });

    it('leaves the click and the review gate working beside the cue', () => {
        const setMetronome = vi.spyOn(PlaybackEngine.prototype, 'setMetronome');
        openScore({ score: { ...noTempo, warnings: ['meter_suspect'] } });
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
        press('Metronome');
        expect(setMetronome).toHaveBeenCalledExactlyOnceWith(true);
        expectCue('default');
        press('Preview anyway');
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
        expectCue('default');
    });
});
