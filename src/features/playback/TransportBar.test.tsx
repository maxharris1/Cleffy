import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeScoreDataParts } from '../../../services/omr-service/src/mergeScoreData';
import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { CURRENT_ENGINE_GENERATION } from '@/features/playback/scoreAnalysisService';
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
import { useViewerStore } from '@/state/store';

const PICKUP_REASON = 'The metronome mark may have been read as a note. Check the pickup and tempo against the score.';
const CURRENT_ENGINE = `audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`;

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
        ready({}, { ...tinyScore, tempos: [{ tick: 0, bpm: 94, src: 'word' }] });
        expect(screen.getByText('est. from marking')).toBeInTheDocument();
    });

    it('does not mark a printed tempo as estimated', () => {
        ready({}, { ...tinyScore, tempos: [{ tick: 0, bpm: 94, src: 'metronome' }] });
        expect(screen.queryByText('est. from marking')).toBeNull();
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
    it('picks the most misleading reason that needs review', () => {
        expect(reviewBeforePlayReason(['measure_geometry_mismatch', 'repeats_unrolled', 'meter_suspect'])).toMatch(
            /don't match their time signature/i,
        );
        expect(reviewBeforePlayReason(['repeats_unrolled', 'unknown_code'])).toBeNull();
    });

    it.each([
        [['check_pickup', 'meter_suspect'], /don't match their time signature/i],
        [['check_pickup', 'meter_suspect', 'repeats_ignored'], /first and second endings/i],
        [['measure_geometry_mismatch', 'check_pickup'], PICKUP_REASON],
    ])('ranks the pickup reason among %j', (warnings, reason) => {
        expect(reviewBeforePlayReason(warnings)).toMatch(reason);
        expect(reviewBeforePlayReason([...warnings].reverse())).toMatch(reason);
    });

    it('leaves warning-free and meter-only scores without the pickup advice', () => {
        expect(reviewBeforePlayReason([])).toBeNull();
        expect(reviewBeforePlayReason(['meter_suspect'])).toBe(
            "Some bars don't match their time signature. Rhythms in that section may be off.",
        );
    });

    it('renders a reason with its approval', async () => {
        const onPreview = vi.fn();
        render(<ReviewBeforePlay reason="The meter is unclear." onPreview={onPreview} />);
        expect(screen.getByRole('status')).toHaveTextContent('The meter is unclear.');
        await userEvent.click(screen.getByRole('button', { name: /preview anyway/i }));
        expect(onPreview).toHaveBeenCalledTimes(1);
    });

    it('shares the copy for playback warnings', () => {
        expect(WARNING_COPY['samples_unavailable']).toMatch(/piano sounds could not be loaded/i);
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
