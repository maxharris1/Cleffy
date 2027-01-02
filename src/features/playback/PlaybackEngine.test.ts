import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import type { AudioContextLike, AudioParamLike, LoopRegion } from '@/features/playback/PlaybackEngine';
import { PIANO_ANCHORS } from '@/features/playback/pianoSampler';
import type { PianoBuffers } from '@/features/playback/pianoSampler';
import { buildTempoMap, secondsAtTick, tickAtSeconds } from '@/features/playback/scoreTime';
import type * as ScoreTime from '@/features/playback/scoreTime';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import type { PlaybackStatus } from '@/state/store';
import { HAND_LH, HAND_RH } from '@/types/scoreData';
import type { ScoreNote } from '@/types/scoreData';

vi.mock('@/features/playback/scoreTime', async (importOriginal) => {
    const actual = await importOriginal<typeof ScoreTime>();
    return { ...actual, secondsAtTick: vi.fn(actual.secondsAtTick) };
});

interface ParamEvent {
    kind: 'set' | 'target';
    target: number;
    time: number;
    timeConstant?: number;
}

class MockParam implements AudioParamLike {
    events: ParamEvent[] = [];
    constructor(public value = 0) {}
    get targets(): Array<Omit<ParamEvent, 'timeConstant'>> {
        return this.events.map(({ kind, target, time }) => ({ kind, target, time }));
    }
    cancelScheduledValues(time: number): void {
        this.events = this.events.filter((event) => event.time < time);
    }
    setValueAtTime(value: number, time: number): void {
        this.events.push({ kind: 'set', target: value, time });
    }
    setTargetAtTime(target: number, time: number, timeConstant: number): void {
        this.events.push({ kind: 'target', target, time, timeConstant });
    }
}

class MockGain {
    gain = new MockParam(1);
    disconnected = false;
    output?: unknown;
    connect(target: unknown): void {
        this.output = target;
    }
    disconnect(): void {
        this.disconnected = true;
    }
}

class MockSource {
    buffer: AudioBuffer | null = null;
    playbackRate = new MockParam();
    startedAt: number | null = null;
    readonly stopTimes: number[] = [];
    onended: (() => void) | null = null;
    output?: MockGain;
    constructor(readonly createdAt = 0) {}
    connect(gain: MockGain): void {
        this.output = gain;
    }
    start(when = 0): void {
        if (this.startedAt !== null) {
            throw new Error('AudioBufferSourceNode cannot be started twice');
        }
        this.startedAt = when;
    }
    stop(when = 0): void {
        this.stopTimes.push(when);
    }
    get stoppedAt(): number {
        return this.stopTimes.at(-1) ?? Infinity;
    }
}

class MockOscillator {
    frequency = new MockParam();
    startedAt: number | null = null;
    readonly stopTimes: number[] = [];
    onended: (() => void) | null = null;
    output?: MockGain;
    connect(gain: MockGain): void {
        this.output = gain;
    }
    start(when = 0): void {
        this.startedAt = when;
    }
    stop(when = 0): void {
        this.stopTimes.push(when);
    }
    get stoppedAt(): number {
        return this.stopTimes.at(-1) ?? Infinity;
    }
}

class MockContext implements AudioContextLike {
    currentTime = 0;
    state = 'running';
    destination = {};
    readonly gains: MockGain[] = [];
    readonly sources: MockSource[] = [];
    readonly oscillators: MockOscillator[] = [];
    onstatechange: (() => void) | null = null;
    resumeImpl: (() => Promise<void>) | null = null;
    constructor(readonly sampleRate = 48000) {}
    createGain(): MockGain {
        const gain = new MockGain();
        this.gains.push(gain);
        return gain;
    }
    createBufferSource(): MockSource {
        const source = new MockSource(this.currentTime);
        this.sources.push(source);
        return source;
    }
    createOscillator(): MockOscillator {
        const osc = new MockOscillator();
        this.oscillators.push(osc);
        return osc;
    }
    async decodeAudioData(): Promise<AudioBuffer> {
        return {} as AudioBuffer;
    }
    async resume(): Promise<void> {
        if (this.resumeImpl) {
            return this.resumeImpl();
        }
    }
    async close(): Promise<void> {}
}

const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const fakeBuffers = (attackLagSec = 0) =>
    new Map(
        PIANO_ANCHORS.map((midi) => [midi, { buffer: { midi } as unknown as AudioBuffer, onsetSec: 0, attackLagSec }]),
    );

// Graph construction order in buildGraph(): master, RH bus, LH bus, click bus.
const BUS_RH = 1;
const BUS_LH = 2;

const paramValueAt = (param: MockParam, time: number): number => {
    let valueAt = (_: number): number => param.value;
    for (const event of param.events.filter((e) => e.time <= time).sort((a, b) => a.time - b.time)) {
        const from = valueAt(event.time);
        const { kind, target, time: start, timeConstant = 0 } = event;
        valueAt = (t) => (kind === 'set' ? target : target + (from - target) * Math.exp(-(t - start) / timeConstant));
    }
    return valueAt(time);
};

const RENDER_QUANTUM_FRAMES = 128;

const paramValuesDuring = (param: MockParam, source: MockSource, sampleRate: number): number[] => {
    const values = new Set<number>();
    for (let t = source.startedAt ?? NaN; t <= source.stoppedAt; t += RENDER_QUANTUM_FRAMES / sampleRate) {
        values.add(paramValueAt(param, t));
    }
    return [...values];
};

/** Like Chromium, a gain's automation advances only on the frames that are read. */
const gainReader = (param: MockParam, sampleRate: number) => {
    const upcoming = [...param.events];
    let { value } = param;
    let ramp: ParamEvent | undefined;
    return (time: number): number => {
        if (ramp) {
            value += (ramp.target - value) * (1 - Math.exp(-1 / (sampleRate * (ramp.timeConstant ?? 0))));
        }
        for (let event = upcoming[0]; event && event.time <= time; event = upcoming[0]) {
            upcoming.shift();
            ramp = event.kind === 'target' ? event : undefined;
            value = event.kind === 'set' ? event.target : value;
        }
        return value;
    };
};

/** Chromium stops processing a bus that no source feeds. */
const renderConstantSignal = (ctx: MockContext, bus: MockGain | undefined, seconds: number): Float64Array => {
    if (!bus) {
        throw new Error('expected a hand bus');
    }
    const { sampleRate } = ctx;
    const samples = new Float64Array(Math.floor(seconds * sampleRate));
    const readBus = gainReader(bus.gain, sampleRate);
    const voices = ctx.sources.flatMap((source) =>
        source.output?.output === bus ? [{ source, read: gainReader(source.output.gain, sampleRate) }] : [],
    );
    for (let quantum = 0; quantum < samples.length; quantum += RENDER_QUANTUM_FRAMES) {
        const quantumAt = quantum / sampleRate;
        const feeding = voices.filter(({ source }) => source.createdAt <= quantumAt && quantumAt < source.stoppedAt);
        if (feeding.length === 0) {
            continue;
        }
        for (let frame = quantum; frame < Math.min(quantum + RENDER_QUANTUM_FRAMES, samples.length); frame++) {
            const time = frame / sampleRate;
            const input = feeding
                .filter(({ source }) => (source.startedAt ?? Infinity) <= time && time < source.stoppedAt)
                .reduce((sum, { read }) => sum + read(time), 0);
            samples[frame] = input * readBus(time);
        }
    }
    return samples;
};

const makeEngine = (overrides?: {
    bpm?: number;
    score?: typeof tinyScore;
    attackLagSec?: number;
    sampleRate?: number;
    buffers?: PianoBuffers;
    createContext?: () => AudioContextLike;
    loadBuffers?: (ctx: AudioContextLike) => Promise<PianoBuffers>;
    resume?: () => Promise<void>;
    onStatus?: (status: PlaybackStatus) => void;
    onPositionJump?: () => void;
    onWarning?: (code: string) => void;
}) => {
    const ctx = new MockContext(overrides?.sampleRate);
    if (overrides?.resume) {
        ctx.resumeImpl = overrides.resume;
    }
    const statuses: PlaybackStatus[] = [];
    const engine = new PlaybackEngine({
        score: overrides?.score ?? tinyScore,
        bpm: overrides?.bpm ?? 120,
        onStatus: (status) => {
            statuses.push(status);
            overrides?.onStatus?.(status);
        },
        onPositionJump: overrides?.onPositionJump,
        onWarning: overrides?.onWarning,
        createContext: overrides?.createContext ?? (() => ctx),
        loadBuffers:
            overrides?.loadBuffers ??
            (async () =>
                overrides?.score?.notes.length === 0
                    ? new Map()
                    : (overrides?.buffers ?? fakeBuffers(overrides?.attackLagSec))),
    });
    return { ctx, engine, statuses };
};

/** Advance wall clock and audio clock together (the engine assumes they agree). */
const advance = async (ctx: MockContext, seconds: number) => {
    const steps = Math.ceil(seconds / 0.025);
    for (let i = 0; i < steps; i++) {
        ctx.currentTime += seconds / steps;
        for (const osc of ctx.oscillators) {
            if (osc.stoppedAt <= ctx.currentTime) {
                osc.onended?.();
            }
        }
        await vi.advanceTimersByTimeAsync(25);
    }
};

// At 120 bpm a quarter (480 ticks) lasts 0.5 s, so tinyScore's 13920 ticks
// run for 14.5 s.
const SPT_120 = 60 / (120 * 480);

const silentScore = (bars: number, num = 4, den = 4): typeof tinyScore => {
    const dTicks = (num * 1920) / den;
    return {
        ...tinyScore,
        defaultBpm: 120,
        timeSignatures: [{ tick: 0, num, den }],
        totalTicks: bars * dTicks,
        measures: Array.from({ length: bars }, (_, i) => ({
            n: i + 1,
            tick: i * dTicks,
            dTicks,
            page: 0,
            sys: 0,
            x0: i / bars,
            x1: (i + 1) / bars,
        })),
        notes: [],
    };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('PlaybackEngine', () => {
    it('schedules every note exactly once at its tick time', async () => {
        const { ctx, engine } = makeEngine();
        await engine.play();
        await advance(ctx, 16);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        // Default velocity 0.75 through the perceptual curve (v^1.6).
        expect(ctx.gains[4]?.gain.value).toBeCloseTo(Math.pow(0.75, 1.6), 4);
        // Note k starts at anchor(0.08) + t·spt.
        const expected = tinyScore.notes.map((n) => 0.08 + n.t * SPT_120);
        const actual = ctx.sources.map((s) => s.startedAt ?? -1).sort((a, b) => a - b);
        expected.sort((a, b) => a - b);
        for (const [i, time] of expected.entries()) {
            expect(actual[i]).toBeCloseTo(time, 3);
        }
        expect(engine.getStatus()).toBe('ended');
    });

    it('count-in covers a full bar plus the pickup lead-in, with two downbeat accents', async () => {
        const { ctx, engine, statuses } = makeEngine();
        await engine.play({ countIn: true });
        expect(engine.getStatus()).toBe('counting');
        await advance(ctx, 4.5);
        // tinyScore opens with a 1-beat pickup in 4/4: "ONE two three four,
        // ONE two three" = 7 clicks spanning 3360 ticks (3.5 s at 120 bpm).
        expect(ctx.oscillators).toHaveLength(7);
        expect(ctx.oscillators[0]?.startedAt).toBeCloseTo(0.08, 3);
        expect(ctx.oscillators[6]?.startedAt).toBeCloseTo(0.08 + 6 * 0.5, 3);
        expect(ctx.oscillators.filter((o) => o.frequency.value === 1800)).toHaveLength(2);
        // The pickup note enters exactly where beat 4 of the second bar falls.
        const firstNote = Math.min(...ctx.sources.map((s) => s.startedAt ?? Infinity));
        expect(firstNote).toBeCloseTo(0.08 + 7 * 0.5, 3);
        expect(statuses).toContain('playing');
        expect(engine.getPositionTicks()).toBeGreaterThan(0);
    });

    it('keeps the musical position continuous across a bpm change', async () => {
        const { ctx, engine } = makeEngine();
        await engine.play();
        await advance(ctx, 2);
        const before = engine.getPositionTicks();
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBeCloseTo(before, 0);
        await advance(ctx, 1);
        // 60 bpm → 480 ticks/second.
        expect(engine.getPositionTicks()).toBeCloseTo(before + 480, -1);
    });

    it('seek cancels ringing notes and replays from the target', async () => {
        const { ctx, engine } = makeEngine();
        await engine.play();
        await advance(ctx, 2);
        const sourcesBefore = ctx.sources.length;
        expect(sourcesBefore).toBeGreaterThan(3);
        engine.seek(0);
        await advance(ctx, 0.5);
        // The pickup note (t=0) has now been scheduled a second time.
        const pickupStarts = ctx.sources.filter((s) => s.buffer && s.startedAt !== null).length;
        expect(pickupStarts).toBeGreaterThan(sourcesBefore);
        expect(engine.getPositionTicks()).toBeLessThan(1500);
    });

    it('mute and volume route to the correct hand bus while scheduling continues', async () => {
        const { ctx, engine } = makeEngine();
        await engine.play();
        await advance(ctx, 0.5);
        engine.setHandMuted(1, true);
        engine.setHandVolume(0, 0.4);
        const lhTargets = ctx.gains[BUS_LH]?.gain.targets ?? [];
        const rhTargets = ctx.gains[BUS_RH]?.gain.targets ?? [];
        expect(lhTargets[lhTargets.length - 1]?.target).toBe(0);
        expect(rhTargets[rhTargets.length - 1]?.target).toBe(0.4);
        const before = ctx.sources.length;
        await advance(ctx, 1);
        expect(ctx.sources.length).toBeGreaterThan(before); // muted hand still schedules → instant unmute
    });

    it('wraps an A-B loop seamlessly and stays inside it', async () => {
        const { ctx, engine } = makeEngine();
        // Loop m.0–m.1 (ticks 0–2400): 2400 ticks at 120 bpm = 2.5 s per pass.
        engine.setLoop({ startTick: 0, endTick: 2400 });
        await engine.play();
        await advance(ctx, 8.2);
        expect(engine.getPositionTicks()).toBeLessThan(2400);
        // The pickup C5 (t=0) recurs on every pass: ≥3 passes in 4.2 s.
        const t0Starts = ctx.sources.filter((s) => {
            const at = s.startedAt;
            return at !== null && Math.abs(((at - 0.08) / SPT_120) % 2400) < 1;
        });
        expect(t0Starts.length).toBeGreaterThanOrEqual(3);
        expect(engine.getStatus()).toBe('playing'); // loops never end
    });

    it('reports ended after the final barline and can replay from the top', async () => {
        const { ctx, engine, statuses } = makeEngine({ bpm: 240 });
        await engine.play();
        await advance(ctx, 8.5); // 13920 ticks at 240 bpm ≈ 7.25 s
        expect(engine.getStatus()).toBe('ended');
        await engine.play();
        expect(statuses.filter((s) => s === 'playing').length).toBeGreaterThanOrEqual(2);
        expect(engine.getPositionTicks()).toBeLessThan(500);
    });

    it('metronome accents real downbeats — never the pickup', async () => {
        const { ctx, engine } = makeEngine();
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, 2.6);
        // m0 (pickup) clicks unaccented; m1's barline is the first accent.
        expect(ctx.oscillators.length).toBeGreaterThanOrEqual(6);
        expect(ctx.oscillators[0]?.frequency.value).toBe(1300);
        expect(ctx.oscillators[1]?.frequency.value).toBe(1800);
        expect(ctx.oscillators.some((o) => o.frequency.value === 1800)).toBe(true);
    });

    it('starts each note early by its attack lag so it is heard on the click', async () => {
        const lag = 0.02;
        const { ctx, engine } = makeEngine({ attackLagSec: lag });
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, 2.6);

        // Beat 1 of m.1 (tick 480) — click and note share the musical instant.
        const beatAt = 0.08 + 480 * SPT_120;
        const click = ctx.oscillators.find((o) => Math.abs((o.startedAt ?? -1) - beatAt) < 0.001);
        expect(click).toBeDefined(); // the click stays on the grid…
        const notes = ctx.sources.filter((s) => Math.abs((s.startedAt ?? -1) - (beatAt - lag)) < 0.001);
        expect(notes.length).toBeGreaterThan(0); // …and the note leads it by its rise time
        expect(ctx.sources.some((s) => Math.abs((s.startedAt ?? -1) - beatAt) < 0.001)).toBe(false);
    });

    it('never schedules a lag-compensated note into the past', async () => {
        const { ctx, engine } = makeEngine({ attackLagSec: 0.02 });
        await engine.play(); // first note sits 0.08 s out, well inside the lag
        ctx.currentTime = 0.075;
        await advance(ctx, 0.05);
        for (const source of ctx.sources) {
            expect(source.startedAt).toBeGreaterThanOrEqual(0);
        }
    });

    it('pauses cleanly when the context is suspended (iOS interruption)', async () => {
        const { ctx, engine } = makeEngine();
        await engine.play();
        await advance(ctx, 1);
        ctx.state = 'suspended';
        ctx.onstatechange?.();
        expect(engine.getStatus()).toBe('paused');
    });
});

describe('metronome', () => {
    const expectBars = (ctx: MockContext, bars: number) => {
        expect(ctx.oscillators).toHaveLength(bars * 4);
        ctx.oscillators.forEach((osc, i) => {
            expect(osc.startedAt).toBeCloseTo(0.08 + i * 0.5, 3);
            expect(osc.frequency.value).toBe(i % 4 === 0 ? 1800 : 1300);
        });
    };

    it.each([true, false])('ends a silent bar without repeating beats (click %s)', async (on) => {
        const { ctx, engine, statuses } = makeEngine({ score: silentScore(1) });
        engine.setMetronome(on);
        await engine.play();
        await advance(ctx, 2.1);
        expectBars(ctx, on ? 1 : 0);
        expect(engine.getStatus()).toBe('ended');
        const ended = [...statuses];
        await advance(ctx, 2);
        expectBars(ctx, on ? 1 : 0);
        expect(statuses).toEqual(ended);
    });

    it('queues only the upcoming beat on enable and cancels it on mute', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(2) });
        await engine.play();
        await advance(ctx, 1);
        expect(ctx.oscillators).toHaveLength(0);
        engine.setMetronome(true);
        await advance(ctx, 0.025);
        expect(ctx.oscillators).toHaveLength(1);
        const [click] = ctx.oscillators;
        expect(click?.startedAt).toBeCloseTo(1.08, 3);
        expect(click?.frequency.value).toBe(1300);
        engine.setMetronome(true);
        await advance(ctx, 0.025);
        engine.setMetronome(false);
        expect(click?.stoppedAt).toBeLessThanOrEqual(ctx.currentTime);
        expect(click?.output?.gain.targets).toEqual([{ kind: 'set', target: 0, time: ctx.currentTime }]);
        expect(click?.output?.disconnected).toBe(true);
        await advance(ctx, 4);
        expect(ctx.oscillators).toHaveLength(1);
    });

    it('skips the arrival beat when enabled during a fermata', async () => {
        const score = { ...silentScore(1), holds: [{ tick: 480, beats: 2 }] };
        const { ctx, engine } = makeEngine({ score });
        await engine.play();
        await advance(ctx, 1);
        engine.setMetronome(true);
        await advance(ctx, 1);
        expect(ctx.oscillators).toHaveLength(1);
        expect(ctx.oscillators[0]?.startedAt).toBeCloseTo(2.08, 3);
    });

    it('does not replay the arrival beat when the tempo changes during a fermata', async () => {
        const score = { ...silentScore(1), holds: [{ tick: 480, beats: 2 }] };
        const { ctx, engine } = makeEngine({ score });
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, 1);
        engine.setBpm(121);
        await advance(ctx, 0.2);
        expect(ctx.oscillators).toHaveLength(2);
    });

    it('preserves the full count-in when the continuous click is muted', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(1) });
        engine.setMetronome(true);
        await engine.play({ countIn: true });
        await advance(ctx, 0.1);
        engine.setMetronome(false);
        expectBars(ctx, 1);
        for (const [i, osc] of ctx.oscillators.entries()) {
            expect(osc.stoppedAt).toBeCloseTo(0.08 + i * 0.5 + 0.09, 3);
            expect(osc.output?.disconnected).toBe(false);
        }
        await advance(ctx, 4.1);
        expectBars(ctx, 1);
    });

    it.each(['pause', 'stop', 'seek', 'destroy'] as const)('%s cancels all pending count-in beats', async (action) => {
        const { ctx, engine } = makeEngine({ score: silentScore(1) });
        await engine.play({ countIn: true });
        await advance(ctx, 0.1);
        expectBars(ctx, 1);
        if (action === 'seek') {
            engine.seek(480);
        } else {
            engine[action]();
        }
        for (const osc of ctx.oscillators.slice(1)) {
            expect(osc.stoppedAt).toBeLessThanOrEqual(0.1);
            expect(osc.output?.disconnected).toBe(true);
            expect(osc.onended).toBeNull();
        }
        if (action === 'pause' || action === 'stop') {
            await engine.play();
        }
        await advance(ctx, 2.1);
        expect(ctx.oscillators).toHaveLength(4);
        expect(engine.getStatus()).toBe(action === 'destroy' ? 'idle' : 'ended');
    });

    it('releases ended clicks before transport cleanup', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(1) });
        engine.setMetronome(true);
        await engine.play();
        const [click] = ctx.oscillators;
        expect(click?.onended).toBeTypeOf('function');
        await advance(ctx, 0.2);
        expect(click?.onended).toBeNull();
        expect(click?.output?.disconnected).toBe(true);
        engine.pause();
        engine.destroy();
        expect(click?.stopTimes).toHaveLength(1);
    });

    it('plays eight evenly spaced beats with one accent per loop pass', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(2) });
        engine.setLoop({ startTick: 0, endTick: 1920 });
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, 3.95);
        expectBars(ctx, 2);
    });

    it.each([
        { action: 'clearing', time: 1.5, before: 1300, after: 1800 },
        { action: 'setting', time: 2, before: 1800, after: 1300 },
    ])('replaces the queued beat when $action a loop near a barline', async ({ action, time, before, after }) => {
        const { ctx, engine } = makeEngine({ score: silentScore(2) });
        const loop = { startTick: 480, endTick: 1920 };
        if (action === 'clearing') {
            engine.setLoop(loop);
        }
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, time);
        const queued = ctx.oscillators.at(-1);
        expect(queued?.startedAt).toBeCloseTo(time + 0.08, 3);
        expect(queued?.frequency.value).toBe(before);
        engine.setLoop(action === 'clearing' ? null : loop);
        expect(queued?.stoppedAt).toBeLessThanOrEqual(ctx.currentTime);
        await advance(ctx, 0.025);
        expect(ctx.oscillators.at(-1)?.startedAt).toBeCloseTo(time + 0.08, 3);
        expect(ctx.oscillators.at(-1)?.frequency.value).toBe(after);
    });

    it('keeps the entry downbeat when the tempo changes during count-in', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(2) });
        engine.setMetronome(true);
        await engine.play({ countIn: true });
        await advance(ctx, 0.3);
        const changeAt = ctx.currentTime;
        engine.setBpm(121);
        await advance(ctx, 0.2);

        const entry = ctx.oscillators.filter((osc) => osc.stoppedAt > changeAt);
        expect(entry).toHaveLength(1);
        expect(entry[0]?.startedAt).toBeCloseTo(0.3, 3);
        expect(entry[0]?.frequency.value).toBe(1800);
    });

    it.each(['tempo', 'set loop', 'clear loop', 'enable click'])(
        'keeps one downbeat when controls change just before the barline (%s)',
        async (action) => {
            const { ctx, engine } = makeEngine({ score: silentScore(2) });
            const loop = { startTick: 0, endTick: 1920 };
            if (action === 'clear loop') {
                engine.setLoop(loop);
            }
            engine.setMetronome(action !== 'enable click');
            await engine.play();
            await advance(ctx, 2.075);
            if (action === 'tempo') {
                engine.setBpm(121);
            } else if (action === 'enable click') {
                engine.setMetronome(true);
            } else {
                engine.setLoop(action === 'set loop' ? loop : null);
            }
            await advance(ctx, 0.1);

            const heard = ctx.oscillators.filter((osc) => osc.stoppedAt > 2.08);
            expect(heard).toHaveLength(1);
            expect(heard[0]?.startedAt).toBeCloseTo(2.08, 3);
            expect(heard[0]?.frequency.value).toBe(1800);
        },
    );

    it('replaces a queued beat when the practice tempo changes', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(2) });
        engine.setMetronome(true);
        await engine.play();
        await advance(ctx, 1);
        const queued = ctx.oscillators.at(-1);
        expect(queued?.startedAt).toBeCloseTo(1.08, 3);
        engine.setBpm(60);
        expect(queued?.stoppedAt).toBeLessThanOrEqual(ctx.currentTime);
        await advance(ctx, 0.2);
        expect(ctx.oscillators).toHaveLength(4);
        expect(ctx.oscillators.at(-1)?.startedAt).toBeCloseTo(1.16, 3);
    });
});

const note = (t: number) => ({ t, d: 120, p: 60, h: 0 as const });
const score = {
    ...silentScore(1, 3),
    holds: [{ tick: 480, beats: 2 }],
    notes: [note(480), note(960)],
};

const play = async (exercise: typeof tinyScore = score, countIn = false, attackLagSec = 0) => {
    const { ctx, engine } = makeEngine({ score: exercise, attackLagSec });
    engine.setMetronome(true);
    await engine.play({ countIn });
    const advanceTo = async (time: number) => {
        await advance(ctx, time - ctx.currentTime);
        ctx.currentTime = time;
    };
    const editAt = async (time: number, bpm: number) => {
        await advanceTo(time);
        const tick = engine.getPositionTicks();
        engine.setBpm(bpm);
        expect(engine.getPositionTicks()).toBeCloseTo(tick, 6);
    };
    return { ctx, engine, advanceTo, editAt };
};

const expectStarts = (nodes: (MockSource | MockOscillator)[], times: number[]) => {
    const audible = nodes.filter((node) => (node.startedAt ?? Infinity) < node.stoppedAt);
    expect(audible.map((node) => node.startedAt)).toEqual(times.map((time) => expect.closeTo(time, 3)));
};

describe('resuming a paused fermata', () => {
    const pauseAt = async (time = 1.08, exercise: typeof tinyScore = score, attackLagSec = 0) => {
        const playback = await play(exercise, false, attackLagSec);
        await playback.advanceTo(time);
        playback.engine.pause();
        await playback.advanceTo(1.701);
        return playback;
    };

    const releaseAt = (source?: MockSource) =>
        source?.output?.gain.targets.find((event) => event.kind === 'target' && event.target === 0)?.time;

    it.each([
        { bpm: 120, exit: 2.281, release: 2.406, next: 2.781 },
        { bpm: 60, exit: 2.781, release: 3.031, next: 3.781 },
    ])(
        'resumes halfway at $bpm BPM with the next attack and click at $next s',
        async ({ bpm, exit, release, next }) => {
            const { ctx, engine, advanceTo } = await pauseAt();
            if (bpm !== 120) {
                engine.setBpm(bpm);
            }
            await engine.play();
            await advanceTo(exit - 0.01);
            expect(engine.getPositionTicks()).toBe(480);
            await advanceTo(exit + 0.01);
            expect(engine.getPositionTicks()).toBeGreaterThan(480);
            await advanceTo(next + 0.01);
            expectStarts(ctx.oscillators, [0.08, 0.58, next]);
            expectStarts(ctx.sources, [0.58, 1.781, next]);
            expect(releaseAt(ctx.sources[1])).toBeCloseTo(release, 3);
        },
    );

    it('accumulates progress over two pauses even after a long wait', async () => {
        const { ctx, engine, advanceTo } = await pauseAt();
        await engine.play();
        await advanceTo(2.031);
        engine.pause();
        await advanceTo(62);
        await engine.play();
        await advanceTo(62.84);
        expectStarts(ctx.sources, [0.58, 1.781, 62.08, 62.83]);
        expectStarts(ctx.oscillators, [0.08, 0.58, 62.83]);
    });

    it('resumes a hold at tick zero', async () => {
        const opening = { ...score, holds: [{ tick: 0, beats: 2 }], notes: [note(0), note(480)] };
        const { ctx, engine, advanceTo } = await pauseAt(0.58, opening);
        await engine.play();
        await advanceTo(2.8);
        expectStarts(ctx.sources, [0.08, 1.781, 2.781]);
        expectStarts(ctx.oscillators, [0.08, 2.781]);
    });

    it.each([
        {
            name: 'a local change to 60 BPM',
            exercise: {
                ...score,
                tempos: [
                    { tick: 0, bpm: 120 },
                    { tick: 480, bpm: 60 },
                ],
            },
            at: 1.58,
            next: 3.781,
        },
        { name: '0.5 ms left', exercise: score, at: 1.5795, next: 2.2815 },
        { name: 'no hold time left', exercise: score, at: 1.58, next: 2.281 },
        { name: 'a note still ringing after departure', exercise: score, at: 1.64, next: 2.221 },
        { name: 'no hold', exercise: { ...score, holds: [] }, at: 0.64, next: 2.221 },
    ])('resumes with $name', async ({ exercise, at, next }) => {
        const { ctx, engine, advanceTo } = await pauseAt(at, exercise);
        await engine.play();
        await advanceTo(next + 0.01);
        expectStarts(ctx.sources, [0.58, 1.781, next]);
        expectStarts(ctx.oscillators, [0.08, 0.58, next]);
    });

    it('counts into the remaining beat without a second click on the held tick', async () => {
        const { ctx, engine, advanceTo } = await pauseAt();
        await engine.play({ countIn: true });
        await advanceTo(4.8);
        expectStarts(ctx.oscillators, [0.08, 0.58, 1.781, 2.281, 2.781, 3.281, 4.781]);
        expectStarts(ctx.sources, [0.58, 3.781, 4.781]);
    });

    it('counts a full bar into a cold start', async () => {
        const { ctx, advanceTo } = await play(score, true);
        await advanceTo(3.6);
        expectStarts(ctx.oscillators, [0.08, 0.58, 1.08, 1.58, 2.08, 3.58]);
        expectStarts(ctx.sources, [2.08, 3.58]);
    });

    it.each([
        { name: 'seek', reset: (engine: PlaybackEngine) => engine.seek(480), clicks: [1.781, 3.281] },
        { name: 'stop', reset: (engine: PlaybackEngine) => engine.stop(), clicks: [1.781, 2.281, 3.781] },
    ])('restarts the complete hold after $name', async ({ reset, clicks }) => {
        const { ctx, engine, advanceTo } = await pauseAt();
        reset(engine);
        await engine.play();
        await advanceTo(3.8);
        expectStarts(ctx.oscillators, [0.08, 0.58, ...clicks]);
        expectStarts(ctx.sources, [0.58, ...clicks.slice(-2)]);
    });

    it('plays the complete hold on the next loop pass', async () => {
        const { ctx, engine, advanceTo } = await pauseAt();
        engine.setLoop({ startTick: 0, endTick: 960 });
        await engine.play();
        await advanceTo(4.8);
        expectStarts(ctx.sources, [0.58, 1.781, 3.281]);
        expectStarts(ctx.oscillators, [0.08, 0.58, 2.781, 3.281, 4.781]);
    });

    const chord = { ...score, notes: [{ ...note(0), d: 720, p: 64 }, ...score.notes] };

    it.each([0, 0.02])('restores spanning and on-tick notes with %s s of attack lag', async (lag) => {
        const { ctx, engine, advanceTo } = await pauseAt(1.08, chord, lag);
        await engine.play();
        await advanceTo(2.8);
        const resumed = ctx.sources.slice(2);
        expectStarts(resumed, [1.781 - lag, 1.781 - lag, 2.781 - lag]);
        expect(releaseAt(resumed[0])).toBeCloseTo(2.531 - lag, 3);
        expect(releaseAt(resumed[1])).toBeCloseTo(2.406 - lag, 3);
    });

    it.each([
        { name: '25 ms into the lead-in', countIn: false, edit: 1.726, lag: 0, clicks: [] },
        { name: '25 ms into the lead-in with attack lag', countIn: false, edit: 1.726, lag: 0.02, clicks: [] },
        { name: 'during count-in', countIn: true, edit: 2, lag: 0.02, clicks: [1.781] },
    ])('keeps progress when slowing to 60 BPM $name', async ({ countIn, edit, lag, clicks }) => {
        const { ctx, engine, advanceTo, editAt } = await pauseAt(1.08, chord, lag);
        await engine.play({ countIn });
        const queued = ctx.sources.slice(2);
        await editAt(edit, 60);
        expect(queued.map((source) => source.stoppedAt)).toEqual([edit, edit]);
        await advanceTo(edit + 2.01);
        expectStarts(ctx.sources.slice(2), [edit, edit, edit + 2 - lag]);
        expectStarts(ctx.oscillators, [0.08, 0.58, ...clicks, edit + 2]);
        expect(releaseAt(ctx.sources[4])).toBeCloseTo(edit + 1.5, 3);
        expect(releaseAt(ctx.sources[5])).toBeCloseTo(edit + 1.25, 3);
    });
});

describe('tempo edit during a fermata', () => {
    it('keeps the cursor at tick 480 until the remaining beat ends at 2.08 s', async () => {
        const { engine, advanceTo, editAt } = await play();
        await editAt(1.08, 60);
        await advanceTo(2.07);
        expect(engine.getPositionTicks()).toBe(480);
        await advanceTo(2.09);
        expect(engine.getPositionTicks()).toBeGreaterThan(480);
    });

    it.each([
        { bpm: 60, next: 3.08 },
        { bpm: 240, next: 1.58 },
    ])(
        'plays each attack and click once with tick 960 at $next s after changing to $bpm BPM',
        async ({ bpm, next }) => {
            const { ctx, advanceTo, editAt } = await play();
            await editAt(1.08, bpm);
            await advanceTo(4.1);
            expectStarts(ctx.oscillators, [0.08, 0.58, next]);
            expectStarts(ctx.sources, [0.58, next]);
        },
    );

    it.each([
        { name: 'the same BPM', exercise: score, at: 1.08, bpm: 120, next: 2.08 },
        { name: 'an edit at departure', exercise: score, at: 1.58, bpm: 60, next: 2.58 },
        {
            name: 'coincident holds',
            exercise: {
                ...score,
                holds: [
                    { tick: 480, beats: 3 },
                    { tick: 480, beats: 1 },
                ],
            },
            at: 1.08,
            bpm: 60,
            next: 4.08,
        },
        {
            name: 'a local change to 60 BPM',
            exercise: {
                ...score,
                tempos: [
                    { tick: 0, bpm: 120 },
                    { tick: 480, bpm: 60 },
                ],
            },
            at: 1.08,
            bpm: 60,
            next: 6.08,
        },
    ])('preserves progress with $name', async ({ exercise, at, bpm, next }) => {
        const { ctx, advanceTo, editAt } = await play(exercise);
        await editAt(at, bpm);
        await advanceTo(next + 0.01);
        expectStarts(ctx.sources, [0.58, next]);
        expectStarts(ctx.oscillators, [0.08, 0.58, next]);
    });

    it('carries the elapsed half-beats across three edits in one hold', async () => {
        const { ctx, engine, advanceTo, editAt } = await play();
        await editAt(0.83, 60);
        await editAt(1.33, 240);
        await editAt(1.455, 90);
        await advanceTo(1.78);
        expect(engine.getPositionTicks()).toBe(480);
        await advanceTo(1.79);
        expect(engine.getPositionTicks()).toBeGreaterThan(480);
        await advanceTo(2.46);
        expectStarts(ctx.sources, [0.58, 2.455]);
        expectStarts(ctx.oscillators, [0.08, 0.58, 2.455]);
    });

    it.each([
        { name: 'halfway through the hold', countIn: false, edit: 0.58, entry: 0.08, next: 2.58 },
        { name: 'during count-in', countIn: true, edit: 0.3, entry: 0.3, next: 3.3 },
    ])('keeps the right remainder at tick zero when edited $name', async ({ countIn, edit, entry, next }) => {
        const opening = { ...score, holds: [{ tick: 0, beats: 2 }], notes: [note(0), note(480)] };
        const { ctx, advanceTo, editAt } = await play(opening, countIn);
        await editAt(edit, 60);
        await advanceTo(next + 0.01);
        expectStarts(ctx.sources, [entry, next]);
        expectStarts(ctx.oscillators, countIn ? [0.08, entry, next] : [entry, next]);
    });

    it.each([
        { name: 'without a hold', holds: [], edit: 0.83, first: 0.58, next: 1.33 },
        { name: 'before arrival', holds: score.holds, edit: 0.33, first: 0.83, next: 3.83 },
        { name: 'after departure', holds: score.holds, edit: 1.83, first: 0.58, next: 2.33 },
    ])('scales the remaining ticks $name', async ({ holds, edit, first, next }) => {
        const { ctx, advanceTo, editAt } = await play({ ...score, holds });
        await editAt(edit, 60);
        await advanceTo(next + 0.01);
        expectStarts(ctx.sources, [first, next]);
        expectStarts(ctx.oscillators, [0.08, first, next]);
    });

    it('measures progress from the new arrival after seeking back to the held tick', async () => {
        const { ctx, engine, advanceTo, editAt } = await play();
        await advanceTo(1.08);
        engine.seek(480);
        await editAt(1.38, 60);
        await advanceTo(3.89);
        expectStarts(ctx.sources, [0.58, 1.13, 3.88]);
        expectStarts(ctx.oscillators, [0.08, 0.58, 1.13, 3.88]);
    });

    it('replaces a queued loop return once when slowing down 10 ms before departure', async () => {
        const loopScore = { ...score, holds: [{ tick: 900, beats: 2 }], notes: [note(0)] };
        const { ctx, engine, advanceTo } = await play(loopScore);
        engine.setLoop({ startTick: 0, endTick: 960 });
        await advanceTo(2.0075);
        expect(engine.getPositionTicks()).toBe(900);
        const queued = [ctx.sources.at(-1), ctx.oscillators.at(-1)];
        for (const node of queued) {
            expect(node?.startedAt).toBeCloseTo(2.08, 3);
        }
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBe(900);
        for (const node of queued) {
            expect(node?.stoppedAt).toBe(ctx.currentTime);
        }
        await advanceTo(2.3);
        expectStarts(ctx.sources, [0.08, 2.1525]);
        expectStarts(ctx.oscillators, [0.08, 0.58, 2.1525]);
    });
});

type Click = readonly [time: number, accent: boolean];

const expectHeard = (ctx: MockContext, expected: readonly Click[]) => {
    const heard = ctx.oscillators
        .filter((osc) => (osc.startedAt ?? Infinity) < osc.stoppedAt)
        .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    expect(heard.map((osc) => osc.frequency.value)).toEqual(expected.map(([, accent]) => (accent ? 1800 : 1300)));
    heard.forEach((osc, i) => expect(osc.startedAt).toBeCloseTo(expected[i]?.[0] ?? -1, 4));
};

const expectSilencedAt = (click: MockOscillator, time: number) => {
    expect(click.stoppedAt).toBe(time);
    expect(click.output?.disconnected).toBe(true);
    expect(click.output?.gain.targets).toEqual([{ kind: 'set', target: 0, time }]);
};

const editBetweenTicks = async (ctx: MockContext, time: number, edit: () => void) => {
    const lastTick = Math.floor(time / 0.025 + 1e-9) * 0.025;
    await advance(ctx, lastTick - ctx.currentTime);
    ctx.currentTime = time;
    edit();
    ctx.currentTime = lastTick + 0.025;
    await vi.advanceTimersByTimeAsync(25);
};

describe('metronome edits just before a fast loop repeats', () => {
    const EDIT_AT = 0.355;
    const FIRST_PASS: Click[] = [
        [0.08, true],
        [0.17375, false],
        [0.2675, false],
    ];
    const FINAL_PULSE: Click = [0.36125, false];
    const NEXT_PASS: Click[] = [
        [0.455, true],
        [0.54875, false],
        [0.6425, false],
        [0.73625, false],
        [0.83, true],
    ];

    const playFastLoop = async (click: boolean) => {
        const made = makeEngine({ score: silentScore(2, 4, 16), bpm: 160 });
        made.engine.setLoop({ startTick: 0, endTick: 480 });
        made.engine.setMetronome(click);
        await made.engine.play();
        return made;
    };

    const expectCancelled = (clicks: MockOscillator[]) => {
        expect(clicks.map((osc) => osc.startedAt)).toEqual([expect.closeTo(0.36125, 4), expect.closeTo(0.455, 4)]);
        for (const click of clicks) {
            expectSilencedAt(click, EDIT_AT);
        }
    };

    it('plays the remaining pulse and the next downbeat once when enabled', async () => {
        const { ctx, engine } = await playFastLoop(false);
        await editBetweenTicks(ctx, EDIT_AT, () => {
            expect(ctx.oscillators).toHaveLength(0);
            engine.setMetronome(true);
        });
        await advance(ctx, 0.375);
        expectHeard(ctx, [FINAL_PULSE, ...NEXT_PASS]);
    });

    it('replaces the queued clicks with the same beats when toggled off and on', async () => {
        const { ctx, engine } = await playFastLoop(true);
        let queued: MockOscillator[] = [];
        await editBetweenTicks(ctx, EDIT_AT, () => {
            queued = ctx.oscillators.filter((osc) => (osc.startedAt ?? 0) > EDIT_AT);
            engine.setMetronome(false);
            engine.setMetronome(true);
        });
        await advance(ctx, 0.375);
        expectCancelled(queued);
        expectHeard(ctx, [...FIRST_PASS, FINAL_PULSE, ...NEXT_PASS]);
    });

    it.each([0.362, 0.375])('starts at the next downbeat when enabled after the final pulse at %s s', async (time) => {
        const { ctx, engine } = await playFastLoop(false);
        await editBetweenTicks(ctx, time, () => engine.setMetronome(true));
        await advance(ctx, 0.75 - ctx.currentTime);
        expectHeard(ctx, NEXT_PASS);
    });

    it('stays silent across the repeat when disabled', async () => {
        const { ctx, engine } = await playFastLoop(true);
        let queued: MockOscillator[] = [];
        await editBetweenTicks(ctx, EDIT_AT, () => {
            queued = ctx.oscillators.filter((osc) => (osc.startedAt ?? 0) > EDIT_AT);
            engine.setMetronome(false);
        });
        await advance(ctx, 0.5);
        expectCancelled(queued);
        expectHeard(ctx, FIRST_PASS);
    });

    it('keeps notes and position in a 3/8 loop that starts mid-score', async () => {
        const score = {
            ...silentScore(3, 3, 8),
            notes: [0, 720, 960, 1200, 1440].map((t, i) => ({ p: 60 + i, t, d: 120, h: 0 as const })),
        };
        const run = async (click: boolean) => {
            const { ctx, engine } = makeEngine({ score, bpm: 300 });
            engine.setLoop({ startTick: 720, endTick: 1440 });
            await engine.play();
            const positions: number[] = [];
            await editBetweenTicks(ctx, 0.276, () => {
                positions.push(engine.getPositionTicks());
                engine.setMetronome(click);
                positions.push(engine.getPositionTicks());
            });
            for (let i = 0; i < 14; i++) {
                positions.push(engine.getPositionTicks());
                await advance(ctx, 0.025);
            }
            const notes = ctx.sources.map((source) => ({
                buffer: source.buffer,
                rate: source.playbackRate.value,
                startedAt: source.startedAt,
                stopTimes: source.stopTimes,
                release: source.output?.gain.targets,
            }));
            return { ctx, positions, notes };
        };

        const baseline = await run(false);
        const clicked = await run(true);

        expectHeard(baseline.ctx, []);
        expectHeard(clicked.ctx, [
            [0.28, false],
            [0.38, true],
            [0.48, false],
            [0.58, false],
            [0.68, true],
        ]);
        expect(clicked.notes).toEqual(baseline.notes);
        expect(clicked.notes.map((note) => note.startedAt)).toEqual(
            [0.08, 0.18, 0.28, 0.38, 0.48, 0.58, 0.68].map((at) => expect.closeTo(at, 4)),
        );
        expect(clicked.positions).toEqual(baseline.positions);
        expect(clicked.positions[0]).toBeCloseTo(720 + 0.196 * 2400, 3);
        expect(Math.min(...clicked.positions)).toBeGreaterThanOrEqual(720);
        expect(Math.max(...clicked.positions)).toBeLessThan(1440);
    });
});

const grid = (from: number, spacing: number, count: number, beatsPerBar = 4): Click[] =>
    Array.from({ length: count }, (_, i) => [from + i * spacing, i % beatsPerBar === 0]);

describe('pulse through a short pickup', () => {
    const START = 0.08;

    const twoPassPickupScore = (num: number, den: number, dTicks: number): typeof tinyScore => {
        const bar = (num * 1920) / den;
        const pass = dTicks + bar;
        const base = silentScore(4, num, den);
        const starts = [0, dTicks, pass, pass + dTicks];
        return {
            ...base,
            totalTicks: 2 * pass,
            measures: base.measures.map((measure, i) => ({
                ...measure,
                n: i % 2,
                tick: starts[i] ?? 0,
                dTicks: i % 2 === 0 ? dTicks : bar,
            })),
            notes: starts.map((t) => ({ t, d: 240, p: 60, h: 0 })),
        };
    };

    const start = async (exercise: typeof tinyScore, { countIn = false, metronome = true, from = 0 } = {}) => {
        const { ctx, engine } = makeEngine({ score: exercise });
        engine.setMetronome(metronome);
        engine.seek(from);
        await engine.play({ countIn });
        const advanceTo = async (time: number) => {
            await advance(ctx, time - ctx.currentTime);
            ctx.currentTime = time;
        };
        return { ctx, engine, advanceTo };
    };

    it('counts a 240-tick pickup in 6/8 evenly into its downbeat', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(6, 8, 240), { countIn: true });
        await advanceTo(START + 3.1);
        expectHeard(ctx, [
            [START, true],
            [START + 0.75, false],
            [START + 1.5, true],
            [START + 2.25, false],
            [START + 3, true],
        ]);
        expectStarts(ctx.sources, [START + 2.75, START + 3]);
    });

    it('counts a half-beat pickup in 4/4 evenly into its downbeat', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(4, 4, 240), { countIn: true });
        await advanceTo(START + 4.1);
        expectHeard(ctx, grid(START, 0.5, 9));
        expectStarts(ctx.sources, [START + 3.75, START + 4]);
    });

    it('keeps the beat inside a pickup longer than one beat unaccented', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(6, 8, 960), { countIn: true });
        await advanceTo(START + 3.1);
        expectHeard(ctx, [
            [START, true],
            [START + 0.75, false],
            [START + 1.5, true],
            [START + 2.25, false],
            [START + 3, true],
        ]);
        expectStarts(ctx.sources, [START + 2, START + 3]);
    });

    it.each([
        { name: '240 ticks in 6/8', num: 6, den: 8, dTicks: 240, downbeat: 0.25, clicks: [[0.25, true]] },
        { name: '240 ticks in 4/4', num: 4, den: 4, dTicks: 240, downbeat: 0.25, clicks: [[0.25, true]] },
        {
            name: '960 ticks in 6/8',
            num: 6,
            den: 8,
            dTicks: 960,
            downbeat: 1,
            clicks: [
                [0.25, false],
                [1, true],
            ],
        },
    ] as const)(
        'without a count-in starts clicking on the first beat after entry: $name',
        async ({ num, den, dTicks, downbeat, clicks }) => {
            const { ctx, advanceTo } = await start(twoPassPickupScore(num, den, dTicks));
            await advanceTo(START + downbeat + 0.1);
            expectHeard(
                ctx,
                clicks.map(([at, accent]) => [START + at, accent]),
            );
            expectStarts(ctx.sources, [START, START + downbeat]);
        },
    );

    it('with only the count-in on stops clicking at the pickup', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(6, 8, 240), { countIn: true, metronome: false });
        await advanceTo(START + 4.6);
        expectHeard(ctx, grid(START, 0.75, 4, 2));
        expectStarts(ctx.sources, [START + 2.75, START + 3, START + 4.5, START + 4.75]);
    });

    it.each([99.84, 239.5])('resumes at tick %s of 240 with a full count to the downbeat', async (tick) => {
        const { ctx, engine, advanceTo } = await start(twoPassPickupScore(4, 4, 240));
        const pausedAt = START + tick * SPT_120;
        await advanceTo(pausedAt);
        engine.pause();
        expect(engine.getPositionTicks()).toBeCloseTo(tick, 6);

        await engine.play({ countIn: true });
        const firstPulse = pausedAt + START;
        await advanceTo(firstPulse + 4.1);

        expectHeard(ctx, grid(firstPulse, 0.5, 9));
        const [, entry, downbeat] = ctx.sources.filter((source) => (source.startedAt ?? Infinity) < source.stoppedAt);
        expect(entry?.startedAt).toBeCloseTo(firstPulse + 4 - (240 - tick) * SPT_120, 6);
        expect(downbeat?.startedAt).toBeCloseTo(firstPulse + 4, 6);
    });

    describe.each([
        {
            name: 'tick 480 of 1200 in 6/8',
            num: 6,
            den: 8,
            bpm: 100,
            interior: 480,
            beat: 0.9,
            clicks: 5,
            beatsPerBar: 2,
        },
        {
            name: 'tick 240 of 1200 in 4/4',
            num: 4,
            den: 4,
            bpm: 50,
            interior: 240,
            beat: 1.2,
            clicks: 9,
            beatsPerBar: 4,
        },
    ])('paused around the interior beat at $name', ({ num, den, bpm, interior, beat, clicks, beatsPerBar }) => {
        const BEAT_BLOCK = 255;
        const resumeAfter = async (blocks: number, countIn: boolean) => {
            const { ctx, engine } = makeEngine({ score: twoPassPickupScore(num, den, 1200), bpm });
            await engine.play();
            const pausedAt = (blocks * 128) / ctx.sampleRate;
            await advance(ctx, pausedAt);
            ctx.currentTime = pausedAt;
            engine.pause();
            const pausedTick = engine.getPositionTicks();
            engine.setMetronome(true);
            await engine.play({ countIn });
            await advance(ctx, (clicks - 1) * beat + 0.1);
            return { ctx, pausedTick, entry: pausedAt + START };
        };

        it.each([-1, 0, 1])('counts in evenly to the downbeat %i audio blocks from the beat', async (offset) => {
            const { ctx, entry } = await resumeAfter(BEAT_BLOCK + offset, true);
            expectHeard(ctx, grid(entry, beat, clicks, beatsPerBar));
        });

        it('clicks at the entry without a count-in when the beat had not sounded', async () => {
            const { ctx, pausedTick, entry } = await resumeAfter(BEAT_BLOCK, false);
            expect(pausedTick).toBeCloseTo(interior, 6);
            expect(ctx.oscillators[0]?.startedAt).toBeCloseTo(entry, 6);
            expect(ctx.oscillators[0]?.frequency.value).toBe(1300);
        });

        it('does not repeat the beat without a count-in when it had sounded', async () => {
            const { ctx, pausedTick, entry } = await resumeAfter(BEAT_BLOCK + 1, false);
            expect(pausedTick).toBeGreaterThan(interior + 1);
            expect(ctx.oscillators[0]?.startedAt).toBeCloseTo(entry + beat - 128 / ctx.sampleRate, 6);
        });
    });

    it('counts into a later visit to the pickup', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(6, 8, 240), { countIn: true, from: 1680 });
        await advanceTo(START + 3.1);
        expectHeard(ctx, grid(START, 0.75, 5, 2));
        expectStarts(ctx.sources, [START + 2.75, START + 3]);
    });

    it('plays through a later visit to the pickup without a click on its left edge', async () => {
        const { ctx, advanceTo } = await start(twoPassPickupScore(6, 8, 240));
        await advanceTo(START + 2.1);
        expectHeard(ctx, [
            [START + 0.25, true],
            [START + 1, false],
            [START + 2, true],
        ]);
    });

    it('still clicks on the left edge of a positively numbered short bar', async () => {
        const pickup = twoPassPickupScore(4, 4, 240);
        const numbered = { ...pickup, measures: pickup.measures.map((measure, i) => ({ ...measure, n: i + 1 })) };
        const { ctx, advanceTo } = await start(numbered);
        await advanceTo(START + 0.35);
        expectHeard(ctx, [
            [START, false],
            [START + 0.25, true],
        ]);
    });
});

describe('metronome through main-thread stalls', () => {
    const BEATS = grid(0.08, 0.5, 16);

    const playThrough = async (stalls: { from: number; to: number }[]) => {
        const { ctx, engine } = makeEngine({ score: silentScore(4) });
        engine.setMetronome(true);
        await engine.play();
        const wakeAt = async (time: number) => {
            const queued = ctx.oscillators.length;
            ctx.currentTime = time;
            await vi.advanceTimersByTimeAsync(25);
            for (const click of ctx.oscillators.slice(queued)) {
                expect(click.startedAt).toBeGreaterThanOrEqual(time);
            }
        };
        for (let i = 1; i <= 330; i++) {
            const time = i * 0.025;
            const stall = stalls.find(({ from, to }) => time >= from && time <= to);
            if (!stall) {
                await wakeAt(time);
            } else if (time + 0.025 > stall.to) {
                await wakeAt(stall.to);
            }
        }
        expect(engine.getStatus()).toBe('ended');
        return ctx;
    };

    const stallAround = (beat: number, lead: number) => {
        const at = 0.08 + beat * 0.5;
        return { from: at - lead, to: at + 0.022 };
    };

    it('clicks all sixteen beats without delays', async () => {
        expectHeard(await playThrough([]), BEATS);
    });

    it('clicks all sixteen beats when callbacks stall across every other beat', async () => {
        const stalls = [2, 4, 6, 8, 10, 12, 14].map((beat) => stallAround(beat, 0.16));
        expectHeard(await playThrough(stalls), BEATS);
    });

    it('drops a beat that passes during a stall longer than the click buffer', async () => {
        const ctx = await playThrough([stallAround(6, 0.3)]);
        expectHeard(
            ctx,
            BEATS.filter((_, beat) => beat !== 6),
        );
    });
});

describe('click buffer across loop and transport edits', () => {
    const playLinear = async (metronome = true) => {
        const made = makeEngine({ score: silentScore(4) });
        made.engine.setMetronome(metronome);
        await made.engine.play();
        return made;
    };

    const queuedClicks = (ctx: MockContext) =>
        ctx.oscillators.filter((osc) => (osc.startedAt ?? 0) >= ctx.currentTime && osc.stoppedAt > ctx.currentTime);

    it.each([{ earlierEdit: false }, { earlierEdit: true }])(
        'sounds one downbeat at a new loop return (earlier edit: $earlierEdit)',
        async ({ earlierEdit }) => {
            const { ctx, engine } = await playLinear();
            let queued: MockOscillator[] = [];
            const setLoopAt = (time: number, endTick: number) =>
                editBetweenTicks(ctx, time, () => {
                    queued = [...queued, ...queuedClicks(ctx)];
                    engine.setLoop({ startTick: 0, endTick });
                });
            if (earlierEdit) {
                await setLoopAt(1.88, 3360);
            }
            await setLoopAt(1.9, 1920);
            await advance(ctx, 1.9);

            expectHeard(ctx, grid(0.08, 0.5, 8));
            const silencedAt = earlierEdit ? [1.88, 1.9] : [1.9];
            expect(queued.map((click) => [click.startedAt, click.frequency.value])).toEqual(
                silencedAt.map(() => [expect.closeTo(2.08, 4), 1800]),
            );
            queued.forEach((click, i) => expectSilencedAt(click, silencedAt[i] ?? NaN));
        },
    );

    it('lets a sounding click finish when a loop is set', async () => {
        const { ctx, engine } = makeEngine({ score: silentScore(4, 4, 8) });
        engine.setMetronome(true);
        await engine.play();
        await editBetweenTicks(ctx, 0.85, () => {
            const sounding = ctx.oscillators.find((osc) => Math.abs((osc.startedAt ?? 0) - 0.83) < 0.001);
            const envelope = [...(sounding?.output?.gain.targets ?? [])];
            engine.setLoop({ startTick: 0, endTick: 960 });
            expect(sounding?.stopTimes).toEqual([expect.closeTo(0.92, 6)]);
            expect(sounding?.output?.gain.targets).toEqual(envelope);
            expect(sounding?.output?.disconnected).toBe(false);
        });
        await advance(ctx, 0.8);
        expectHeard(ctx, grid(0.08, 0.25, 8));
    });

    describe('with the next downbeat queued more than 120 ms ahead', () => {
        const EDIT_AT = 1.86;
        const BEFORE = grid(0.08, 0.5, 4);

        const editQueued = async (edit: (engine: PlaybackEngine) => void) => {
            const { ctx, engine } = await playLinear();
            let queued: MockOscillator[] = [];
            await editBetweenTicks(ctx, EDIT_AT, () => {
                queued = queuedClicks(ctx);
                edit(engine);
            });
            expect(queued.map((click) => click.startedAt)).toEqual([expect.closeTo(2.08, 4)]);
            queued.forEach((click) => expectSilencedAt(click, EDIT_AT));
            await advance(ctx, 1);
            return { ctx, engine };
        };

        it.each<[string, (engine: PlaybackEngine) => void, Click[]]>([
            ['is silent once toggled off', (engine) => engine.setMetronome(false), []],
            ['is silent once destroyed', (engine) => engine.destroy(), []],
            ['moves the beat on a tempo change', (engine) => engine.setBpm(60), [[2.3, true]]],
            ['restarts from a seek target', (engine) => engine.seek(0), grid(EDIT_AT + 0.05, 0.5, 3)],
        ])('%s', async (_, edit, after) => {
            const { ctx } = await editQueued(edit);
            expectHeard(ctx, [...BEFORE, ...after]);
        });

        it('stays silent while paused and resumes on the beat', async () => {
            const { ctx, engine } = await editQueued((e) => e.pause());
            expectHeard(ctx, BEFORE);
            const resumedAt = ctx.currentTime;
            await engine.play();
            await advance(ctx, 1);
            expectHeard(ctx, [...BEFORE, ...grid(resumedAt + 0.08 + (2.08 - EDIT_AT), 0.5, 2)]);
        });
    });

    it.each([1.86, 1.98])('clicks the return once when enabled at %s s and then looped', async (time) => {
        const { ctx, engine } = await playLinear(false);
        await editBetweenTicks(ctx, time, () => {
            engine.setMetronome(true);
            engine.setLoop({ startTick: 0, endTick: 1920 });
        });
        await advance(ctx, 2.9 - ctx.currentTime);
        expectHeard(ctx, grid(2.08, 0.5, 3));
    });

    it.each([{ loop: null }, { loop: { startTick: 0, endTick: 960 } }])(
        'keeps the count-in and enters once (loop set during it: $loop)',
        async ({ loop }) => {
            const { ctx, engine } = makeEngine({ score: silentScore(4, 4, 8), bpm: 240 });
            engine.setMetronome(true);
            await engine.play({ countIn: true });
            await editBetweenTicks(ctx, 0.36, () => {
                expect(queuedClicks(ctx).map((click) => click.startedAt)).toEqual([
                    expect.closeTo(0.455, 4),
                    expect.closeTo(0.58, 4),
                ]);
                engine.setLoop(loop);
            });
            expect(ctx.oscillators.slice(0, 4).map((click) => click.stopTimes.length)).toEqual([1, 1, 1, 1]);
            await advance(ctx, 0.825);
            expectHeard(ctx, grid(0.08, 0.125, 11));
        },
    );
});

describe('metronome inside a loop through main-thread stalls', () => {
    const LOOP = { startTick: 1920, endTick: 5760 };
    const PASSES = grid(0.08, 0.5, 16);

    const playLoop = async ({
        score = silentScore(4),
        loop = LOOP,
        until = 7.9,
        stall,
        countIn = false,
    }: {
        score?: typeof tinyScore;
        loop?: LoopRegion;
        until?: number;
        stall?: { beat: number; lead: number };
        countIn?: boolean;
    }) => {
        const { ctx, engine } = makeEngine({ score });
        engine.setMetronome(true);
        engine.setLoop(loop);
        await engine.play({ countIn });
        const queuedAt = ctx.oscillators.map(() => 0);
        const [from, to] = stall ? [stall.beat - stall.lead, stall.beat + 0.016] : [0, 0];
        const ordinary = Array.from({ length: Math.round(until / 0.025) }, (_, i) => (i + 1) * 0.025);
        const callbacks = [...ordinary.filter((time) => time < from || time > to), ...(stall ? [from, to] : [])];
        for (const time of callbacks.sort((a, b) => a - b)) {
            ctx.currentTime = time;
            await vi.advanceTimersByTimeAsync(25);
            for (const click of ctx.oscillators.slice(queuedAt.length)) {
                expect(click.startedAt).toBeGreaterThanOrEqual(time);
                queuedAt.push(time);
            }
        }
        return { ctx, leads: ctx.oscillators.map((click, i) => (click.startedAt ?? 0) - (queuedAt[i] ?? 0)) };
    };

    const barChange = {
        ...silentScore(4),
        timeSignatures: [
            { tick: 0, num: 4, den: 4 },
            { tick: 3840, num: 3, den: 4 },
        ],
        totalTicks: 6720,
        measures: silentScore(4).measures.map((measure, i) => ({
            ...measure,
            tick: [0, 1920, 3840, 5280][i] ?? 0,
            dTicks: i < 2 ? 1920 : 1440,
        })),
    };
    const barChangePass = (from: number) => [...grid(from, 0.5, 4), ...grid(from + 2, 0.5, 3)];

    describe.each([
        { meter: '4/4', stalled: [0.58, 2.08, 4.58, 6.08], beats: PASSES },
        {
            meter: '4/4 into 3/4',
            score: barChange,
            loop: { startTick: 1920, endTick: 5280 },
            until: 6.9,
            stalled: [2.08, 2.58, 5.58, 6.08],
            beats: [...barChangePass(0.08), ...barChangePass(3.58)],
        },
        {
            meter: '6/8',
            score: silentScore(4, 6, 8),
            loop: { startTick: 1440, endTick: 4320 },
            until: 5.9,
            stalled: [0.83, 1.58, 3.83, 4.58],
            beats: grid(0.08, 0.75, 8, 2),
        },
    ])('in $meter', ({ stalled, beats, ...setup }) => {
        it.each(stalled.flatMap((beat) => [0.1, 0.125, 0.18, 0.22].map((lead) => ({ beat, lead }))))(
            'clicks every beat of two passes once when callbacks stop $lead s before $beat s',
            async (stall) => {
                const { ctx } = await playLoop({ ...setup, stall });
                expectHeard(ctx, beats);
                expect(ctx.oscillators).toHaveLength(beats.length);
            },
        );
    });

    it.each([0.58, 2.08, 4.58, 6.08].flatMap((beat) => [0.26, 0.3].map((lead) => ({ beat, lead }))))(
        'drops only the beat at $beat s when callbacks stop $lead s before it',
        async (stall) => {
            const { ctx } = await playLoop({ stall });
            expectHeard(
                ctx,
                PASSES.filter(([time]) => Math.abs(time - stall.beat) > 0.001),
            );
        },
    );

    it('queues beats up to 240 ms ahead within a pass and the return up to 120 ms ahead', async () => {
        const { ctx, leads } = await playLoop({});
        expectHeard(ctx, PASSES);
        leads.slice(1).forEach((lead, i) => {
            const horizon = i + 1 === 8 ? 0.12 : 0.24;
            expect(lead).toBeLessThan(horizon);
            expect(lead).toBeGreaterThan(horizon - 0.026);
        });
    });

    it.each([undefined, { beat: 2.08, lead: 0.18 }])(
        'counts into the loop and enters once (stall: %o)',
        async (stall) => {
            const { ctx } = await playLoop({ stall, countIn: true, until: 5.9 });
            expectHeard(ctx, grid(0.08, 0.5, 12));
            expect(ctx.oscillators).toHaveLength(12);
        },
    );

    it.each([
        { name: 'queues a note on the stalled beat with its click', lead: 0.18, start: 0.58, missed: [] },
        {
            name: 'leaves a note on the stalled beat to the callback that schedules it',
            lead: 0.26,
            start: 0.596,
            missed: [0.58],
        },
    ])('$name when callbacks stop $lead s before it', async ({ lead, start, missed }) => {
        const score = { ...silentScore(4), notes: [note(1920), note(2400), note(3840)] };
        const { ctx } = await playLoop({ score, stall: { beat: 0.58, lead }, until: 4.9 });
        expectStarts(ctx.sources, [0.08, start, 2.08, 4.08, 4.58]);
        expectHeard(
            ctx,
            grid(0.08, 0.5, 11).filter(([time]) => !missed.some((at) => Math.abs(time - at) < 0.001)),
        );
    });
});

describe('edits with a loop click queued more than 120 ms ahead', () => {
    const EDIT_AT = 1.86;
    const UNTIL = 5.7;
    const BEFORE = grid(0.08, 0.5, 4);
    const held = (h: 0 | 1) => ({ t: 1920, d: 3840, p: h ? 48 : 72, h });
    const heldScore = { ...silentScore(4), notes: [held(0), held(1)] };

    const editQueued = async (edit: (engine: PlaybackEngine) => void) => {
        const { ctx, engine } = makeEngine({ score: heldScore });
        engine.setHandVolume(0, 0.6);
        engine.setMetronome(true);
        engine.setLoop({ startTick: 1920, endTick: 5760 });
        await engine.play();
        engine.setHandMuted(1, true);
        const mix = () =>
            [BUS_RH, BUS_LH].map((bus) => ({
                value: ctx.gains[bus]?.gain.value,
                events: ctx.gains[bus]?.gain.targets,
            }));
        const heldLevels = () =>
            ctx.sources.slice(0, 2).map(({ output }) => output && paramValueAt(output.gain, EDIT_AT + 0.05));
        const before = { mix: mix(), heldLevels: heldLevels() };
        await editBetweenTicks(ctx, EDIT_AT, () => {
            const queued = ctx.oscillators.filter((click) => (click.startedAt ?? 0) > EDIT_AT);
            expect(queued.map((click) => click.startedAt)).toEqual([expect.closeTo(2.08, 4)]);
            edit(engine);
            queued.forEach((click) => expectSilencedAt(click, EDIT_AT));
        });
        const expectHeldNotes = (state: 'ringing' | 'faded') => {
            if (state === 'ringing') {
                expect(heldLevels()).toEqual(before.heldLevels);
            }
            for (const source of ctx.sources.slice(0, 2)) {
                expect(source.stoppedAt === EDIT_AT + 0.08).toBe(state === 'faded');
            }
        };
        const expectMixKept = () => expect(mix()).toEqual(before.mix);
        return { ctx, engine, expectHeldNotes, expectMixKept };
    };

    const loopTo = (endTick: number) => (engine: PlaybackEngine) => engine.setLoop({ startTick: 1920, endTick });

    it.each<{ name: string; edit: (engine: PlaybackEngine) => void; clicks: Click[]; attacks: number[] }>([
        { name: 'turning off the click', edit: (e) => e.setMetronome(false), clicks: [], attacks: [4.08] },
        { name: 'halving the speed', edit: (e) => e.setBpm(60), clicks: grid(2.3, 1, 4), attacks: [] },
        { name: 'clearing the loop', edit: (e) => e.setLoop(null), clicks: grid(2.08, 0.5, 8), attacks: [] },
        {
            name: 'shortening the loop to 95 ms away',
            edit: loopTo(3720),
            clicks: [1.955, 3.83, 5.705].flatMap((from) => grid(from, 0.5, from > 5 ? 1 : 4)),
            attacks: [1.955, 3.83, 5.705],
        },
        {
            name: 'shortening the loop to 178 ms away',
            edit: loopTo(3800),
            clicks: [2.03833, 3.99667].flatMap((from) => grid(from, 0.5, 4)),
            attacks: [2.03833, 3.99667],
        },
        {
            name: 'shortening the loop past the queued beat',
            edit: loopTo(4800),
            clicks: [...grid(2.08, 0.5, 2), ...grid(3.08, 0.5, 6)],
            attacks: [3.08],
        },
        {
            name: 'extending the loop',
            edit: loopTo(7200),
            clicks: [...grid(2.08, 0.5, 7), [5.58, true]],
            attacks: [5.58],
        },
    ])('$name moves the click and keeps the held notes', async ({ edit, clicks, attacks }) => {
        const { ctx, expectHeldNotes, expectMixKept } = await editQueued(edit);
        expectHeldNotes('ringing');
        await advance(ctx, UNTIL - ctx.currentTime);
        expectHeard(ctx, [...BEFORE, ...clicks]);
        expectStarts(
            ctx.sources,
            [0.08, ...attacks].flatMap((time) => [time, time]),
        );
        expectMixKept();
    });

    it.each<{ name: string; edit: (engine: PlaybackEngine) => void; clicks: Click[]; attacks: number[] }>([
        { name: 'stop', edit: (e) => e.stop(), clicks: [], attacks: [] },
        { name: 'destroy', edit: (e) => e.destroy(), clicks: [], attacks: [] },
        { name: 'seek', edit: (e) => e.seek(1920), clicks: grid(1.91, 0.5, 8), attacks: [1.91] },
    ])('$name fades the held notes and leaves no stale click', async ({ edit, clicks, attacks }) => {
        const { ctx, expectHeldNotes, expectMixKept } = await editQueued(edit);
        expectHeldNotes('faded');
        await advance(ctx, UNTIL - ctx.currentTime);
        expectHeard(ctx, [...BEFORE, ...clicks]);
        expectStarts(
            ctx.sources,
            [0.08, ...attacks].flatMap((time) => [time, time]),
        );
        expectMixKept();
    });

    it('pause stays silent and resumes on the beat', async () => {
        const { ctx, engine, expectHeldNotes, expectMixKept } = await editQueued((e) => e.pause());
        expectHeldNotes('faded');
        await advance(ctx, 1);
        expectHeard(ctx, BEFORE);
        const resumedAt = ctx.currentTime;
        await engine.play();
        await advance(ctx, 1);
        expectHeard(ctx, [...BEFORE, ...grid(resumedAt + 0.08 + (2.08 - EDIT_AT), 0.5, 2)]);
        expect(ctx.sources).toHaveLength(4);
        expectMixKept();
    });
});

it.each([false, true])('keeps every voice of dense chords (click %s)', async (metronome) => {
    const pitches = [48, 51, 54, 57, 60, 63, 66, 69];
    const notes = Array.from({ length: 32 }, (_, i) => i * 120).flatMap((t) =>
        pitches.map((p) => ({ t, d: 120, p, h: 0 as const })),
    );
    const onWarning = vi.fn();
    const { ctx, engine } = makeEngine({
        score: { ...silentScore(2), notes },
        bpm: 200,
        attackLagSec: 0.02,
        onWarning,
    });
    engine.setMetronome(metronome);
    await engine.play();
    while (ctx.currentTime < 3) {
        ctx.currentTime += 0.025;
        for (const source of ctx.sources) {
            if (source.stoppedAt <= ctx.currentTime) {
                source.onended?.();
            }
        }
        await vi.advanceTimersByTimeAsync(25);
    }
    expect(ctx.sources.map((source) => source.startedAt)).toEqual(
        notes.map(({ t }) => expect.closeTo(0.08 + (t / 120) * 0.075 - 0.02, 6)),
    );
    expect(onWarning).not.toHaveBeenCalled();
    expect(ctx.oscillators).toHaveLength(metronome ? 8 : 0);
});

describe('loop boundary note edits', () => {
    const LOOP = { startTick: 0, endTick: 1920 };
    const BAR_ONE = [
        [60, 0.08],
        [61, 0.58],
        [62, 1.08],
        [63, 1.58],
    ] as const;
    const EDITS = [
        { name: 'tempo', edit: (engine: PlaybackEngine) => engine.setBpm(121), next: 60, rate: 120 / 121 },
        { name: 'clear loop', edit: (engine: PlaybackEngine) => engine.setLoop(null), next: 64, rate: 1 },
        {
            name: 'extend loop',
            edit: (engine: PlaybackEngine) => engine.setLoop({ startTick: 0, endTick: 3840 }),
            next: 64,
            rate: 1,
        },
    ];

    const beatScore = (): typeof tinyScore => ({
        ...silentScore(4),
        notes: Array.from({ length: 16 }, (_, i) => ({ p: 60 + i, t: i * 480, d: 120, h: 0 as const })),
    });

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const heardNotes = (ctx: MockContext) =>
        ctx.sources
            .filter((s) => (s.startedAt ?? Infinity) < Math.min(s.stoppedAt ?? Infinity, 2.3))
            .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

    const expectHeard = (ctx: MockContext, expected: ReadonlyArray<readonly [number, number]>) => {
        const heard = heardNotes(ctx);
        expect(heard.map(pitchOf)).toEqual(expected.map(([pitch]) => pitch));
        heard.forEach((source, i) => expect(source.startedAt).toBeCloseTo(expected[i]?.[1] ?? -1, 4));
    };

    const expectClicks = (ctx: MockContext, times: number[]) => {
        const heard = ctx.oscillators.filter((osc) => (osc.startedAt ?? Infinity) < Math.min(osc.stoppedAt, 2.3));
        expect(heard).toHaveLength(times.length);
        heard.forEach((osc, i) => {
            expect(osc.startedAt).toBeCloseTo(times[i] ?? -1, 4);
            expect(osc.frequency.value).toBe(i % 4 === 0 ? 1800 : 1300);
        });
    };

    const playTo = async (
        time: number,
        options?: Parameters<typeof makeEngine>[0] & { loop?: null; click?: boolean },
    ) => {
        const made = makeEngine({ score: beatScore(), ...options });
        made.engine.setLoop(options?.loop === null ? null : LOOP);
        made.engine.setMetronome(options?.click ?? false);
        await made.engine.play();
        await advance(made.ctx, Math.floor(time / 0.025) * 0.025);
        made.ctx.currentTime = time;
        return made;
    };

    describe.each([false, true])('with the metronome %s', (click) => {
        it.each(EDITS.flatMap((edit) => [2.03, 1.88].map((time) => ({ ...edit, time }))))(
            'plays only the next due note after a $name edit at $time s',
            async ({ edit, next, rate, time }) => {
                const { ctx, engine } = await playTo(time, { click });
                const position = engine.getPositionTicks();
                edit(engine);
                expect(engine.getPositionTicks()).toBeCloseTo(position, 6);
                await advance(ctx, 2.3 - time);

                const nextAt = time + (2.08 - time) * rate;
                expectHeard(ctx, [...BAR_ONE, [next, nextAt]]);
                expectClicks(ctx, click ? [...BAR_ONE.map(([, at]) => at), nextAt] : []);
                for (const source of ctx.sources.filter(
                    (s) => !heardNotes(ctx).includes(s) && (s.startedAt ?? 0) < 2.3,
                )) {
                    expect(source.stoppedAt).toBe(time);
                    expect(source.output?.disconnected).toBe(true);
                }
            },
        );

        it('repeats the first beat once when nothing changes', async () => {
            const { ctx } = await playTo(2.3, { click });
            expectHeard(ctx, [...BAR_ONE, [60, 2.08]]);
            expectClicks(ctx, click ? [...BAR_ONE.map(([, at]) => at), 2.08] : []);
        });

        it('replaces the queued bar-two note when a loop is set just before its end', async () => {
            const { ctx, engine } = await playTo(2.03, { click, loop: null });
            engine.setLoop(LOOP);
            await advance(ctx, 0.27);
            expectHeard(ctx, [...BAR_ONE, [60, 2.08]]);
            expectClicks(ctx, click ? [...BAR_ONE.map(([, at]) => at), 2.08] : []);
        });
    });

    it.each(EDITS)('leaves a sounding note ringing through a $name edit', async ({ edit }) => {
        const score = beatScore();
        score.notes = score.notes.map((note) => (note.p === 63 ? { ...note, d: 960 } : note));
        const { ctx, engine } = await playTo(2.03, { score });
        const ringing = ctx.sources.find((s) => pitchOf(s) === 63);
        const stopsAt = ringing?.stoppedAt;
        expect(stopsAt).toBeGreaterThan(2.08);
        edit(engine);
        await advance(ctx, 0.27);
        expect(ctx.sources.filter((s) => pitchOf(s) === 63)).toEqual([ringing]);
        expect(ringing?.stoppedAt).toBe(stopsAt);
        expect(ringing?.output?.disconnected).toBe(false);
    });

    it('does not restrike a downbeat already sounding ahead of its beat when the tempo changes', async () => {
        const { ctx, engine } = await playTo(2.065, { attackLagSec: 0.02 });
        engine.setBpm(121);
        ctx.currentTime = 2.07;
        engine.setBpm(122);
        await advance(ctx, 0.23);
        expectHeard(ctx, [...BAR_ONE.map(([pitch, at]) => [pitch, at - 0.02] as const), [60, 2.06]]);
        expect(heardNotes(ctx).at(-1)?.stoppedAt).toBeGreaterThan(2.3);
    });

    it('fades a downbeat already sounding ahead of a return that no longer happens', async () => {
        const { ctx, engine } = await playTo(2.065, { attackLagSec: 0.02 });
        engine.setLoop(null);
        await advance(ctx, 0.235);
        const [stale, next] = heardNotes(ctx).slice(-2);
        expect(heardNotes(ctx)).toHaveLength(6);
        expect(stale && pitchOf(stale)).toBe(60);
        expect(stale?.stoppedAt).toBeLessThan(2.15);
        expect(next && pitchOf(next)).toBe(64);
        expect(next?.startedAt).toBeCloseTo(2.065, 4);
    });

    it('keeps other notes of a chord when one already sounds ahead of the beat', async () => {
        const score = beatScore();
        score.notes = [{ p: 60, t: 0, d: 120, h: 0 }, { p: 84, t: 0, d: 120, h: 0 }, ...score.notes.slice(1)];
        const buffers = fakeBuffers();
        const early = buffers.get(84);
        expect(early).toBeDefined();
        if (early) {
            early.attackLagSec = 0.02;
        }
        const { ctx, engine } = await playTo(2.065, { score, buffers });
        engine.setBpm(121);
        await advance(ctx, 0.235);
        expect(heardNotes(ctx).slice(-2).map(pitchOf)).toEqual([84, 60]);
        expect(heardNotes(ctx)).toHaveLength(7);
    });

    it.each([
        ...EDITS.map((edit) => ({ ...edit, countIn: false })),
        ...EDITS.map((edit) => ({ ...edit, countIn: true })),
    ])('keeps a held note when a $name edit lands before playback enters it (count-in $countIn)', async (options) => {
        const score = beatScore();
        score.notes = [{ p: 60, t: 0, d: 1920, h: 0 }];
        const { ctx, engine } = makeEngine({ score });
        engine.setLoop(LOOP);
        engine.seek(960);
        await engine.play({ countIn: options.countIn });
        ctx.currentTime = 0.02;
        options.edit(engine);
        const live = ctx.sources.filter((s) => (s.stoppedAt ?? 0) > (s.startedAt ?? 0));
        expect(live).toHaveLength(1);
        expect(live[0]?.output?.disconnected).toBe(false);
    });

    it.each(EDITS)('keeps a note due at the exact moment of a $name edit', async ({ edit }) => {
        const { ctx, engine } = makeEngine({ score: beatScore(), bpm: 90 });
        const audioBlock = 128 / 48000;
        ctx.currentTime = 74 * audioBlock;
        await engine.play();
        await advance(ctx, 1.4);
        ctx.currentTime = 604 * audioBlock;
        edit(engine);
        await advance(ctx, 0.1);
        expect(ctx.sources.filter((s) => pitchOf(s) === 62 && !s.output?.disconnected)).toHaveLength(1);
    });

    describe('held note resumed with count-in', () => {
        const TRIALS = [
            { name: 'no', edit: () => undefined },
            { name: 'tempo', edit: (engine: PlaybackEngine) => engine.setBpm(121) },
            { name: 'loop', edit: (engine: PlaybackEngine) => engine.setLoop(LOOP) },
        ];

        it.each([0.58, 0.5805, 0.58125, 0.59].flatMap((pauseAt) => TRIALS.map((trial) => ({ ...trial, pauseAt }))))(
            'sounds once after a pause at $pauseAt s and $name edit',
            async ({ edit, pauseAt }) => {
                const score = { ...silentScore(4), notes: [{ p: 60, t: 480, d: 960, h: 0 as const }] };
                const { ctx, engine } = await playTo(pauseAt, { score, loop: null });
                engine.pause();
                const beforeResume = ctx.sources.length;
                await engine.play({ countIn: true });
                await advance(ctx, 0.1);
                edit(engine);
                await advance(ctx, 3.5);

                const connected = ctx.sources.slice(beforeResume).filter((s) => !s.output?.disconnected);
                expect(connected).toHaveLength(1);
                expect(connected[0]?.startedAt).toBeLessThan(ctx.currentTime);
                expect(connected[0]?.stoppedAt).toBeGreaterThan((connected[0]?.startedAt ?? 0) + 0.9);
                expect(engine.getStatus()).toBe('playing');
            },
        );
    });

    describe('early wrapped downbeat', () => {
        const playToEarlyWrap = async () => {
            const notes = [
                { p: 60, t: 0, d: 48, h: 0 as const },
                { p: 64, t: 1920, d: 48, h: 0 as const },
            ];
            const made = await playTo(2.065, { score: { ...silentScore(4), notes }, attackLagSec: 0.02 });
            const wrapped = made.ctx.sources.filter((s) => pitchOf(s) === 60).at(-1);
            expect(wrapped?.startedAt).toBeCloseTo(2.06, 4);
            return { ...made, wrapped };
        };

        it.each(EDITS.filter(({ next }) => next === 64))(
            'fades without a gain reset after a $name edit',
            async ({ edit }) => {
                const { ctx, engine, wrapped } = await playToEarlyWrap();
                edit(engine);
                await advance(ctx, 0.235);

                expect(wrapped?.output?.gain.targets).toEqual([{ kind: 'target', target: 0, time: 2.065 }]);
                expect(wrapped?.stoppedAt).toBeCloseTo(2.145, 4);
                const replacements = ctx.sources.filter((s) => pitchOf(s) === 64);
                expect(replacements).toHaveLength(1);
                expect(replacements[0]?.startedAt).toBeCloseTo(2.065, 4);
            },
        );

        it.each([{ name: 'no', edit: () => undefined }, ...EDITS.filter(({ next }) => next === 60)])(
            'keeps its normal envelope after $name edit',
            async ({ edit }) => {
                const { ctx, engine, wrapped } = await playToEarlyWrap();
                const envelope = structuredClone(wrapped?.output?.gain.targets);
                expect(envelope?.map(({ target }) => target)).toEqual([wrapped?.output?.gain.value, 0]);
                for (const event of envelope ?? []) {
                    expect(event.time).toBeCloseTo(2.11, 4);
                }
                edit(engine);
                await advance(ctx, 0.235);

                expect(wrapped?.output?.gain.targets).toEqual(envelope);
                expect(wrapped?.stoppedAt).toBeCloseTo(2.46, 4);
                expect(ctx.sources.filter((s) => (s.startedAt ?? 0) >= 2)).toEqual([wrapped]);
            },
        );
    });
});

describe('cancelling notes around their audio start', () => {
    const REST = 480;
    const SECOND_ATTACK = 960;
    const BOTH_HANDS = [BUS_RH, BUS_LH];

    interface Moment {
        name: string;
        time: number;
        tick: number;
        attackLagSec?: number;
        loop?: LoopRegion;
        countIn?: boolean;
    }
    const LOOP = { startTick: 0, endTick: 1920 };
    const BEFORE_START: Moment[] = [
        { name: 'the first attack', time: 0.045, tick: 0 },
        { name: 'a zero-lead attack', time: 0.045, tick: 0, attackLagSec: 0 },
        { name: 'a loop return', time: 2.045, tick: 1886.4, loop: LOOP },
        { name: 'a count-in entry', time: 2.045, tick: 0, countIn: true },
    ];
    const AFTER_START: Moment[] = [
        { name: 'exactly at the audio start', time: 0.06, tick: 0 },
        { name: 'between the audio start and the beat', time: 0.07, tick: 0 },
        { name: 'after the beat', time: 0.1, tick: 19.2 },
        { name: 'in the lead of a loop return', time: 2.07, tick: 1910.4, loop: LOOP },
        { name: 'in the lead of a count-in entry', time: 2.07, tick: 0, countIn: true },
    ];

    interface Action {
        name: string;
        act: (engine: PlaybackEngine, ctx: MockContext) => void;
        status: PlaybackStatus;
        tickFrom: (tick: number) => number;
        replay?: (engine: PlaybackEngine, ctx: MockContext) => void | Promise<void>;
    }
    const ACTIONS: Action[] = [
        {
            name: 'pause',
            act: (engine) => engine.pause(),
            status: 'paused',
            tickFrom: (tick) => tick,
            replay: (engine) => engine.play(),
        },
        {
            name: 'stop',
            act: (engine) => engine.stop(),
            status: 'paused',
            tickFrom: () => 0,
            replay: (engine) => engine.play(),
        },
        {
            name: 'seek to a rest',
            act: (engine) => engine.seek(REST),
            status: 'playing',
            tickFrom: () => REST,
            replay: (engine) => engine.seek(0),
        },
        {
            name: 'interruption',
            act: (_engine, ctx) => {
                ctx.state = 'suspended';
                ctx.onstatechange?.();
            },
            status: 'paused',
            tickFrom: (tick) => tick,
            replay: (engine, ctx) => {
                ctx.state = 'running';
                return engine.play();
            },
        },
        { name: 'destroy', act: (engine) => engine.destroy(), status: 'idle', tickFrom: () => 0 },
    ];
    const eachAction = (moments: Moment[]) =>
        moments.flatMap((moment) => ACTIONS.map((action) => ({ moment, action, when: moment.name, by: action.name })));

    const playTo = async (
        { time, attackLagSec = 0.02, loop, countIn }: Omit<Moment, 'name' | 'tick'>,
        lhLag?: number,
    ) => {
        const notes = [0, SECOND_ATTACK].flatMap((t) => [
            { p: 60, t, d: 240, h: 0 as const },
            { p: 48, t, d: 240, h: 1 as const },
        ]);
        const buffers = fakeBuffers(attackLagSec);
        const lhVoice = buffers.get(48);
        if (lhVoice && lhLag !== undefined) {
            lhVoice.attackLagSec = lhLag;
        }
        const made = makeEngine({ score: { ...silentScore(4), notes }, buffers });
        made.engine.setLoop(loop ?? null);
        await made.engine.play({ countIn });
        await advance(made.ctx, Math.floor(time / 0.025) * 0.025);
        made.ctx.currentTime = time;
        const latest = made.ctx.sources.slice(-2);
        expect(busesOf(made.ctx, latest)).toEqual(BOTH_HANDS);
        return { ...made, latest };
    };

    const busesOf = (ctx: MockContext, sources: MockSource[]) =>
        sources.map((source) => ctx.gains.findIndex((gain) => gain === source.output?.output));

    const attacksAfter = (ctx: MockContext, time: number) =>
        ctx.sources.filter(
            ({ startedAt, stoppedAt }) => startedAt !== null && startedAt > time && startedAt < stoppedAt,
        );

    const expectTransport = (engine: PlaybackEngine, action: Action, tick: number) => {
        expect(engine.getStatus()).toBe(action.status);
        expect(engine.getPositionTicks()).toBeCloseTo(action.tickFrom(tick), 6);
    };

    const expectSilenced = (source: MockSource | undefined, now: number) => {
        expect(source?.startedAt).toBeGreaterThan(now);
        expect(source?.stoppedAt).toBe(now);
        expect(source?.output?.disconnected).toBe(true);
        expect(source?.onended).toBeNull();
    };

    const expectFading = (source: MockSource | undefined, now: number) => {
        expect(source?.startedAt).toBeLessThanOrEqual(now);
        expect(source?.output?.gain.events).toEqual([{ kind: 'target', target: 0, time: now, timeConstant: 0.02 }]);
        expect(source?.stoppedAt).toBeCloseTo(now + 0.08, 9);
        expect(source?.output?.disconnected).toBe(false);
        expect(source?.onended).toBeTypeOf('function');
    };

    const expectSoundsOnce = (ctx: MockContext, time: number) => {
        const attacks = attacksAfter(ctx, time);
        expect(busesOf(ctx, attacks)).toEqual(BOTH_HANDS);
        for (const source of attacks) {
            expect(source.stoppedAt).toBeGreaterThan((source.startedAt ?? 0) + 0.2);
            expect(source.output?.disconnected).toBe(false);
        }
    };

    it.each(eachAction(BEFORE_START))('silences $when queued before $by', async ({ moment, action }) => {
        const { ctx, engine, latest } = await playTo(moment);
        const staleCallbacks = latest.map(({ onended }) => onended);

        action.act(engine, ctx);

        latest.forEach((source) => expectSilenced(source, moment.time));
        expectTransport(engine, action, moment.tick);
        await advance(ctx, 0.1);
        expect(attacksAfter(ctx, moment.time)).toEqual([]);

        if (action.replay) {
            await action.replay(engine, ctx);
            await advance(ctx, 0.15);
            staleCallbacks.forEach((callback) => callback?.());
            await advance(ctx, 0.05);
            expectSoundsOnce(ctx, moment.time);
        }
    });

    it.each(eachAction(AFTER_START))('keeps the fade $when on $by', async ({ moment, action }) => {
        const { ctx, engine, latest } = await playTo(moment);

        action.act(engine, ctx);

        latest.forEach((source) => expectFading(source, moment.time));
        expectTransport(engine, action, moment.tick);

        await action.replay?.(engine, ctx);
        await advance(ctx, 0.1);
        latest.forEach((source) => source.onended?.());
        expect(latest.map(({ output }) => output?.disconnected)).toEqual([true, true]);
        if (action.replay) {
            await advance(ctx, 0.1);
            expectSoundsOnce(ctx, moment.time);
        }
    });

    it.each(ACTIONS)('fades the sounding hand and silences the queued one on $name', async (action) => {
        const { ctx, engine, latest } = await playTo({ time: 0.07 }, 0);
        action.act(engine, ctx);
        expectFading(latest[0], 0.07);
        expectSilenced(latest[1], 0.07);
        expectTransport(engine, action, 0);
    });

    it.each([0.045, 0.07])('strikes a new attack once after a seek at %s s', async (time) => {
        const { ctx, engine } = await playTo({ time });
        engine.seek(SECOND_ATTACK);
        await advance(ctx, 0.2);
        expectSoundsOnce(ctx, time);
        for (const source of attacksAfter(ctx, time)) {
            expect(source.startedAt).toBeCloseTo(time + 0.03, 9);
        }
    });
});

describe('tempo edit during a held note', () => {
    const note = { t: 0, d: 1440, p: 60, h: 0 as const, v: 0.5 };
    const score = { ...silentScore(1), notes: [note] };

    const expectRelease = (source: MockSource | undefined, release: number, stop: number, velocity = note.v) => {
        const time = expect.closeTo(release, 3);
        expect(source?.output?.gain.value).toBeCloseTo(velocity ** 1.6, 6);
        expect(source?.output?.gain.targets).toEqual([
            { kind: 'set', target: velocity ** 1.6, time },
            { kind: 'target', target: 0, time },
        ]);
        expect(source?.stoppedAt).toBeCloseTo(stop, 3);
    };

    const endSources = (ctx: MockContext) => {
        for (const source of ctx.sources) {
            if (source.stoppedAt <= ctx.currentTime) {
                source.onended?.();
            }
        }
    };

    it.each([
        [240, 1.06, 1.41],
        [60, 2.56, 2.91],
    ])('at %i BPM releases at %f s and stops at %f s without a second attack', async (bpm, release, stop) => {
        const { ctx, engine } = makeEngine({ score, attackLagSec: 0.02 });
        await engine.play();
        ctx.currentTime = 0.58;
        engine.setBpm(bpm);

        expect(ctx.sources).toHaveLength(1);
        const [source] = ctx.sources;
        expect(source?.startedAt).toBeCloseTo(0.06, 3);
        expectRelease(source, release, stop);
        await advance(ctx, stop - ctx.currentTime - 0.01);
        endSources(ctx);
        expect(source?.output?.disconnected).toBe(false);
        await advance(ctx, 0.02);
        endSources(ctx);
        expect(source?.output?.disconnected).toBe(true);
        expect(ctx.sources).toHaveLength(1);
    });

    it('keeps both hand buses and velocities through consecutive edits', async () => {
        const left = { ...note, p: 48, h: 1 as const, v: 0.9 };
        const { ctx, engine } = makeEngine({ score: { ...score, notes: [note, left] } });
        await engine.play();
        const [rh, lh] = ctx.sources;
        ctx.currentTime = 0.33;
        engine.setBpm(60);
        expectRelease(rh, 2.83, 3.18, note.v);
        expectRelease(lh, 2.83, 3.18, left.v);
        ctx.currentTime = 0.83;
        expect(engine.getPositionTicks()).toBeCloseTo(480, 6);
        engine.setBpm(120);

        expect(ctx.sources).toHaveLength(2);
        expect(rh?.output?.output).toBe(ctx.gains[BUS_RH]);
        expect(lh?.output?.output).toBe(ctx.gains[BUS_LH]);
        expect(rh?.output?.disconnected).toBe(false);
        expect(lh?.output?.disconnected).toBe(false);
        expectRelease(rh, 1.83, 2.18, note.v);
        expectRelease(lh, 1.83, 2.18, left.v);
    });

    it('does not revive a note after a faster tempo brought its release forward', async () => {
        const { ctx, engine } = makeEngine({ score, attackLagSec: 0.02 });
        await engine.play();
        ctx.currentTime = 0.58;
        engine.setBpm(240);
        ctx.currentTime = 1.07;
        engine.setBpm(60);
        expectRelease(ctx.sources[0], 1.06, 1.41);
        expect(ctx.sources[0]?.stopTimes).toHaveLength(2);
    });

    it('preserves the original timing and leaves an ongoing release alone', async () => {
        const { ctx, engine } = makeEngine({ score, attackLagSec: 0.02 });
        await engine.play();
        const [source] = ctx.sources;
        expectRelease(source, 1.56, 1.91);
        ctx.currentTime = 1.7;
        engine.setBpm(60);
        expectRelease(source, 1.56, 1.91);
        expect(source?.stopTimes).toHaveLength(1);
    });

    it('keeps the 50 ms minimum duration when speeding up', async () => {
        const { ctx, engine } = makeEngine({ score: { ...score, notes: [{ ...note, d: 72 }] } });
        await engine.play();
        ctx.currentTime = 0.09;
        engine.setBpm(240);
        expectRelease(ctx.sources[0], 0.13, 0.48);
    });

    describe('tempo edits after a loop wrap', () => {
        const loop = { startTick: 0, endTick: 1920 };

        it('keeps the previous pass’s 50 ms note from stretching across the loop', async () => {
            const last = { ...note, t: 1860, d: 60 };
            const { ctx, engine } = makeEngine({ score: { ...score, notes: [last] }, bpm: 240 });
            engine.setLoop(loop);
            await engine.play();
            await advance(ctx, 1.075);
            ctx.currentTime = 1.085;
            engine.setBpm(120);

            expect(ctx.sources[0]?.stopTimes).toEqual([expect.closeTo(1.44875, 3)]);
            expectRelease(ctx.sources[0], 1.09875, 1.44875);
        });

        it('leaves a two-bar note started before looping alone and retimes its truncated repeat', async () => {
            const { ctx, engine } = makeEngine({ score: { ...silentScore(2), notes: [{ ...note, d: 3840 }] } });
            await engine.play();
            await advance(ctx, 0.58);
            engine.setLoop(loop);
            await advance(ctx, 2);
            engine.setBpm(121);

            expect(ctx.sources[0]?.stopTimes).toEqual([expect.closeTo(4.43, 3)]);
            expectRelease(ctx.sources[0], 4.08, 4.43);
            expectRelease(ctx.sources[1], 4.0676, 4.4176);
        });

        it('retimes the current downbeat queued before the wrap', async () => {
            const { ctx, engine } = makeEngine({ score });
            engine.setLoop(loop);
            await engine.play();
            await advance(ctx, 2.58);
            engine.setBpm(60);

            expect(ctx.sources).toHaveLength(2);
            expectRelease(ctx.sources[1], 4.58, 4.93);
        });
    });

    describe('cut short by the loop', () => {
        const loop = { startTick: 480, endTick: 1440 };
        const clipped = { ...silentScore(2), notes: [{ ...note, t: 480, d: 1920 }] };

        const playTo = async (time: number, attackLagSec = 0) => {
            const made = makeEngine({ score: clipped, attackLagSec });
            made.engine.setLoop(loop);
            await made.engine.play();
            await advance(made.ctx, time - 0.005);
            made.ctx.currentTime = time;
            return made;
        };

        const audible = (ctx: MockContext) => ctx.sources.filter((s) => (s.startedAt ?? Infinity) < s.stoppedAt);

        it.each([
            { name: 'slowing down', bpm: 60, lag: 0, release: 1.18, stop: 1.53, next: 1.18 },
            { name: 'speeding up', bpm: 240, lag: 0.02, release: 1.01, stop: 1.36, next: 1.01 },
        ])('releases at the moved loop end when $name with the wrap queued', async (trial) => {
            const { ctx, engine } = await playTo(0.98, trial.lag);
            const [held, queued] = ctx.sources;
            expect(ctx.sources).toHaveLength(2);
            expectRelease(held, 1.08 - trial.lag, 1.43 - trial.lag);
            expect(queued?.startedAt).toBeCloseTo(1.08 - trial.lag, 3);
            engine.setBpm(trial.bpm);

            expect(held?.startedAt).toBeCloseTo(0.08 - trial.lag, 3);
            expectRelease(held, trial.release, trial.stop);
            expect(queued?.stoppedAt).toBe(0.98);
            expect(queued?.output?.disconnected).toBe(true);
            await advance(ctx, 0.3);
            expect(audible(ctx)).toHaveLength(2);
            expect(audible(ctx)[1]?.startedAt).toBeCloseTo(trial.next, 3);
        });

        it('retimes the current pass after the wrap and leaves the fading pass alone', async () => {
            const { ctx, engine } = await playTo(1.18);
            const [fading, current] = ctx.sources;
            expectRelease(fading, 1.08, 1.43);
            expectRelease(current, 2.08, 2.43);
            const before = structuredClone([fading?.output?.gain.targets, fading?.stopTimes]);
            engine.setBpm(60);

            expect([fading?.output?.gain.targets, fading?.stopTimes]).toEqual(before);
            expect(ctx.sources).toHaveLength(2);
            expect(current?.startedAt).toBeCloseTo(1.08, 3);
            expectRelease(current, 2.98, 3.33);
        });

        it('follows small edits with the gain and moves the stop once it drifts a render block', async () => {
            const { ctx, engine } = await playTo(0.98);
            const [held] = ctx.sources;
            const stopMoves: number[] = [];
            for (const [i, bpm] of [121, 122, 123, 124].entries()) {
                ctx.currentTime = 0.98 + i * 0.01;
                engine.setBpm(bpm);
                const loopEnd = ctx.currentTime + ((loop.endTick - engine.getPositionTicks()) * 60) / (bpm * 480);
                const time = expect.closeTo(loopEnd, 6);
                expect(held?.output?.gain.targets).toEqual([
                    { kind: 'set', target: note.v ** 1.6, time },
                    { kind: 'target', target: 0, time },
                ]);
                expect(Math.abs((held?.stoppedAt ?? 0) - (loopEnd + 0.35))).toBeLessThan(128 / ctx.sampleRate);
                stopMoves.push((held?.stopTimes.length ?? 0) - 1);
            }
            expect(stopMoves).toEqual([0, 0, 0, 1]);
            await advance(ctx, 0.1);
            expect(audible(ctx)).toHaveLength(2);
        });

        it.each([
            { name: 'clearing', edited: null },
            { name: 'extending', edited: { startTick: 480, endTick: 2400 } },
        ])('keeps its original end tick after $name the loop', async ({ edited }) => {
            const { ctx, engine } = await playTo(0.58);
            engine.setLoop(edited);
            expectRelease(ctx.sources[0], 1.08, 1.43);
            engine.setBpm(60);

            expect(ctx.sources).toHaveLength(1);
            expectRelease(ctx.sources[0], 1.58, 1.93);
        });
    });

    it('retimes a sample already sounding in the attack lead before its beat', async () => {
        const { ctx, engine } = makeEngine({ score: { ...score, notes: [{ ...note, t: 480 }] }, attackLagSec: 0.02 });
        await engine.play();
        await advance(ctx, 0.57);
        engine.setBpm(240);
        expect(ctx.sources).toHaveLength(1);
        expect(ctx.sources[0]?.startedAt).toBeCloseTo(0.56, 3);
        expectRelease(ctx.sources[0], 1.305, 1.655);
    });

    it('includes future tempo changes and holds in the remaining duration', async () => {
        const tempos = [
            { tick: 0, bpm: 120 },
            { tick: 960, bpm: 60 },
        ];
        const holds = [{ tick: 960, beats: 1 }];
        const { ctx, engine } = makeEngine({ score: { ...score, tempos, holds }, attackLagSec: 0.02 });
        await engine.play();
        ctx.currentTime = 0.58;
        engine.setBpm(240);
        expectRelease(ctx.sources[0], 1.81, 2.16);
    });
});

describe('tempo edit while a chord attack is under way', () => {
    const CHORD = [60, 63, 66, 69];
    const chordAt = (t: number) => CHORD.map((p) => ({ p, t, d: 240, h: 0 as const }));
    const HELD = { p: 48, t: 0, d: 960, h: 1 as const };
    const LAG: Record<number, number> = { 45: 0.021, 51: 0.01, 57: 0.018, 63: 0.025, 69: 0.025, 78: 0.02 };

    const playTo = async (
        time: number,
        options: {
            bpm: number;
            notes?: typeof tinyScore.notes;
            loop?: LoopRegion;
            holds?: typeof tinyScore.holds;
            click?: boolean;
        },
    ) => {
        const buffers = fakeBuffers();
        for (const [midi, lag] of Object.entries(LAG)) {
            buffers.get(Number(midi))!.attackLagSec = lag;
        }
        const notes = options.notes ?? [HELD, ...chordAt(480)];
        const score = { ...silentScore(4), notes, holds: options.holds };
        const { ctx, engine } = makeEngine({ score, bpm: options.bpm, buffers });
        engine.setMetronome(options.click ?? true);
        engine.setLoop(options.loop ?? null);
        await engine.play();
        await advance(ctx, time);
        return { ctx, engine };
    };

    const playWithLateTimer = async (options: Parameters<typeof playTo>[1]) => {
        const made = await playTo(0, options);
        made.ctx.currentTime = 0.465;
        await vi.advanceTimersByTimeAsync(25);
        made.ctx.currentTime = 0.47;
        return made;
    };

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));
    const started = <T extends MockSource | MockOscillator>(nodes: T[], until: number) =>
        nodes
            .filter((n) => n.startedAt !== null && n.startedAt < Math.min(n.stoppedAt, until))
            .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

    const heard = (ctx: MockContext) =>
        started(ctx.sources, ctx.currentTime)
            .map((s): [number, number] => [pitchOf(s), (s.startedAt ?? NaN) + (LAG[pitchOf(s)] ?? 0)])
            .sort(([a, at], [b, bt]) => (Math.abs(at - bt) < 1e-6 ? a - b : at - bt));
    const at = (time: number, pitches = CHORD) => pitches.map((p) => [p, expect.closeTo(time, 4)]);
    const clicks = (ctx: MockContext) => started(ctx.oscillators, ctx.currentTime).map((o) => o.startedAt);
    const near = (...times: number[]) => times.map((time) => expect.closeTo(time, 4));

    it.each([
        { from: 150, to: 75, edit: 0.46, beat: 0.48, next: 1.28, chordEnd: 0.88 },
        { from: 240, to: 40, edit: 0.306, beat: 0.33, next: 1.83, chordEnd: 1.08 },
    ])('keeps the chord and click together from $from to $to BPM', async ({ from, to, edit, beat, next, chordEnd }) => {
        const { ctx, engine } = await playTo(edit, { bpm: from });
        engine.setBpm(to);
        await advance(ctx, next + 0.01 - edit);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(beat)]);
        expect(clicks(ctx)).toEqual(near(0.08, beat, next));
        for (const source of started(ctx.sources, Infinity)) {
            const pitch = pitchOf(source);
            const release = pitch === HELD.p ? next : chordEnd - (LAG[pitch] ?? 0);
            expect(source.output?.gain.targets.at(-1)).toEqual({
                kind: 'target',
                target: 0,
                time: expect.closeTo(release, 4),
            });
            expect(source.stoppedAt).toBeCloseTo(release + 0.35, 4);
        }
    });

    it('keeps neighbouring ticks in order when speeding up', async () => {
        const notes = [
            HELD,
            { p: 72, t: 475, d: 240, h: 0 as const },
            ...chordAt(480),
            { p: 75, t: 485, d: 240, h: 0 as const },
        ];
        const { ctx, engine } = await playTo(0.46, { bpm: 150, notes });
        engine.setBpm(240);
        await advance(ctx, 0.3);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.47583, [72]), ...at(0.48), ...at(0.4826, [75])]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.48, 0.73));
    });

    it.each([
        { name: 'a tempo change', edit: (engine: PlaybackEngine) => engine.setBpm(75), end: 1.48 },
        {
            name: 'a loop edit',
            edit: (engine: PlaybackEngine) => engine.setLoop({ startTick: 0, endTick: 1920 }),
            end: 1.36571,
        },
    ])('sustains the chord when $name lands exactly on its attack', async ({ edit, end }) => {
        const { ctx, engine } = await playTo(1.06, { bpm: 105, notes: chordAt(840) });
        ctx.currentTime = 1.08;
        edit(engine);
        await advance(ctx, 0.5);

        expect(heard(ctx)).toEqual(at(1.08));
        for (const source of started(ctx.sources, ctx.currentTime)) {
            const release = end - (LAG[pitchOf(source)] ?? 0);
            expect(source.output?.gain.targets.at(-1)?.time).toBeCloseTo(release, 4);
            expect(source.stoppedAt).toBeCloseTo(release + 0.35, 4);
        }
    });

    it.each([
        { to: 75, after: 0.6 },
        { to: 240, after: 1.92 },
    ])('moves the cursor on without a jump when changing to $to BPM', async ({ to, after }) => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150 });
        expect(engine.getPositionTicks()).toBeCloseTo(456, 6);
        engine.setBpm(to);
        for (let ms = 460; ms <= 520; ms += 5) {
            ctx.currentTime = ms / 1000;
            const expected = ms <= 480 ? 456 + (ms - 460) * 1.2 : 480 + (ms - 480) * after;
            const { tick, seconds, bpm } = engine.getPosition();
            expect(tick).toBeCloseTo(expected, 6);
            expect((seconds * bpm * 480) / 60).toBeCloseTo(expected, 6);
        }
    });

    it('keeps the chord whole through a second tempo change', async () => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150 });
        engine.setBpm(75);
        ctx.currentTime = 0.47;
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBeCloseTo(468, 6);
        await advance(ctx, 1.02);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.48)]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.48, 1.48));
    });

    it('keeps the chord whole through three tempo changes', async () => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150 });
        engine.setBpm(75);
        ctx.currentTime = 0.47;
        engine.setBpm(60);
        ctx.currentTime = 0.475;
        engine.setBpm(240);
        expect(engine.getPositionTicks()).toBeCloseTo(474, 6);
        await advance(ctx, 0.52);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.48)]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.48, 0.73, 0.98));
    });

    it.each([
        { from: 150, to: 75, edit: 0.46, early: [63], beat: 0.48, next: 1.28 },
        { from: 240, to: 40, edit: 0.306, early: [63], beat: 0.33, next: 1.83 },
        { from: 150, to: 75, edit: 0.465, early: [57, 63], beat: 0.48, next: 1.28 },
    ])('keeps both hands together from $from to $to BPM once $early started', async (trial) => {
        const { from, to, edit, early, beat, next } = trial;
        const left = [51, 57];
        const pitches = [...left, 60, 63];
        const notes = pitches.map((p) => ({ p, t: 480, d: 240, h: left.includes(p) ? (1 as const) : (0 as const) }));
        const { ctx, engine } = await playTo(edit, { bpm: from, notes });
        expect(heard(ctx).map(([pitch]) => pitch)).toEqual(early);
        engine.setBpm(to);
        await advance(ctx, next + 0.01 - edit);

        expect(heard(ctx)).toEqual(at(beat, pitches));
        expect(clicks(ctx)).toEqual(near(0.08, beat, next));
        for (const source of started(ctx.sources, Infinity)) {
            expect(source.output?.output).toBe(ctx.gains[left.includes(pitchOf(source)) ? BUS_LH : BUS_RH]);
        }
    });

    it('extends over a later attack that starts before the first one lands', async () => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150, notes: [HELD, ...chordAt(480), ...chordAt(492)] });
        engine.setBpm(75);
        ctx.currentTime = 0.478;
        engine.setBpm(240);
        await advance(ctx, 0.3);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.48), ...at(0.5)]);
    });

    it('uses the requested tempo for the same chord on the next loop pass', async () => {
        const loop = { startTick: 0, endTick: 1920 };
        const { ctx, engine } = await playTo(0.46, { bpm: 150, loop });
        engine.setBpm(75);
        await advance(ctx, 4);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.48), ...at(2.88, [48]), ...at(3.68)]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.48, 1.28, 2.08, 2.88, 3.68));
    });

    it.each([
        { name: 'in the same instant', edit: 0.306 },
        { name: '4 ms later', edit: 0.31 },
    ])('repeats a loop set $name in exactly 3 s a pass at 40 BPM', async ({ edit }) => {
        const { ctx, engine } = await playTo(0.306, { bpm: 240 });
        engine.setBpm(40);
        ctx.currentTime = edit;
        engine.setLoop({ startTick: 0, endTick: 960 });
        await advance(ctx, 10.84 - edit);

        const returns = [1.83, 4.83, 7.83];
        expect(heard(ctx)).toEqual([
            ...at(0.08, [48]),
            ...at(0.33),
            ...returns.flatMap((time) => [...at(time, [48]), ...at(time + 1.5)]),
            ...at(10.83, [48]),
        ]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.33, ...returns.flatMap((time) => [time, time + 1.5]), 10.83));
    });

    it.each([
        { name: 'in the same instant', edit: 0.46, entry: 0.51 },
        { name: '5 ms later', edit: 0.465, entry: 0.515 },
    ])('drops the old timing on a seek $name and silences the partners still pending', async ({ edit, entry }) => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150 });
        engine.setBpm(75);
        ctx.currentTime = edit;
        engine.seek(480);
        expect(engine.getPositionTicks()).toBe(480);
        await advance(ctx, 0.9);

        const struck = heard(ctx).filter(([pitch]) => pitch !== 48);
        expect(struck).toEqual([...at(0.48, [63, 69]), ...at(entry)]);
        expect(clicks(ctx)).toEqual(near(0.08, entry, entry + 0.8));
    });

    it.each([
        {
            name: 'pausing',
            halt: (engine: PlaybackEngine) => engine.pause(),
            tick: 462,
            beats: [0.11, 0.91],
        },
        {
            name: 'stopping',
            halt: (engine: PlaybackEngine) => engine.stop(),
            tick: 0,
            beats: [0.08, 0.88, 1.68],
        },
    ])('silences pending partners on $name and strikes the chord once on replay', async ({ halt, tick, beats }) => {
        const { ctx, engine } = await playTo(0.46, { bpm: 150 });
        engine.setBpm(75);
        ctx.currentTime = 0.465;
        halt(engine);
        await advance(ctx, 0.5);
        expect(engine.getPosition().tick).toBeCloseTo(tick, 6);
        expect(engine.getPosition().bpm).toBe(75);
        const before = [...at(0.08, [48]), ...at(0.48, [63, 69])];
        expect(heard(ctx)).toEqual(before);
        expect(clicks(ctx)).toEqual(near(0.08));

        const replay = ctx.currentTime;
        const chord = replay + 0.08 + ((480 - tick) * 60) / (75 * 480);
        await engine.play();
        await advance(ctx, 1.7);

        expect(heard(ctx)).toEqual([...before, ...at(replay + 0.08, [48]), ...at(chord)]);
        expect(clicks(ctx)).toEqual(near(0.08, ...beats.map((beat) => replay + beat)));
    });

    it.each([
        { name: 'a loop edit', edit: (engine: PlaybackEngine) => engine.setLoop({ startTick: 0, endTick: 1920 }) },
        {
            name: 'a metronome toggle',
            edit: (engine: PlaybackEngine) => {
                engine.setMetronome(false);
                engine.setMetronome(true);
            },
        },
    ])('keeps notes short of the started chord through $name', async ({ edit }) => {
        const notes = [HELD, { p: 72, t: 475, d: 240, h: 0 as const }, ...chordAt(480)];
        const { ctx, engine } = await playTo(0.46, { bpm: 150, notes });
        engine.setBpm(75);
        ctx.currentTime = 0.465;
        edit(engine);
        await advance(ctx, 0.9);

        expect(heard(ctx)).toEqual([...at(0.08, [48]), ...at(0.47583, [72]), ...at(0.48)]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.48, 1.28));
    });

    it('enters on time when the opening chord has already started', async () => {
        const { ctx, engine } = await playTo(0, { bpm: 150, notes: chordAt(0) });
        ctx.currentTime = 0.06;
        engine.setBpm(75);
        ctx.currentTime = 0.07;
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBe(0);
        await advance(ctx, 1.05);

        expect(heard(ctx)).toEqual(at(0.08));
        expect(clicks(ctx)).toEqual(near(0.08, 1.08));
    });

    it('resumes the rest of a hold when its chord has already started', async () => {
        const { ctx, engine } = await playTo(0.68, { bpm: 150, holds: [{ tick: 480, beats: 1 }] });
        engine.pause();
        const before = ctx.sources.length;
        const resumedAt = ctx.currentTime;
        await engine.play();
        ctx.currentTime = resumedAt + 0.06;
        engine.setBpm(75);
        ctx.currentTime = resumedAt + 0.08;
        expect(engine.getPositionTicks()).toBe(480);
        ctx.currentTime += 0.4;
        expect(engine.getPositionTicks()).toBeCloseTo(480, 6);
        ctx.currentTime += 0.1;
        expect(engine.getPositionTicks()).toBeCloseTo(540, 6);

        const resumed = started(ctx.sources.slice(before), Infinity).filter((s) => pitchOf(s) !== HELD.p);
        expect(resumed.map((s) => (s.startedAt ?? NaN) + (LAG[pitchOf(s)] ?? 0))).toEqual(
            near(...CHORD.map(() => resumedAt + 0.08)),
        );
    });

    it.each([
        { name: 'after the chord', wait: 0.44, tick: 3014.4, next: 3.08 },
        { name: 'while the chord is still starting', wait: 0.01, tick: 2860.8, next: 3.13 },
    ])('goes back exactly one bar when the loop is shortened $name', async ({ wait, tick, next }) => {
        const notes = [
            { p: 54, t: 480, d: 120, h: 0 as const },
            { p: 72, t: 1440, d: 120, h: 0 as const },
            ...chordAt(2880),
        ];
        const { ctx, engine } = await playTo(1.56, { bpm: 240, loop: { startTick: 0, endTick: 3840 }, notes });
        engine.setBpm(40);
        if (wait > 0.025) {
            await advance(ctx, wait);
        } else {
            ctx.currentTime += wait;
        }
        const before = ctx.sources.length;
        expect(engine.getPositionTicks()).toBeCloseTo(tick, 4);
        engine.setLoop({ startTick: 0, endTick: 1920 });
        expect(engine.getPositionTicks()).toBeCloseTo(tick - 1920, 4);
        await advance(ctx, next + 0.05 - ctx.currentTime);

        const struck = started(ctx.sources.slice(before), ctx.currentTime).filter((s) => !CHORD.includes(pitchOf(s)));
        expect(struck.map((s) => [pitchOf(s), s.startedAt])).toEqual(at(next, [72]));
    });

    it.each([
        { to: 75, neighbour: 0.49833, next: 1.29 },
        { to: 240, neighbour: 0.4926, next: 0.74 },
    ])('waits for voices that started late when changing to $to BPM', async ({ to, neighbour, next }) => {
        const notes = [...chordAt(480), { p: 75, t: 485, d: 240, h: 0 as const }];
        const { ctx, engine } = await playWithLateTimer({ bpm: 150, notes });
        engine.setBpm(to);
        const ticks = [470, 475, 480, 485, 490].map((ms) => {
            ctx.currentTime = ms / 1000;
            return engine.getPositionTicks();
        });
        expect(ticks).toEqual([468, 474, 480, 480, 480].map((tick) => expect.closeTo(tick, 6)));
        await advance(ctx, next + 0.01 - ctx.currentTime);

        expect(heard(ctx)).toEqual([...at(0.49), ...at(neighbour, [75])]);
        expect(clicks(ctx)).toEqual(near(0.08, 0.49, next));
    });

    it('keeps a late chord whole through a second tempo change while the cursor waits for it', async () => {
        const { ctx, engine } = await playWithLateTimer({
            bpm: 150,
            notes: chordAt(480),
            holds: [{ tick: 480, beats: 1 }],
        });
        engine.setBpm(75);
        ctx.currentTime = 0.485;
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBe(480);
        await advance(ctx, 2.02);

        expect(heard(ctx)).toEqual(at(0.49));
        expect(clicks(ctx)).toEqual(near(0.08, 0.49, 2.49));
    });

    it('keeps two close chords whole when both started late', async () => {
        const { ctx, engine } = await playWithLateTimer({ bpm: 150, notes: [...chordAt(480), ...chordAt(492)] });
        engine.setBpm(75);
        ctx.currentTime = 0.485;
        engine.setBpm(60);
        await advance(ctx, 0.3);

        expect(heard(ctx).map(([, time]) => time)).toEqual(near(...Array<number>(8).fill(0.49)));
        expect(clicks(ctx)).toEqual(near(0.08, 0.49));
    });

    describe('when a later tick is heard before the late chord', () => {
        const notes = [
            ...chordAt(480),
            { p: 78, t: 485, d: 240, h: 0 as const },
            { p: 72, t: 487, d: 240, h: 0 as const },
        ];

        it.each([75, 149, 240])('keeps the next note behind the chord when changing to %i BPM', async (to) => {
            const { ctx, engine } = await playWithLateTimer({ bpm: 150, notes });
            engine.setBpm(to);
            await advance(ctx, 0.3);

            const next = 0.49 + (2 * 60) / (to * 480);
            expect(heard(ctx)).toEqual([...at(0.485, [78]), ...at(0.49), ...at(next, [72])]);
            expect(clicks(ctx).slice(0, 2)).toEqual(near(0.08, 0.49));
        });

        it('keeps every voice and the click through a second tempo change', async () => {
            const { ctx, engine } = await playWithLateTimer({ bpm: 150, notes });
            engine.setBpm(149);
            ctx.currentTime = 0.487;
            engine.setBpm(148);
            expect(engine.getPositionTicks()).toBe(480);
            await advance(ctx, 0.3);

            const next = 0.49 + (2 * 60) / (148 * 480);
            expect(heard(ctx)).toEqual([...at(0.485, [78]), ...at(0.49), ...at(next, [72])]);
            expect(clicks(ctx)).toEqual(near(0.08, 0.49));
        });

        it.each([
            { name: 'one tempo change', second: false },
            { name: 'two tempo changes', second: true },
        ])('keeps the chord and click on the later tick together through $name', async ({ second }) => {
            const { ctx, engine } = await playWithLateTimer({
                bpm: 150,
                notes: [
                    ...chordAt(470),
                    { p: 72, t: 480, d: 240, h: 0 as const },
                    { p: 78, t: 480, d: 240, h: 0 as const },
                ],
            });
            engine.setBpm(75);
            if (second) {
                ctx.currentTime = 0.487;
                engine.setBpm(240);
                expect(engine.getPositionTicks()).toBe(470);
            }
            await advance(ctx, 0.24);

            expect(heard(ctx)).toEqual([...at(0.485, [72, 78]), ...at(0.49)]);
            expect(clicks(ctx)).toEqual(near(0.08, 0.485));
        });
    });

    describe('tempo edit during a prequeued loop return', () => {
        const LOOP = { startTick: 0, endTick: 1920 };
        const pair = (t: number, lh = 45, rh = 60) => [
            { p: lh, t, d: 360, h: 1 as const },
            { p: rh, t, d: 360, h: 0 as const },
        ];
        const secondsPerTick = (bpm: number) => 60 / (bpm * 480);

        const playToReturn = async (edit: number, options: Partial<Parameters<typeof playTo>[1]> = {}) => {
            const made = await playTo(2.05, { bpm: 120, loop: LOOP, notes: pair(0), ...options });
            made.ctx.currentTime = edit;
            return made;
        };
        const runTo = (ctx: MockContext, time: number) => advance(ctx, time - ctx.currentTime);
        const heardAfter = (ctx: MockContext, time: number) => heard(ctx).filter(([, attack]) => attack > time);
        const clicksAfter = (ctx: MockContext, time: number) => clicks(ctx).filter((click) => (click ?? 0) > time);
        const accents = (ctx: MockContext) =>
            started(ctx.oscillators, ctx.currentTime)
                .filter((o) => o.frequency.value === 1800)
                .map((o) => o.startedAt);
        const cursorAt = (ctx: MockContext, engine: PlaybackEngine, times: number[]) =>
            times.map((time) => {
                ctx.currentTime = time;
                return engine.getPositionTicks();
            });
        const ticksNear = (...ticks: number[]) => ticks.map((tick) => expect.closeTo(tick, 4));

        it.each([{ to: 60 }, { to: 210 }])('lands the return together, then plays on at $to BPM', async ({ to }) => {
            const { ctx, engine } = await playToReturn(2.065);
            expect(heardAfter(ctx, 2)).toEqual(at(2.08, [45]));
            engine.setBpm(to);
            const perTick = secondsPerTick(to);
            expect(cursorAt(ctx, engine, [2.065, 2.07, 2.079, 2.08, 2.09])).toEqual(
                ticksNear(1905.6, 1910.4, 1919.04, 0, 0.01 / perTick),
            );

            const nextReturn = 2.08 + 1920 * perTick;
            await runTo(ctx, nextReturn - 0.001);
            expect(cursorAt(ctx, engine, [nextReturn - 0.001, nextReturn])).toEqual(
                ticksNear(1920 - 0.001 / perTick, 0),
            );
            await runTo(ctx, nextReturn + 480 * perTick + 0.01);

            expect(heardAfter(ctx, 2)).toEqual([...at(2.08, [45, 60]), ...at(nextReturn, [45, 60])]);
            expect(clicksAfter(ctx, 2)).toEqual(near(...[0, 1, 2, 3, 4, 5].map((beat) => 2.08 + beat * 480 * perTick)));
            expect(accents(ctx)).toEqual(near(0.08, 2.08, nextReturn));
            const returning = started(ctx.sources, 2.09).slice(-2);
            expect(returning.map(pitchOf)).toEqual([45, 60]);
            for (const source of returning) {
                const release = 2.08 + 360 * perTick - (LAG[pitchOf(source)] ?? 0);
                expect(source.output?.gain.targets.at(-1)?.time).toBeCloseTo(release, 4);
            }
        });

        describe.each([
            { lead: 'left', lh: 63, rh: 51 },
            { lead: 'right', lh: 51, rh: 63 },
        ])('returning to tick 480 with the $lead hand starting first', ({ lh, rh }) => {
            it.each<{ when: string; edits: Array<[time: number, bpm: number]>; beat: number; next: number }>([
                { when: 'before either starts', edits: [[1.5, 60]], beat: 1.66, next: 4.66 },
                { when: 'before either starts', edits: [[1.5, 150]], beat: 1.564, next: 2.764 },
                { when: 'between the starts', edits: [[1.56, 60]], beat: 1.58, next: 4.58 },
                { when: 'between the starts', edits: [[1.56, 240]], beat: 1.58, next: 2.33 },
                { when: 'after both started', edits: [[1.575, 60]], beat: 1.58, next: 4.58 },
                { when: 'after both started', edits: [[1.575, 240]], beat: 1.58, next: 2.33 },
                { when: 'after the downbeat', edits: [[1.6, 60]], beat: 1.58, next: 4.56 },
                { when: 'after the downbeat', edits: [[1.6, 240]], beat: 1.58, next: 2.34 },
                {
                    when: 'repeatedly before the downbeat',
                    edits: [
                        [1.56, 40],
                        [1.566, 210],
                        [1.575, 240],
                    ],
                    beat: 1.58,
                    next: 2.33,
                },
            ])('strikes each hand once for edits $when: $edits', async ({ edits, beat, next }) => {
                const loop = { startTick: 480, endTick: 1920 };
                const { ctx, engine } = await playTo(1.475, { bpm: 120, loop, notes: pair(480, lh, rh) });
                for (const [time, bpm] of edits) {
                    await runTo(ctx, time);
                    const before = engine.getPositionTicks();
                    engine.setBpm(bpm);
                    expect(engine.getPositionTicks()).toBeCloseTo(before, 4);
                }
                if (ctx.currentTime < beat) {
                    await runTo(ctx, beat);
                    expect(engine.getPositionTicks()).toBeCloseTo(480, 4);
                }
                await runTo(ctx, next + 0.01);

                expect(heard(ctx)).toEqual([0.08, beat, next].flatMap((time) => at(time, [51, 63])));
                expect(clicks(ctx).filter((time) => Math.abs((time ?? 0) - beat) < 0.01)).toEqual(near(beat));
                for (const source of started(ctx.sources, Infinity)) {
                    expect(source.output?.output).toBe(ctx.gains[pitchOf(source) === lh ? BUS_LH : BUS_RH]);
                }
            });
        });

        describe('when a note just after the loop start has already started', () => {
            const notes = [...pair(0, 54, 60), ...pair(12, 63, 72), { p: 75, t: 24, d: 240, h: 0 as const }];
            const playToEarlyNote = async () => {
                const made = await playTo(1.05, { bpm: 240, loop: LOOP, notes });
                made.ctx.currentTime = 1.07;
                expect(heardAfter(made.ctx, 1)).toEqual(at(1.08625, [63]));
                return made;
            };
            const expectTwoReturns = async (ctx: MockContext, bpm: number) => {
                const perTick = secondsPerTick(bpm);
                const next = 1.08625 + 1908 * perTick;
                await runTo(ctx, next + 24 * perTick + 0.001);
                expect(heardAfter(ctx, 1)).toEqual([
                    ...at(1.08, [54, 60]),
                    ...at(1.08625, [63, 72]),
                    ...at(1.08625 + 12 * perTick, [75]),
                    ...at(next, [54, 60]),
                    ...at(next + 12 * perTick, [63, 72]),
                    ...at(next + 24 * perTick, [75]),
                ]);
                expect(clicksAfter(ctx, 1)).toEqual(
                    near(1.08, ...[468, 948, 1428, 1908].map((ticks) => 1.08625 + ticks * perTick)),
                );
            };

            it.each([{ to: 60 }, { to: 300 }])('keeps the opening in order at $to BPM', async ({ to }) => {
                const { ctx, engine } = await playToEarlyNote();
                engine.setBpm(to);
                expect(cursorAt(ctx, engine, [1.075, 1.08, 1.085])).toEqual(ticksNear(1910.4, 0, 9.6));
                await expectTwoReturns(ctx, to);
            });

            it.each([
                { name: 'a second tempo change', edit: (engine: PlaybackEngine) => engine.setBpm(60) },
                { name: 'setting the same loop', edit: (engine: PlaybackEngine) => engine.setLoop({ ...LOOP }) },
                {
                    name: 'a metronome toggle',
                    edit: (engine: PlaybackEngine) => {
                        engine.setMetronome(false);
                        engine.setMetronome(true);
                    },
                },
            ])('keeps the opening in order through $name', async ({ edit }) => {
                const { ctx, engine } = await playToEarlyNote();
                engine.setBpm(60);
                ctx.currentTime = 1.075;
                edit(engine);
                expect(cursorAt(ctx, engine, [1.08])).toEqual(ticksNear(0));
                await expectTwoReturns(ctx, 60);
            });

            it('returns to a moved loop start at the requested tempo', async () => {
                const { ctx, engine } = await playToEarlyNote();
                engine.setBpm(60);
                engine.setLoop({ startTick: 480, endTick: 1920 });
                expect(cursorAt(ctx, engine, [1.08, 1.085])).toEqual(ticksNear(480, 482.4));
                await runTo(ctx, 4.09);
                expect(clicksAfter(ctx, 1)).toEqual(near(1.08, 2.08, 3.08, 4.08));
            });
        });

        it.each([
            { name: 'a returning voice', notes: pair(0, 60, 63), beat: 2.09 },
            {
                name: 'a returning voice and a later-sounding last note',
                notes: [...pair(0, 57, 60), { p: 63, t: 1915, d: 5, h: 0 as const }],
                beat: 2.083,
            },
        ])('waits for $name that started late', async ({ notes, beat }) => {
            const { ctx, engine } = await playTo(1.95, { bpm: 120, loop: LOOP, notes });
            ctx.currentTime = 2.065;
            await vi.advanceTimersByTimeAsync(25);
            ctx.currentTime = 2.067;
            engine.setBpm(60);
            expect(cursorAt(ctx, engine, [beat])).toEqual(ticksNear(0));
            await runTo(ctx, beat + 4.001);

            const returning = notes.filter(({ t }) => t === 0).map(({ p }) => p);
            const struck = heardAfter(ctx, 2).filter(([pitch]) => returning.includes(pitch));
            expect(struck).toEqual([...at(beat, returning), ...at(beat + 4, returning)]);
            expect(heardAfter(ctx, 2).filter(([, time]) => time < 3)).toHaveLength(notes.length);
            expect(clicksAfter(ctx, 2)).toEqual(near(...[0, 1, 2, 3, 4].map((beats) => beat + beats)));
        });

        describe('when voices that started late are heard around the return', () => {
            const note = (p: number, t: number, d = 240) => ({ p, t, d, h: p < 60 ? (1 as const) : (0 as const) });
            const spokenAfter = (ctx: MockContext, time: number) =>
                started(ctx.sources, ctx.currentTime)
                    .map((source) => ({
                        pitch: pitchOf(source),
                        time: (source.startedAt ?? NaN) + (LAG[pitchOf(source)] ?? 0),
                        releasedAt: source.output?.gain.targets.find(({ target }) => target === 0)?.time ?? Infinity,
                    }))
                    .filter((voice) => voice.time > time && voice.releasedAt > voice.time)
                    .map((voice) => [voice.pitch, voice.time] as const)
                    .sort(([a, at], [b, bt]) => (Math.abs(at - bt) < 1e-6 ? a - b : at - bt));
            const dragTempo = async (notes: typeof tinyScore.notes, edit: number) => {
                const made = await playTo(5.955, { bpm: 40, loop: LOOP, notes });
                made.engine.setBpm(240);
                made.ctx.currentTime = edit;
                made.engine.setBpm(60);
                return made;
            };
            const stallBeforeReturn = async (notes: typeof tinyScore.notes) => {
                const made = await playTo(1.95, { bpm: 120, loop: LOOP, notes });
                made.ctx.currentTime = 2.065;
                await vi.advanceTimersByTimeAsync(25);
                return made;
            };
            const LATE_LAST_CHORD = [note(57, 0), note(60, 0), note(63, 1915, 5), note(66, 1915, 5)];

            it('strikes the notes still waiting before the return no later than its downbeat', async () => {
                const notes = [note(51, 0), note(48, 1915), note(63, 1915), note(72, 1918)];
                const { ctx, engine } = await stallBeforeReturn(notes);
                ctx.currentTime = 2.071;
                engine.setBpm(60);
                expect(cursorAt(ctx, engine, [2.07997, 2.08001])).toEqual([1915, expect.closeTo(0, 1)]);
                await runTo(ctx, 2.15);

                expect(spokenAfter(ctx, 2)).toEqual([...at(2.08, [48, 51, 72]), ...at(2.09, [63])]);
                expect(clicksAfter(ctx, 2)).toEqual(near(2.08));
            });

            it.each([
                { when: 'before the return', edit: 2.075 },
                { when: 'on the return', edit: 2.083 - 5e-10 },
                { when: 'between the return and the late voice', edit: 2.084 },
            ])('keeps the last chord through a second tempo change $when', async ({ edit }) => {
                const { ctx, engine } = await stallBeforeReturn(LATE_LAST_CHORD);
                ctx.currentTime = 2.067;
                engine.setBpm(60);
                ctx.currentTime = edit;
                engine.setBpm(120);
                await runTo(ctx, 2.15);

                expect(spokenAfter(ctx, 2)).toEqual([...at(2.083, [57, 60, 66]), ...at(2.09, [63])]);
                expect(clicksAfter(ctx, 2)).toEqual(near(2.083));
            });

            it.each([
                { name: 'cleared', loop: null },
                { name: 'extended', loop: { startTick: 0, endTick: 3840 } },
            ])('plays the last chord, then the next beat, when the loop is $name', async ({ loop }) => {
                const { ctx, engine } = await stallBeforeReturn([...LATE_LAST_CHORD, note(72, 1920), note(75, 1921)]);
                ctx.currentTime = 2.067;
                engine.setBpm(60);
                ctx.currentTime = 2.068;
                engine.setLoop(loop);
                await runTo(ctx, 2.15);

                expect(spokenAfter(ctx, 2.0831)).toEqual([...at(2.09, [63, 66, 72]), ...at(2.09208, [75])]);
                expect(clicksAfter(ctx, 2)).toEqual(near(2.09));
            });

            it.each([
                { when: 'once', edits: [] },
                { when: 'again before the downbeat', edits: [5.979] },
                { when: 'again on both sides of the downbeat', edits: [5.979, 5.981] },
            ])('strikes the opening once and in order when the tempo changes $when', async ({ edits }) => {
                const { ctx, engine } = await dragTempo([note(63, 0), note(51, 5), note(72, 5)], 5.97);
                for (const edit of edits) {
                    ctx.currentTime = edit;
                    engine.setBpm(120);
                }
                await runTo(ctx, 6.03);

                expect(spokenAfter(ctx, 5.95)).toEqual([...at(5.97844, [51]), ...at(5.98, [63]), ...at(5.9826, [72])]);
                expect(clicksAfter(ctx, 5.95)).toEqual(near(5.98));
            });

            it('returns the cursor to the loop start when a later note is heard before the downbeat', async () => {
                const { ctx, engine } = await dragTempo([note(63, 0), note(51, 5), note(72, 5)], 5.97);
                expect(cursorAt(ctx, engine, [5.9799, 5.98, 5.981])).toEqual(ticksNear(1920, 0, 1.92));
            });

            it('returns the cursor to the loop start and keeps the notes after it in order', async () => {
                const notes = [note(63, 0), note(72, 6), note(75, 18), note(69, 20), note(66, 30)];
                const { ctx, engine } = await dragTempo(notes, 5.965);
                expect(cursorAt(ctx, engine, [5.98, 5.982])).toEqual(ticksNear(0, 3.84));
                await runTo(ctx, 6.03);

                expect(spokenAfter(ctx, 5.95)).toEqual([
                    ...at(5.98, [63]),
                    ...at(5.98313, [72]),
                    ...at(5.98625, [69, 75]),
                    ...at(5.98625 + 10 / 480, [66]),
                ]);
            });

            it('pauses on the late downbeat and resumes with every opening note', async () => {
                const notes = [note(63, 0), note(72, 6), note(69, 20)];
                const { ctx, engine } = await dragTempo(notes, 5.965);
                ctx.currentTime = 5.98;
                engine.pause();
                expect(engine.getPositionTicks()).toBeCloseTo(0, 4);
                await runTo(ctx, 6.5);
                await engine.play();
                await runTo(ctx, 6.7);
                expect(spokenAfter(ctx, 6.5).map(([pitch]) => pitch)).toEqual([63, 72, 69]);
            });
        });

        it('releases a held note at the return and leaves out the note on the loop end', async () => {
            const notes = [
                ...pair(0),
                { p: 48, t: 960, d: 1920, h: 1 as const },
                { p: 72, t: 1915, d: 240, h: 0 as const },
                { p: 75, t: 1920, d: 240, h: 0 as const },
            ];
            const { ctx, engine } = await playToReturn(2.065, { notes });
            engine.setBpm(60);
            await runTo(ctx, 2.5);

            expect(heardAfter(ctx, 2)).toEqual([...at(2.07479, [72]), ...at(2.08, [45, 60])]);
            const held = ctx.sources.find((s) => pitchOf(s) === 48);
            expect(held?.output?.gain.targets.at(-1)?.time).toBeCloseTo(2.08, 4);
            expect(held?.stoppedAt).toBeCloseTo(2.43, 4);
        });

        it('keeps both hands together with the click off', async () => {
            const { ctx, engine } = await playToReturn(2.065, { click: false });
            engine.setBpm(60);
            expect(cursorAt(ctx, engine, [2.08])).toEqual(ticksNear(0));
            await runTo(ctx, 6.09);

            expect(heardAfter(ctx, 2)).toEqual([...at(2.08, [45, 60]), ...at(6.08, [45, 60])]);
            expect(ctx.oscillators).toHaveLength(0);
        });

        it('pauses before the return and strikes it once on resume', async () => {
            const { ctx, engine } = await playToReturn(2.065);
            engine.setBpm(60);
            ctx.currentTime = 2.07;
            engine.pause();
            expect(engine.getPositionTicks()).toBeCloseTo(1910.4, 4);
            await runTo(ctx, 2.5);
            expect(heardAfter(ctx, 2)).toEqual(at(2.08, [45]));
            expect(clicksAfter(ctx, 2)).toEqual([]);

            await engine.play();
            await runTo(ctx, 2.7);
            expect(heardAfter(ctx, 2.2)).toEqual(at(2.6, [45, 60]));
            expect(clicksAfter(ctx, 2)).toEqual(near(2.6));
        });

        it('drops the return on a seek', async () => {
            const { ctx, engine } = await playToReturn(2.065);
            engine.setBpm(60);
            ctx.currentTime = 2.07;
            engine.seek(480);
            await runTo(ctx, 5.13);

            expect(heardAfter(ctx, 2)).toEqual([...at(2.08, [45]), ...at(5.12, [45, 60])]);
            expect(clicksAfter(ctx, 2)).toEqual(near(2.12, 3.12, 4.12, 5.12));
        });

        it.each([
            { name: 'after the entry', entry: 1440, edit: 4.065, status: 'playing', beat: 4.08 },
            { name: 'before the entry', entry: 1910, edit: 3.575, status: 'counting', beat: 3.59042 },
        ])('lands the first return of a count-in together when edited $name', async ({ entry, edit, status, beat }) => {
            const { ctx, engine } = await playTo(0, { bpm: 120, loop: LOOP, notes: pair(0) });
            engine.pause();
            engine.seek(entry);
            await engine.play({ countIn: true });
            await runTo(ctx, edit);
            expect(engine.getStatus()).toBe(status);
            engine.setBpm(60);
            await runTo(ctx, beat + 4.01);

            expect(heardAfter(ctx, 1)).toEqual([...at(beat, [45, 60]), ...at(beat + 4, [45, 60])]);
            expect(clicksAfter(ctx, edit)).toEqual(near(...[0, 1, 2, 3, 4].map((beats) => beat + beats)));
            expect(engine.getStatus()).toBe('playing');
        });

        it('plays on past the loop end when the loop is cleared before the return', async () => {
            const notes = [...pair(0), { p: 72, t: 1920, d: 240, h: 0 as const }];
            const { ctx, engine } = await playToReturn(2.065, { notes });
            engine.setBpm(60);
            ctx.currentTime = 2.07;
            engine.setLoop(null);
            expect(cursorAt(ctx, engine, [2.075, 2.08, 2.09])).toEqual(ticksNear(1915.2, 1920, 1924.8));
            await runTo(ctx, 3.09);

            expect(heardAfter(ctx, 2)).toEqual(at(2.08, [45, 72]));
            expect(started(ctx.sources, 2.07).at(-1)?.stoppedAt).toBeCloseTo(2.15, 4);
            expect(clicksAfter(ctx, 2)).toEqual(near(2.08, 3.08));
        });
    });

    describe('with the click off', () => {
        const LONE = { p: 63, t: 480, d: 240, h: 0 as const };

        it('strikes a lone started note once when its beat moves out of reach', async () => {
            const loop = { startTick: 0, endTick: 1920 };
            const { ctx, engine } = await playTo(0.306, { bpm: 240, notes: [LONE], loop, click: false });
            engine.setBpm(40);
            await advance(ctx, 1);
            expect(heard(ctx)).toEqual(at(0.33, [63]));
        });

        it.each([
            { to: 240, t: 485, time: 0.4826 },
            { to: 75, t: 475, time: 0.47583 },
        ])('keeps a note at tick $t in order around it when changing to $to BPM', async ({ to, t, time }) => {
            const notes = [LONE, { p: 72, t, d: 240, h: 0 as const }].sort((a, b) => a.t - b.t);
            const { ctx, engine } = await playTo(0.46, { bpm: 150, notes, click: false });
            engine.setBpm(to);
            await advance(ctx, 0.1);
            const expected = [...at(0.48, [63]), ...at(time, [72])];
            expect(heard(ctx)).toEqual(t < LONE.t ? expected.reverse() : expected);
        });
    });
});

describe('tempo edit after a short rest at a loop return', () => {
    const LOOP = { startTick: 1920, endTick: 3840 };
    const LAG: Record<number, number> = { 45: 0.025, 66: 0.01, 72: 0.002 };
    const LATER = { p: 66, t: 2400, d: 216, h: 0 as const };
    const chordAfter = (rest: number) => [
        { p: 45, t: 1920 + rest, d: 216, h: 1 as const },
        { p: 72, t: 1920 + rest, d: 216, h: 0 as const },
    ];
    const CHORD = chordAfter(30);

    const playTo = async (
        time: number,
        options: { notes?: typeof tinyScore.notes; click?: boolean; onWarning?: (code: string) => void } = {},
    ) => {
        const buffers = fakeBuffers();
        for (const [midi, lag] of Object.entries(LAG)) {
            buffers.get(Number(midi))!.attackLagSec = lag;
        }
        const score = { ...silentScore(3), notes: options.notes ?? [...CHORD, LATER] };
        const { ctx, engine } = makeEngine({ score, bpm: 200, buffers, onWarning: options.onWarning });
        engine.setMetronome(options.click ?? true);
        engine.setLoop(LOOP);
        await engine.play();
        await advance(ctx, Math.floor(time / 0.025) * 0.025);
        ctx.currentTime = time;
        return { ctx, engine };
    };
    const runTo = (ctx: MockContext, time: number) => advance(ctx, time - ctx.currentTime);

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));
    const startedAfter = <T extends MockSource | MockOscillator>(ctx: MockContext, nodes: T[], time: number) =>
        nodes
            .filter(
                ({ startedAt, stoppedAt }) => startedAt !== null && startedAt < Math.min(stoppedAt, ctx.currentTime),
            )
            .filter(({ startedAt }) => (startedAt ?? 0) > time)
            .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    const heardAfter = (ctx: MockContext, time: number) =>
        startedAfter(ctx, ctx.sources, time)
            .map((s): [number, number] => [pitchOf(s), (s.startedAt ?? NaN) + (LAG[pitchOf(s)] ?? 0)])
            .sort(([a, at], [b, bt]) => (Math.abs(at - bt) < 1e-6 ? a - b : at - bt));
    const clicksAfter = (ctx: MockContext, time: number) =>
        startedAfter(ctx, ctx.oscillators, time).map((o) => o.startedAt);
    const accentsAfter = (ctx: MockContext, time: number) =>
        startedAfter(ctx, ctx.oscillators, time)
            .filter((o) => o.frequency.value === 1800)
            .map((o) => o.startedAt);
    const near = (...times: number[]) => times.map((time) => expect.closeTo(time, 4));
    const at = (time: number, pitches = [45, 72]) => pitches.map((p) => [p, expect.closeTo(time, 4)]);

    it.each([
        { to: 100, beat: 1.86125, accent: 3.66125, lap: 3.69875 },
        { to: 240, beat: 1.533125, accent: 2.283125, lap: 2.29875 },
    ])('keeps the chord, click and cursor together at $to BPM', async ({ to, beat, accent, lap }) => {
        const { ctx, engine } = await playTo(1.276);
        expect(heardAfter(ctx, 1)).toEqual(at(1.29875, [45]));
        engine.setBpm(to);

        const positions = [1.2799, 1.28, 1.29875].map((time) => {
            ctx.currentTime = time;
            return engine.getPositionTicks();
        });
        expect(positions).toEqual([3839.84, 1920, 1950].map((tick) => expect.closeTo(tick, 4)));
        await runTo(ctx, lap + 0.01);

        expect(heardAfter(ctx, 1)).toEqual([...at(1.29875), ...at(beat, [66]), ...at(lap)]);
        expect(accentsAfter(ctx, 1)).toEqual(near(1.28, accent));
        expect(clicksAfter(ctx, 1).slice(0, 2)).toEqual(near(1.28, beat));
        const chord = startedAfter(ctx, ctx.sources, 1).slice(0, 2);
        expect(chord.map((source) => source.output?.output)).toEqual([ctx.gains[BUS_LH], ctx.gains[BUS_RH]]);
        const held = (216 * 60) / (to * 480);
        expect(chord.map((source) => source.output?.gain.targets.at(-1)?.time)).toEqual(
            near(1.29875 + held - 0.025, 1.29875 + held - 0.002),
        );
    });

    it.each([
        { rest: 30, edit: 1.276, to: 100, click: false, chord: 1.29875, lap: 3.69875 },
        { rest: 30, edit: 1.276, to: 240, click: false, chord: 1.29875, lap: 2.29875 },
        { rest: 10, edit: 1.27, to: 100, click: true, chord: 1.28625, lap: 3.68625 },
        { rest: 10, edit: 1.27, to: 240, click: true, chord: 1.28625, lap: 2.28625 },
        { rest: 10, edit: 1.27, to: 100, click: false, chord: 1.28625, lap: 3.68625 },
        { rest: 10, edit: 1.27, to: 240, click: false, chord: 1.28625, lap: 2.28625 },
    ])(
        'strikes both hands once per pass after $rest ticks at $to BPM with click $click',
        async ({ rest, edit, to, click, chord, lap }) => {
            const { ctx, engine } = await playTo(edit, { notes: chordAfter(rest), click });
            expect(heardAfter(ctx, 1)).toEqual(at(chord, [45]));
            engine.setBpm(to);
            await runTo(ctx, lap + 0.01);

            expect(heardAfter(ctx, 1)).toEqual([...at(chord), ...at(lap)]);
            expect(accentsAfter(ctx, 1)).toEqual(click ? near(1.28, lap - (rest * 60) / (to * 480)) : []);
            if (!click) {
                expect(ctx.oscillators).toHaveLength(0);
            }
        },
    );

    it.each<{
        when: string;
        edits: Array<[time: number, bpm: number]>;
        accent: number;
        chord: number;
        later: number;
        lap: number;
    }>([
        {
            when: 'before either sample starts',
            edits: [[1.26, 100]],
            accent: 1.3,
            chord: 1.3375,
            later: 1.9,
            lap: 3.7375,
        },
        {
            when: 'between the return and the chord',
            edits: [[1.285, 100]],
            accent: 1.28,
            chord: 1.29875,
            later: 1.86125,
            lap: 3.69875,
        },
        {
            when: 'before the return and again once both samples run',
            edits: [
                [1.276, 100],
                [1.297, 240],
            ],
            accent: 1.28,
            chord: 1.29875,
            later: 1.533125,
            lap: 2.29875,
        },
        { when: 'after the chord', edits: [[1.31, 100]], accent: 1.28, chord: 1.29875, later: 1.85, lap: 3.6875 },
        {
            when: 'before the return and again later in the pass',
            edits: [
                [1.276, 100],
                [1.9, 200],
            ],
            accent: 1.28,
            chord: 1.29875,
            later: 1.86125,
            lap: 2.799375,
        },
    ])('follows the new tempo for an edit $when', async ({ edits, accent, chord, later, lap }) => {
        const { ctx, engine } = await playTo(edits[0]![0]);
        for (const [time, bpm] of edits) {
            if (ctx.currentTime < time) {
                await runTo(ctx, time);
            }
            engine.setBpm(bpm);
        }
        await runTo(ctx, lap + 0.01);

        expect(heardAfter(ctx, 1)).toEqual([...at(chord), ...at(later, [66]), ...at(lap)]);
        expect(accentsAfter(ctx, 1)[0]).toBeCloseTo(accent, 4);
        expect(clicksAfter(ctx, 1)[1]).toBeCloseTo(later, 4);
    });

    it('stays silent after a pause before the return and strikes the chord once on resume', async () => {
        const { ctx, engine } = await playTo(1.276);
        engine.setBpm(100);
        ctx.currentTime = 1.277;
        engine.pause();
        expect(vi.getTimerCount()).toBe(0);
        const [early] = startedAfter(ctx, ctx.sources, 1);
        expect(early?.output?.gain.targets.at(-1)).toEqual({ kind: 'target', target: 0, time: 1.277 });
        expect(early?.stoppedAt).toBeCloseTo(1.357, 4);
        await runTo(ctx, 1.5);
        expect(heardAfter(ctx, 1)).toEqual(at(1.29875, [45]));
        expect(clicksAfter(ctx, 1)).toEqual([]);

        await engine.play();
        expect(vi.getTimerCount()).toBe(1);
        await runTo(ctx, 4.05);
        expect(heardAfter(ctx, 1.5)).toEqual([...at(1.6235), ...at(2.186, [66]), ...at(4.0235)]);
        expect(accentsAfter(ctx, 1)).toEqual(near(1.586, 3.986));
    });

    it('leaves out a note on the loop end', async () => {
        const { ctx, engine } = await playTo(1.276, { notes: [...CHORD, { ...LATER, t: 3840 }] });
        engine.setBpm(240);
        await runTo(ctx, 2.31);
        expect(heardAfter(ctx, 0)).toEqual([...at(0.09875), ...at(1.29875), ...at(2.29875)]);
    });

    it.each([
        { to: 100, accent: 1.284, lap: 3.7215 },
        { to: 240, accent: 1.279333, lap: 2.294958 },
    ])('loses nothing at $to BPM when a late timer left the return unqueued', async ({ to, accent, lap }) => {
        const { ctx, engine } = await playTo(1.15);
        ctx.currentTime = 1.276;
        engine.setBpm(to);
        ctx.currentTime = 1.3;
        await vi.advanceTimersByTimeAsync(25);
        await runTo(ctx, lap + 0.01);

        const pitches = heardAfter(ctx, 1).map(([pitch]) => pitch);
        expect(pitches.filter((pitch) => pitch === 66)).toHaveLength(1);
        expect(pitches.filter((pitch) => pitch === 45)).toHaveLength(2);
        expect(pitches.filter((pitch) => pitch === 72)).toHaveLength(2);
        expect(heardAfter(ctx, 2).slice(-2)).toEqual(at(lap));
        expect(accentsAfter(ctx, 1)[0]).toBeCloseTo(accent, 4);
    });

    it.each([
        { held: 62, returning: [45, 72], warnings: 0 },
        { held: 63, returning: [45], warnings: 1 },
    ])('keeps the voices the 64-source cap allows with $held notes held', async ({ held, returning, warnings }) => {
        const sustained = Array.from({ length: held }, () => ({ p: 60, t: 2880, d: 960, h: 0 as const }));
        for (const to of [null, 100, 240]) {
            const onWarning = vi.fn();
            const { ctx, engine } = await playTo(1.276, { notes: [...CHORD, ...sustained], onWarning });
            if (to) {
                engine.setBpm(to);
            }
            await runTo(ctx, 1.35);

            expect(heardAfter(ctx, 0.1).filter(([pitch]) => pitch === 60)).toHaveLength(held);
            expect(heardAfter(ctx, 1)).toEqual(at(1.29875, returning));
            expect(onWarning).toHaveBeenCalledTimes(warnings);
            engine.destroy();
        }
    });
});

describe('tempo map', () => {
    // tinyScore's bars are 1920 ticks. Halve the tempo from bar 3 (tick 5760):
    // bars 1-3 run at 120, everything after at 60.
    const paced: typeof tinyScore = {
        ...tinyScore,
        defaultBpm: 120,
        tempos: [
            { tick: 0, bpm: 120 },
            { tick: 5760, bpm: 60 },
        ],
    };

    it('hears a mid-score tempo change at the right moment', async () => {
        const { ctx, engine } = makeEngine({ score: paced, bpm: 120 });
        await engine.play();
        await advance(ctx, 30);
        const started = ctx.sources.map((s) => s.startedAt ?? -1).sort((a, b) => a - b);
        const expected = paced.notes
            .map((n) => 0.08 + (n.t <= 5760 ? n.t * SPT_120 : 5760 * SPT_120 + (n.t - 5760) * SPT_120 * 2))
            .sort((a, b) => a - b);
        expect(started).toHaveLength(expected.length);
        started.forEach((at, i) => expect(at).toBeCloseTo(expected[i] ?? -1, 3));
    });

    it('rings a note through a fermata rather than cutting it at the hold', async () => {
        const held: typeof tinyScore = { ...tinyScore, defaultBpm: 120, holds: [{ tick: 2400, beats: 2 }] };
        const plain = makeEngine({ score: { ...tinyScore, defaultBpm: 120 }, bpm: 120 });
        await plain.engine.play();
        await advance(plain.ctx, 20);
        const before = plain.ctx.sources.map((s) => (s.stoppedAt ?? 0) - (s.startedAt ?? 0));

        const withHold = makeEngine({ score: held, bpm: 120 });
        await withHold.engine.play();
        await advance(withHold.ctx, 24);
        const after = withHold.ctx.sources.map((s) => (s.stoppedAt ?? 0) - (s.startedAt ?? 0));

        // Something now sounds a full second longer — the hold at 2400 stretched
        // whatever was ringing across it.
        expect(Math.max(...after)).toBeGreaterThan(Math.max(...before) + 0.9);
    });

    it('wraps an A-B loop across a tempo change without a gap', async () => {
        // The loop spans the change at 5760, so the wrap has to re-base onto the
        // map rather than assume one seconds-per-tick throughout.
        const { ctx, engine } = makeEngine({ score: paced, bpm: 120 });
        engine.setLoop({ startTick: 3840, endTick: 7680 });
        await engine.play();
        await advance(ctx, 24);

        const loopSeconds = (5760 - 3840) * SPT_120 + (7680 - 5760) * SPT_120 * 2; // 2 s at 120, then 4 s at 60
        const onsets = ctx.sources.map((s) => s.startedAt ?? -1).sort((a, b) => a - b);
        expect(onsets.length).toBeGreaterThan(0);

        // Every onset lands on the loop's grid: k full laps plus a real note offset.
        const inLoop = paced.notes
            .filter((n) => n.t >= 3840 && n.t < 7680)
            .map((n) => (n.t <= 5760 ? (n.t - 3840) * SPT_120 : 1920 * SPT_120 + (n.t - 5760) * SPT_120 * 2));
        for (const onset of onsets) {
            const sinceStart = onset - 0.08 - (3840 - 3840) * SPT_120;
            const lap = Math.floor(sinceStart / loopSeconds + 1e-6);
            const offset = sinceStart - lap * loopSeconds;
            expect(inLoop.some((o) => Math.abs(o - offset) < 0.02)).toBe(true);
        }
        // It really did wrap more than once.
        expect(Math.max(...onsets)).toBeGreaterThan(0.08 + loopSeconds);
    });

    it('does not jump the position when the practice tempo changes mid-play', async () => {
        const { ctx, engine } = makeEngine({ score: paced, bpm: 120 });
        await engine.play();
        await advance(ctx, 3);
        const before = engine.getPositionTicks();
        engine.setBpm(60);
        expect(engine.getPositionTicks()).toBeCloseTo(before, 0);
    });

    it('reports the tempo actually sounding, which the field alone does not', () => {
        const { engine } = makeEngine({ score: paced, bpm: 120 });
        expect(engine.getBpmAt(0)).toBe(120);
        expect(engine.getBpmAt(6000)).toBe(60);
        engine.setBpm(60); // practise the whole thing at half speed
        expect(engine.getBpmAt(0)).toBe(60);
        expect(engine.getBpmAt(6000)).toBe(30);
    });
});

describe('cancelled pending play', () => {
    type WaitPhase = 'loadBuffers (cold)' | 'resume (cold)' | 'resume (cached)';

    const setupPending = async (
        wait: WaitPhase,
        options?: {
            countIn?: boolean;
            loop?: { startTick: number; endTick: number } | null;
            seekTick?: number;
            onWarning?: (code: string) => void;
        },
    ) => {
        const buffersGate = deferred<PianoBuffers>();
        const resumeGate = deferred<void>();
        const loadBuffers = vi.fn(() =>
            wait === 'loadBuffers (cold)' ? buffersGate.promise : Promise.resolve(fakeBuffers(0)),
        );
        const { ctx, engine, statuses } = makeEngine({
            bpm: 120,
            attackLagSec: 0,
            loadBuffers,
            onWarning: options?.onWarning,
        });

        if (wait === 'resume (cached)') {
            await engine.play();
            await advance(ctx, 1);
            engine.pause();
            if (options?.loop) {
                engine.setLoop(options.loop);
            }
            if (options?.seekTick !== undefined) {
                engine.seek(options.seekTick);
            }
            ctx.resumeImpl = () => resumeGate.promise;
        } else {
            if (options?.loop) {
                engine.setLoop(options.loop);
            }
            if (options?.seekTick !== undefined) {
                engine.seek(options.seekTick);
            }
            if (wait === 'resume (cold)') {
                ctx.resumeImpl = () => resumeGate.promise;
            }
        }

        const before = {
            sources: ctx.sources.length,
            oscillators: ctx.oscillators.length,
            statuses: statuses.length,
            position: engine.getPositionTicks(),
            status: engine.getStatus(),
        };

        const playPromise = engine.play({ countIn: options?.countIn });
        await advance(ctx, 0.5);

        const resolvePending = () => {
            if (wait === 'loadBuffers (cold)') {
                buffersGate.resolve(fakeBuffers(0));
            } else {
                resumeGate.resolve();
            }
        };

        const rejectPending = (err: Error) => {
            if (wait === 'loadBuffers (cold)') {
                buffersGate.reject(err);
            } else {
                resumeGate.reject(err);
            }
        };

        return { ctx, engine, statuses, loadBuffers, before, playPromise, resolvePending, rejectPending };
    };

    const WAIT_PHASES: WaitPhase[] = ['loadBuffers (cold)', 'resume (cold)', 'resume (cached)'];

    it.each(WAIT_PHASES.flatMap((wait) => [true, false].map((countIn) => ({ wait, countIn }))))(
        'pause during $wait leaves the engine silent (count-in $countIn)',
        async ({ wait, countIn }) => {
            const { ctx, engine, statuses, loadBuffers, before, playPromise, resolvePending } = await setupPending(
                wait,
                {
                    countIn,
                    seekTick: wait === 'resume (cached)' ? undefined : 480,
                },
            );

            engine.pause();
            resolvePending();
            await playPromise;
            await advance(ctx, 5);

            expect(ctx.sources.slice(before.sources)).toHaveLength(0);
            expect(ctx.oscillators.slice(before.oscillators)).toHaveLength(0);
            const emitted = statuses.slice(before.statuses);
            expect(emitted).not.toContain('counting');
            expect(emitted).not.toContain('playing');
            expect(engine.getPositionTicks()).toBe(before.position);
            expect(engine.getStatus()).toBe(before.status);
            if (wait === 'resume (cold)') {
                expect(loadBuffers).not.toHaveBeenCalled();
            }
        },
    );

    it.each(
        WAIT_PHASES.flatMap((wait) => [
            { wait, loop: null, label: 'no loop', seekTick: 960, expectedTick: 0 },
            {
                wait,
                loop: { startTick: 2400, endTick: 4320 },
                label: 'loop from bar 2',
                seekTick: 2880,
                expectedTick: 2400,
            },
        ]),
    )('stop during $wait rewinds silently ($label)', async ({ wait, loop, seekTick, expectedTick }) => {
        const { ctx, engine, statuses, before, playPromise, resolvePending } = await setupPending(wait, {
            loop,
            seekTick,
        });

        engine.stop();
        resolvePending();
        await playPromise;
        await advance(ctx, 5);

        expect(ctx.sources.slice(before.sources)).toHaveLength(0);
        expect(ctx.oscillators.slice(before.oscillators)).toHaveLength(0);
        const emitted = statuses.slice(before.statuses);
        expect(emitted).not.toContain('counting');
        expect(emitted).not.toContain('playing');
        expect(engine.getPositionTicks()).toBe(expectedTick);
        expect(engine.getStatus()).toBe(before.status === 'idle' ? 'idle' : 'paused');
    });

    it.each(WAIT_PHASES)('destroy during %s stays idle without audio or unhandled rejections', async (wait) => {
        const onWarning = vi.fn();
        const onUnhandled = vi.fn();
        process.on('unhandledRejection', onUnhandled);
        try {
            const { ctx, engine, statuses, before, playPromise, resolvePending } = await setupPending(wait, {
                onWarning,
            });

            engine.destroy();
            const statusesAfterDestroy = statuses.length;
            resolvePending();
            await advance(ctx, 5);

            expect(onUnhandled).not.toHaveBeenCalled();
            await expect(playPromise).resolves.toBeUndefined();
            expect(engine.getStatus()).toBe('idle');
            expect(statuses.slice(statusesAfterDestroy)).toEqual([]);
            expect(ctx.sources.slice(before.sources)).toHaveLength(0);
            expect(ctx.oscillators.slice(before.oscillators)).toHaveLength(0);
            expect(onWarning).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('destroy during loading suppresses late load rejection warnings and rejections', async () => {
        const onWarning = vi.fn();
        const onUnhandled = vi.fn();
        process.on('unhandledRejection', onUnhandled);
        try {
            const { ctx, engine, statuses, before, playPromise, rejectPending } = await setupPending(
                'loadBuffers (cold)',
                { onWarning },
            );

            engine.destroy();
            const statusesAfterDestroy = statuses.length;
            rejectPending(new Error('network abort'));
            await advance(ctx, 1);

            expect(onUnhandled).not.toHaveBeenCalled();
            await expect(playPromise).resolves.toBeUndefined();
            expect(engine.getStatus()).toBe('idle');
            expect(statuses.slice(statusesAfterDestroy)).toEqual([]);
            expect(ctx.sources.slice(before.sources)).toHaveLength(0);
            expect(onWarning).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('a fresh Play after cancellation starts exactly once at the expected position', async () => {
        const buffersGate = deferred<PianoBuffers>();
        const loadBuffers = vi.fn(() => buffersGate.promise);
        const { ctx, engine, statuses } = makeEngine({ bpm: 120, attackLagSec: 0, loadBuffers });

        const first = engine.play();
        await advance(ctx, 0.5);
        expect(engine.getStatus()).toBe('loading');
        engine.pause();
        expect(engine.getStatus()).toBe('idle');

        await advance(ctx, 0.5);
        const second = engine.play();
        buffersGate.resolve(fakeBuffers(0));
        await Promise.all([first, second]);
        await advance(ctx, 16);

        expect(loadBuffers).toHaveBeenCalledTimes(1);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        const earliest = Math.min(...ctx.sources.map((s) => s.startedAt ?? Infinity));
        expect(earliest).toBeCloseTo(1.08, 3);
        expect(statuses.filter((s) => s === 'playing')).toHaveLength(1);
        expect(engine.getStatus()).toBe('ended');
    });

    it('a late completion from a cancelled Play cannot restart or interrupt a newer Play', async () => {
        const resume1 = deferred<void>();
        const resume2 = deferred<void>();
        const resumes = [resume1.promise, resume2.promise];
        const { ctx, engine, statuses } = makeEngine({
            bpm: 120,
            attackLagSec: 0,
            resume: () => resumes.shift() ?? Promise.resolve(),
        });

        const first = engine.play();
        await advance(ctx, 0.5);
        engine.pause();

        await advance(ctx, 0.5);
        const second = engine.play();
        resume2.resolve();
        await second;
        await advance(ctx, 1);

        const sourcesBefore = ctx.sources.slice();
        const stoppedBefore = sourcesBefore.map((s) => s.stoppedAt);
        const statusesBefore = statuses.length;

        resume1.resolve();
        await first;

        expect(engine.getStatus()).toBe('playing');
        expect(ctx.sources).toHaveLength(sourcesBefore.length);
        expect(sourcesBefore.map((s) => s.stoppedAt)).toEqual(stoppedBefore);
        expect(statuses.slice(statusesBefore)).toEqual([]);

        await advance(ctx, 15);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        expect(engine.getStatus()).toBe('ended');
    });

    it('retries sample loading cleanly after a cancelled load rejects', async () => {
        const firstGate = deferred<PianoBuffers>();
        const loadBuffers = vi
            .fn<() => Promise<PianoBuffers>>()
            .mockImplementationOnce(() => firstGate.promise)
            .mockImplementationOnce(async () => fakeBuffers(0));
        const onWarning = vi.fn();
        const { ctx, engine } = makeEngine({ bpm: 120, attackLagSec: 0, loadBuffers, onWarning });

        const cancelled = engine.play();
        await advance(ctx, 0.5);
        engine.pause();
        firstGate.reject(new Error('network error'));
        await cancelled;

        expect(onWarning).not.toHaveBeenCalled();
        expect(engine.getStatus()).toBe('idle');

        await engine.play();
        await advance(ctx, 16);
        expect(loadBuffers).toHaveBeenCalledTimes(2);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        expect(engine.getStatus()).toBe('ended');
    });

    it.each(
        (['resume (cold)', 'resume (cached)'] as const).flatMap((wait) =>
            (['pause', 'stop', 'destroy'] as const).flatMap((action) =>
                (['rejects', 'fulfills'] as const).map((outcome) => ({ wait, action, outcome })),
            ),
        ),
    )(
        'stays silent when $wait, superseded by $action, later $outcome on a stopped clock',
        async ({ wait, action, outcome }) => {
            const onWarning = vi.fn();
            const { ctx, engine, statuses, loadBuffers, before, playPromise, resolvePending, rejectPending } =
                await setupPending(wait, { onWarning });
            const loads = loadBuffers.mock.calls.length;
            ctx.state = 'suspended';

            engine[action]();
            const position = engine.getPositionTicks();
            const status = engine.getStatus();
            if (outcome === 'rejects') {
                rejectPending(new DOMException('resume failed', 'InvalidStateError'));
            } else {
                resolvePending();
            }
            await expect(playPromise).resolves.toBeUndefined();
            await advance(ctx, 1);

            expect(onWarning).not.toHaveBeenCalled();
            expect(loadBuffers).toHaveBeenCalledTimes(loads);
            expect(ctx.sources).toHaveLength(before.sources);
            expect(vi.getTimerCount()).toBe(0);
            expect(engine.getPositionTicks()).toBe(position);
            expect(engine.getStatus()).toBe(status);
            expect(statuses.slice(before.statuses)).not.toContain('playing');
        },
    );

    it('a late resume rejection from a cancelled Play leaves a newer Play alone', async () => {
        const staleResume = deferred<void>();
        const onWarning = vi.fn();
        const { ctx, engine, statuses } = makeEngine({ resume: () => staleResume.promise, onWarning });
        ctx.state = 'suspended';

        const stale = engine.play();
        engine.pause();
        ctx.resumeImpl = async () => {
            ctx.state = 'running';
        };
        await engine.play();
        await advance(ctx, 1);
        const sources = ctx.sources.slice();
        const stopTimes = sources.map((source) => [...source.stopTimes]);
        const emitted = [...statuses];

        staleResume.reject(new DOMException('resume failed', 'InvalidStateError'));
        await stale;

        expect(engine.getStatus()).toBe('playing');
        expect(ctx.sources).toEqual(sources);
        expect(sources.map((source) => source.stopTimes)).toEqual(stopTimes);
        expect(statuses).toEqual(emitted);
        expect(onWarning).not.toHaveBeenCalled();
        const tick = engine.getPositionTicks();
        await advance(ctx, 0.5);
        expect(engine.getPositionTicks()).toBeGreaterThan(tick);
        engine.destroy();
    });
});

describe('the Studio guide against the notes sounding around a loop', () => {
    const A5 = 81;
    const G2 = 43;
    const C3 = 48;
    // tinyScore holds A5 from tick 2400 to 6240, across this loop's start.
    const LOOP = { startTick: 4320, endTick: 6240 };

    const sounding = (ctx: MockContext) =>
        ctx.sources
            .filter((source) => {
                const release = source.output?.gain.targets.findLast((event) => event.kind === 'set')?.time ?? 0;
                return source.startedAt !== null && source.startedAt <= ctx.currentTime && ctx.currentTime < release;
            })
            .map(
                (source) =>
                    (source.buffer as unknown as { midi: number }).midi +
                    Math.round(12 * Math.log2(source.playbackRate.value)),
            )
            .sort((a, b) => a - b);

    const guided = (engine: PlaybackEngine) =>
        studioSnapshotAt(tinyScore, engine.getPositionTicks(), 0, engine.getLoop(), engine.getAudibleFromTick())
            .active.map((event) => event.pitch)
            .sort((a, b) => a - b);

    const playFrom = async (tick: number, loop: typeof LOOP | null = LOOP) => {
        const made = makeEngine();
        made.engine.setLoop(loop);
        made.engine.seek(tick);
        const beforePlay = guided(made.engine);
        await made.engine.play();
        const expectHeard = async (at: number, pitches: number[]) => {
            await advance(made.ctx, (at - made.engine.getPositionTicks()) * SPT_120);
            expect(sounding(made.ctx)).toEqual(pitches);
            expect(guided(made.engine)).toEqual(pitches);
        };
        const wrap = async () => {
            await advance(made.ctx, (LOOP.endTick - made.engine.getPositionTicks()) * SPT_120 + 0.2);
            expect(made.engine.getPositionTicks()).toBeLessThan(LOOP.startTick + 480);
        };
        return { ...made, beforePlay, expectHeard, wrap };
    };

    it('keeps a note struck before the loop until the wrap drops it', async () => {
        const { beforePlay, expectHeard, wrap } = await playFrom(2400);
        expect(beforePlay).toEqual([G2, A5]);
        await expectHeard(3000, [G2, A5]);
        await expectHeard(5000, [C3, A5]);
        await wrap();
        await expectHeard(5000, [C3]);
    });

    it('leaves out notes already under way at a seek to before the loop', async () => {
        const { engine, beforePlay, expectHeard } = await playFrom(3000);
        expect(beforePlay).toEqual([]);
        await expectHeard(3500, []);
        await expectHeard(5000, [C3]);
        engine.seek(2400);
        await expectHeard(3000, [G2, A5]);
        engine.seek(3000);
        await expectHeard(3500, []);
    });

    it('leaves out the tail when play starts at or inside the loop', async () => {
        for (const tick of [4320, 5000]) {
            const { beforePlay, expectHeard } = await playFrom(tick);
            expect(beforePlay).toEqual([C3]);
            await expectHeard(5500, [C3]);
        }
    });

    it('keeps sounding notes through loop and tempo edits, and dropped tails out', async () => {
        const { ctx, engine, expectHeard, wrap } = await playFrom(2400, null);
        await expectHeard(4600, [C3, A5]);
        engine.setLoop(LOOP);
        await expectHeard(4800, [C3, A5]);
        engine.setBpm(121);
        expect(guided(engine)).toEqual([C3, A5]);
        engine.setBpm(120);
        await wrap();
        await expectHeard(4800, [C3]);
        engine.setLoop(null);
        await expectHeard(5000, [C3]);
        engine.pause();
        expect(guided(engine)).toEqual([C3]);
        engine.setLoop(LOOP);
        engine.setLoop(null);
        expect(guided(engine)).toEqual([C3, A5]);
        await engine.play();
        await advance(ctx, 0.2);
        expect(sounding(ctx)).toEqual([C3, A5]);
    });
});

describe('shortening a loop before the return', () => {
    const LONG = { startTick: 480, endTick: 6240 };
    const SHORT = { startTick: 480, endTick: 4320 };
    const A5 = 81;
    const G2 = 43;

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const releaseOf = (source: MockSource | undefined) =>
        source?.output?.gain.targets.findLast((event) => event.kind === 'set')?.time ?? 0;

    const sounding = (ctx: MockContext) =>
        ctx.sources
            .filter(
                (source) =>
                    !source.output?.disconnected &&
                    (source.startedAt ?? Infinity) <= ctx.currentTime &&
                    ctx.currentTime < releaseOf(source),
            )
            .map(pitchOf)
            .sort((a, b) => a - b);

    const guided = (engine: PlaybackEngine) =>
        studioSnapshotAt(tinyScore, engine.getPositionTicks(), 0, engine.getLoop(), engine.getAudibleFromTick())
            .active.map((event) => event.pitch)
            .sort((a, b) => a - b);

    const only = (ctx: MockContext, pitch: number) => {
        const struck = ctx.sources.filter((source) => pitchOf(source) === pitch);
        expect(struck).toHaveLength(1);
        return struck[0];
    };

    const timing = (source: MockSource | undefined) =>
        structuredClone([source?.output?.gain.targets, source?.stopTimes]);

    const expectRelease = (source: MockSource | undefined, release: number, stop = release + 0.35) => {
        const time = expect.closeTo(release, 3);
        expect(source?.output?.gain.targets).toEqual([
            { kind: 'set', target: source?.output?.gain.value, time },
            { kind: 'target', target: 0, time },
        ]);
        expect(Math.abs((source?.stoppedAt ?? 0) - stop)).toBeLessThan(0.001);
    };

    const playTo = async (
        time: number,
        options?: Parameters<typeof makeEngine>[0] & { loop?: typeof LONG | null; from?: number; click?: boolean },
    ) => {
        const made = makeEngine(options);
        made.engine.setLoop(options?.loop === undefined ? LONG : options.loop);
        made.engine.setMetronome(options?.click ?? false);
        made.engine.seek(options?.from ?? 2400);
        await made.engine.play();
        await advance(made.ctx, time);
        made.ctx.currentTime = time;
        return made;
    };

    it('releases the held A5 at 2.080 s when B moves from 6240 to 4320', async () => {
        const { ctx, engine } = await playTo(0.58, { click: true });
        const a5 = only(ctx, A5);
        expectRelease(a5, 4.08);
        engine.setLoop(SHORT);

        expectRelease(a5, 2.08, 2.43);
        expect(a5?.stopTimes).toHaveLength(2);
        expect(engine.getPositionTicks()).toBeCloseTo(2880, 6);
        await advance(ctx, 2);
        expect(ctx.currentTime).toBeCloseTo(2.58, 6);
        expect(engine.getPositionTicks()).toBeCloseTo(960, 6);
        expect(sounding(ctx)).toEqual([48, 76, 79]);
        expect(guided(engine)).toEqual([48, 76, 79]);
        expect(ctx.sources.map(pitchOf)).toEqual([A5, G2, 76, 79, 48]);
        for (const source of ctx.sources.slice(2)) {
            expect(source.startedAt).toBeCloseTo(2.08, 3);
        }
        const clicks = ctx.oscillators.filter((osc) => (osc.startedAt ?? Infinity) < ctx.currentTime + 0.01);
        expect(clicks.map((osc) => osc.startedAt)).toEqual(
            [0.08, 0.58, 1.08, 1.58, 2.08, 2.58].map((at) => expect.closeTo(at, 3)),
        );
        expect(clicks.map((osc) => osc.frequency.value)).toEqual([1800, 1300, 1300, 1300, 1800, 1300]);
    });

    describe('held notes', () => {
        const RH = { t: 480, d: 5760, p: 60, h: 0 as const, v: 0.5 };
        const LH = { t: 480, d: 5760, p: 48, h: 1 as const, v: 0.9 };
        const heldScore = { ...silentScore(4), notes: [RH, LH] };

        it('releases both hands on their own bus and velocity', async () => {
            const { ctx, engine } = await playTo(0.58, { score: heldScore, from: 480 });
            engine.setLoop(SHORT);
            for (const [note, bus] of [
                [RH, BUS_RH],
                [LH, BUS_LH],
            ] as const) {
                const source = only(ctx, note.p);
                expectRelease(source, 4.08);
                expect(source?.output?.gain.value).toBeCloseTo(note.v ** 1.6, 6);
                expect(source?.output?.output).toBe(ctx.gains[bus]);
            }
        });

        it('includes a hold between the cursor and the new return', async () => {
            const score = { ...heldScore, holds: [{ tick: 1920, beats: 2 }] };
            const { ctx, engine } = await playTo(0.58, { score, from: 480 });
            engine.setLoop(SHORT);
            expectRelease(only(ctx, RH.p), 5.08);
        });
    });

    it('releases a note revived by seek', async () => {
        const { ctx, engine } = await playTo(0.3, { from: 480 });
        engine.seek(2880);
        const revived = only(ctx, A5);
        const start = revived?.startedAt ?? 0;
        ctx.currentTime = 0.6;
        engine.setLoop(SHORT);
        expectRelease(only(ctx, A5), start + 1440 * SPT_120);
    });

    it('releases at a return inside the scheduling horizon and strikes the next pass once', async () => {
        const { ctx, engine } = await playTo(2.03);
        engine.setLoop(SHORT);
        expectRelease(only(ctx, A5), 2.08);
        await advance(ctx, 0.3);
        expect(ctx.sources.filter((s) => s.startedAt !== null && s.startedAt < s.stoppedAt).map(pitchOf)).toEqual([
            A5,
            G2,
            76,
            79,
            48,
        ]);
        expect(sounding(ctx)).toEqual([48, 76, 79]);
    });

    it('follows a later tempo change to the new return', async () => {
        const { ctx, engine } = await playTo(0.58);
        engine.setLoop(SHORT);
        engine.setBpm(60);
        expectRelease(only(ctx, A5), 3.58);
        expect(only(ctx, A5)?.stopTimes).toHaveLength(3);
    });

    it('keeps the sample lead', async () => {
        const { ctx, engine } = await playTo(0.58, { attackLagSec: 0.02 });
        engine.setLoop(SHORT);
        expectRelease(only(ctx, A5), 2.06);
    });

    it('releases a note sounding in its lead ahead of its beat', async () => {
        const { ctx, engine } = await playTo(1.07, { attackLagSec: 0.02, from: 1440 });
        expect(only(ctx, A5)?.startedAt).toBeCloseTo(1.06, 3);
        engine.setLoop(SHORT);
        expectRelease(only(ctx, A5), 3.06);
    });

    it('keeps the 50 ms minimum length', async () => {
        const { ctx, engine } = await playTo(0.09);
        engine.setLoop({ startTick: 480, endTick: 2424 });
        expectRelease(only(ctx, A5), 0.13);
    });

    it('moves the gain but not the stop for an edit under a render block', async () => {
        const { ctx, engine } = await playTo(0.58);
        engine.setLoop(SHORT);
        const a5 = only(ctx, A5);
        engine.setLoop({ startTick: 480, endTick: 4318 });
        expect(releaseOf(a5)).toBeCloseTo(0.08 + 1918 * SPT_120, 6);
        expect(a5?.stopTimes).toHaveLength(2);
    });

    describe('after a wrap', () => {
        const wrapScore = { ...silentScore(4), notes: [{ t: 480, d: 5760, p: 60, h: 0 as const }] };
        const loop = { startTick: 480, endTick: 2400 };

        it('cuts the current pass and leaves the fading one alone', async () => {
            const { ctx, engine } = await playTo(2.18, { score: wrapScore, loop, from: 480 });
            const [fading, current] = ctx.sources;
            expectRelease(current, 4.08);
            const before = timing(fading);
            engine.setLoop({ startTick: 480, endTick: 1440 });
            expect(timing(fading)).toEqual(before);
            expectRelease(current, 3.08);
            expect(ctx.sources).toHaveLength(2);
        });

        it('leaves an early next-pass attack alone', async () => {
            const { ctx, engine } = await playTo(2.065, { score: wrapScore, loop, from: 480, attackLagSec: 0.02 });
            const [, early] = ctx.sources;
            expect(early?.startedAt).toBeCloseTo(2.06, 3);
            const before = timing(early);
            engine.setLoop({ startTick: 480, endTick: 2394 });
            expect(timing(early)).toEqual(before);
            expect(ctx.sources).toHaveLength(2);
        });
    });

    it.each([
        {
            name: 'held notes when the new end is behind the cursor',
            time: 1.08,
            pitch: A5,
            loop: { startTick: 480, endTick: 2880 },
        },
        { name: 'a naturally shorter note', time: 0.58, pitch: G2, loop: { startTick: 480, endTick: 4800 } },
    ])('leaves $name alone', async ({ time, pitch, loop }) => {
        const { ctx, engine } = await playTo(time);
        const source = only(ctx, pitch);
        const before = timing(source);
        engine.setLoop(loop);
        expect(timing(source)).toEqual(before);
    });

    it('does not revive a note whose lead already started its release', async () => {
        const { ctx, engine } = await playTo(2.065, { attackLagSec: 0.02 });
        const g2 = only(ctx, G2);
        expectRelease(g2, 2.06);
        const before = timing(g2);
        engine.setLoop({ startTick: 480, endTick: 4312 });
        expect(timing(g2)).toEqual(before);
        expectRelease(only(ctx, A5), 2.065);
    });

    it('lets a note struck before the first loop ring past a shortened one', async () => {
        const { ctx, engine } = await playTo(0.58, { loop: null });
        engine.setLoop({ startTick: 480, endTick: 4800 });
        engine.setLoop(SHORT);
        expectRelease(only(ctx, A5), 4.08);
        expect(only(ctx, A5)?.stopTimes).toHaveLength(1);
    });

    it('clamps to the new end on resume after a paused edit', async () => {
        const { ctx, engine } = await playTo(0.58);
        engine.pause();
        const paused = timing(only(ctx, A5));
        engine.setLoop(SHORT);
        expect(timing(only(ctx, A5))).toEqual(paused);
        await engine.play();
        const [, revived] = ctx.sources.filter((source) => pitchOf(source) === A5);
        expect(revived?.startedAt).toBeCloseTo(0.66, 3);
        expectRelease(revived, 2.16);
    });
});

describe('a delayed scheduler callback', () => {
    const LOOP = { startTick: 480, endTick: 2400 };
    const LAG = 0.02;

    const upper = Array.from({ length: 16 }, (_, i) => ({ t: 480 + 240 * i, d: 120, p: 60 + i, h: 0 as const }));
    const lower = upper.flatMap(({ t }, i) => (i % 2 ? [] : [{ t, d: 720, p: 40 + i, h: 1 as const }]));
    const backlogScore = { ...silentScore(4), notes: [...upper, ...lower].sort((a, b) => a.t - b.t) };

    const struck = (ctx: MockContext) =>
        ctx.sources.map((source) => ({
            pitch:
                (source.buffer as unknown as { midi: number }).midi +
                Math.round(12 * Math.log2(source.playbackRate.value)),
            start: source.startedAt ?? Infinity,
            release: source.output?.gain.targets.find((event) => event.kind === 'target')?.time ?? Infinity,
            stop: source.stoppedAt,
        }));

    const note = (pitch: number, start: number, release: number, digits = 3) => ({
        pitch,
        start: expect.closeTo(start, digits),
        release: expect.closeTo(release, digits),
        stop: expect.closeTo(release + 0.35, digits),
    });

    const delayUntil = async (ctx: MockContext, time: number) => {
        ctx.currentTime = time;
        await vi.advanceTimersByTimeAsync(25);
    };

    const playBacklog = async (loop: typeof LOOP | null, { bpm = 120, countIn = false } = {}) => {
        const made = makeEngine({ score: backlogScore, bpm, attackLagSec: LAG });
        made.engine.setLoop(loop);
        made.engine.setMetronome(true);
        made.engine.seek(480);
        await made.engine.play({ countIn });
        return made;
    };

    it('strikes only the live note of the new pass after missing the loop return', async () => {
        const { ctx, engine } = await playBacklog(LOOP);
        await advance(ctx, 1.4);
        const before = ctx.sources.length;
        await delayUntil(ctx, 2.3);

        expect(struck(ctx).slice(before)).toEqual([note(40, 2.3, 2.83), note(61, 2.31, 2.435)]);
        expect(engine.getPositionTicks()).toBeCloseTo(691.2, 6);
        const guide = studioSnapshotAt(
            backlogScore,
            engine.getPositionTicks(),
            0,
            engine.getLoop(),
            engine.getAudibleFromTick(),
        );
        expect(guide.active.map((event) => event.pitch)).toEqual([40]);

        await advance(ctx, 0.2);
        expect(struck(ctx).slice(before + 2)).toEqual([note(62, 2.56, 2.685), note(42, 2.56, 3.31)]);
        const clicks = ctx.oscillators.map((osc) => osc.startedAt ?? 0);
        expect(clicks.filter((at) => at > 1.6)).toEqual([expect.closeTo(2.58, 3)]);
    });

    it('strikes only the live notes of a backlog without a loop', async () => {
        const { ctx } = await playBacklog(null);
        await advance(ctx, 1.3);
        const before = ctx.sources.length;
        expect(struck(ctx).every((entry) => entry.start < 1.5)).toBe(true);
        await delayUntil(ctx, 2.3);
        expect(struck(ctx).slice(before)).toEqual([note(46, 2.3, 2.35), note(48, 2.3, 2.83), note(69, 2.31, 2.435)]);
    });

    it('leaves every attack and release of a loop pass and its return on time', async () => {
        const { ctx } = await playBacklog(LOOP);
        await advance(ctx, 2.5);
        const firstPass = backlogScore.notes.filter((n) => n.t < LOOP.endTick);
        const secondPass = firstPass.filter((n) => n.t <= 960).map((n) => ({ ...n, pass: 2 }));
        const expected = [...firstPass.map((n) => ({ ...n, pass: 0 })), ...secondPass].map(({ t, d, p, pass }) => {
            const at = (tick: number) => 0.08 + pass + (tick - LOOP.startTick) * SPT_120 - LAG;
            return note(p, at(t), at(Math.min(t + d, LOOP.endTick)), 9);
        });
        expect(struck(ctx)).toEqual(expected);
    });

    describe.each([
        { end: 'natural', t: 270, d: 120, endTick: 390, endTime: 0.47, loop: null },
        { end: 'loop-clipped', t: 160, d: 300, endTick: 272, endTime: 0.352, loop: { startTick: 0, endTick: 272 } },
    ])('at the $end end of a missed note', ({ t, d, endTick, endTime, loop }) => {
        const wakeAt = async (time: number) => {
            const score = { ...silentScore(1), defaultBpm: 125, notes: [{ t, d, p: 60, h: 0 as const }] };
            const { ctx, engine } = makeEngine({ score, bpm: 125 });
            engine.setLoop(loop);
            await engine.play();
            await advance(ctx, 0.1);
            expect(ctx.sources).toHaveLength(0);
            await delayUntil(ctx, time);
            return struck(ctx);
        };

        it('stays silent at the floating-point boundary and after it', async () => {
            expect(0.08 + endTick * (60 / (125 * 480))).toBeGreaterThan(endTime);
            expect(await wakeAt(endTime)).toEqual([]);
            expect(await wakeAt(endTime + 0.0001)).toEqual([]);
        });

        it('sounds for the 50 ms minimum just before it', async () => {
            expect(await wakeAt(endTime - 0.0001)).toEqual([note(60, endTime - 0.0001, endTime - 0.0001 + 0.05, 6)]);
        });
    });

    it('keeps an already submitted note on time through a delay', async () => {
        const score = { ...silentScore(1), defaultBpm: 125, notes: [{ t: 152, d: 120, p: 60, h: 0 as const }] };
        const { ctx, engine } = makeEngine({ score, bpm: 125, attackLagSec: LAG });
        await engine.play();
        await advance(ctx, 0.1);
        expect(ctx.sources).toHaveLength(1);
        const submitted = struck(ctx);
        expect(submitted).toEqual([note(60, 0.232 - LAG, 0.352 - LAG, 6)]);

        await delayUntil(ctx, 0.5);
        await advance(ctx, 0.2);
        expect(ctx.sources).toHaveLength(1);
        expect(struck(ctx)).toEqual([note(60, 0.232 - LAG, 0.352 - LAG, 6)]);
    });

    it('sounds a note whose end is under a microsecond after the audio block', async () => {
        const wakeOnBlock = async (block: number) => {
            const score = { ...silentScore(2), defaultBpm: 122, notes: [{ t: 2280, d: 30, p: 61, h: 0 as const }] };
            const { ctx, engine } = makeEngine({ score, bpm: 122 });
            await engine.play();
            await delayUntil(ctx, (block * 128) / 44100);
            const guide = studioSnapshotAt(score, engine.getPositionTicks(), 0);
            return { struck: struck(ctx), guided: guide.active.map((event) => event.pitch) };
        };
        const lastLiveBlock = (843 * 128) / 44100;
        const untilEnd = 0.08 + 2310 * (60 / (122 * 480)) - lastLiveBlock;
        expect(untilEnd).toBeGreaterThan(0);
        expect(untilEnd).toBeLessThan(1e-6);

        expect(await wakeOnBlock(843)).toEqual({
            struck: [note(61, lastLiveBlock, lastLiveBlock + 0.05, 9)],
            guided: [61],
        });
        expect(await wakeOnBlock(844)).toEqual({ struck: [], guided: [] });
    });

    describe('spanning several loop returns', () => {
        const WAKE = 6.55;

        const guided = (engine: PlaybackEngine, score = backlogScore) =>
            studioSnapshotAt(
                score,
                engine.getPositionTicks(),
                0,
                engine.getLoop(),
                engine.getAudibleFromTick(),
            ).active.map((event) => event.pitch);

        const clickTimes = (ctx: MockContext) => ctx.oscillators.map((osc) => osc.startedAt ?? Infinity);

        const recover = async (last = 1.4) => {
            const made = await playBacklog(LOOP);
            await advance(made.ctx, last);
            const missed = [...made.ctx.sources];
            const missedClicks = [...made.ctx.oscillators];
            await delayUntil(made.ctx, WAKE);
            return { ...made, missed, missedClicks };
        };

        it.each([1.4, 2.0])('recovers the live pass when the last ordinary callback ran at %s s', async (last) => {
            const { ctx, engine, missed, missedClicks } = await recover(last);
            const expectRecovered = (...next: ReturnType<typeof note>[]) => {
                expect(struck(ctx).slice(missed.length)).toEqual([
                    note(40, 6.55, 6.83),
                    note(62, 6.56, 6.685),
                    note(42, 6.56, 7.31),
                    ...next,
                ]);
                expect(clickTimes(ctx).slice(missedClicks.length)).toEqual([expect.closeTo(6.58, 3)]);
            };
            expect(engine.getPositionTicks()).toBeCloseTo(931.2, 6);
            expect(guided(engine)).toEqual([40]);
            expectRecovered();

            await advance(ctx, 0.15);
            expectRecovered(note(63, 6.81, 6.935));
        });

        describe.each([
            { at: 1.68, last: 1.6, queued: true },
            { at: 1.68, last: 1.3, queued: false },
            { at: 3.28, last: 3.2, queued: true },
            { at: 3.28, last: 2.9, queued: false },
            { at: 3.28, last: 1.6, queued: false },
            { at: 3.28, last: 1.3, queued: false },
        ])('at the $at s return after a callback at $last s', ({ at, last, queued }) => {
            const wakeAt = async (time: number) => {
                const { ctx, engine } = await playBacklog(LOOP, { bpm: 150 });
                await advance(ctx, last);
                await delayUntil(ctx, time);
                const woken = { tick: engine.getPositionTicks(), guide: guided(engine) };
                await advance(ctx, 0.1);
                const chord = struck(ctx).filter(({ pitch, start }) => [60, 40].includes(pitch) && start > at - 0.1);
                return {
                    ...woken,
                    chord: chord.map(({ pitch, start }) => ({ pitch, start })),
                    clicks: clickTimes(ctx).filter((click) => click > at - 0.1),
                };
            };
            const chordAt = (time: number) => {
                const start = expect.closeTo(queued ? at - LAG : time, 6);
                return [
                    { pitch: 60, start },
                    { pitch: 40, start },
                ];
            };

            it('starts the new pass at the exact return', async () => {
                expect(0.08 + 1.6).toBeGreaterThan(1.68);
                expect(await wakeAt(at)).toEqual({
                    tick: expect.closeTo(480, 6),
                    guide: [60, 40],
                    chord: chordAt(at),
                    clicks: [expect.closeTo(at, 6)],
                });
            });

            it('stays in the old pass 0.1 ms before it', async () => {
                expect(await wakeAt(at - 0.0001)).toEqual({
                    tick: expect.closeTo(2399.88, 6),
                    guide: [46],
                    chord: chordAt(at - 0.0001),
                    clicks: [expect.closeTo(at, 6)],
                });
            });

            it('skips the missed downbeat click 0.1 ms after it', async () => {
                expect(await wakeAt(at + 0.0001)).toEqual({
                    tick: expect.closeTo(480.12, 6),
                    guide: [60, 40],
                    chord: chordAt(at + 0.0001),
                    clicks: queued ? [expect.closeTo(at, 6)] : [],
                });
            });
        });

        it('does the same scheduling work after two missed turns as after thousands', async () => {
            const wakeAfter = async (turns: number) => {
                const { ctx, engine } = await playBacklog(LOOP);
                await advance(ctx, 1.4);
                const [sources, clicks] = [ctx.sources.length, ctx.oscillators.length];
                const passStart = 0.08 + 2 * turns;
                vi.mocked(secondsAtTick).mockClear();
                await delayUntil(ctx, passStart + 0.47);
                const conversions = vi.mocked(secondsAtTick).mock.calls.length;
                const tick = engine.getPositionTicks().toFixed(4);
                engine.destroy();
                return {
                    conversions,
                    tick,
                    struck: struck(ctx)
                        .slice(sources)
                        .map(({ pitch, start, release }) => [
                            pitch,
                            (start - passStart).toFixed(6),
                            (release - passStart).toFixed(6),
                        ]),
                    clicks: clickTimes(ctx)
                        .slice(clicks)
                        .map((at) => (at - passStart).toFixed(6)),
                };
            };
            const two = await wakeAfter(2);
            expect(two.struck.map(([pitch]) => pitch)).toEqual([40, 62, 42]);
            expect(two.clicks).toEqual(['0.500000']);
            expect(await wakeAfter(5000)).toEqual(two);
        });

        describe('inside a fermata after a tempo change', () => {
            const heldScore: typeof tinyScore = {
                ...silentScore(2),
                tempos: [
                    { tick: 0, bpm: 120 },
                    { tick: 960, bpm: 60 },
                ],
                holds: [{ tick: 1440, beats: 1 }],
                notes: [
                    { t: 0, d: 1920, p: 50, h: 1 },
                    { t: 480, d: 240, p: 60, h: 0 },
                    { t: 1440, d: 240, p: 62, h: 0 },
                    { t: 1680, d: 240, p: 64, h: 0 },
                ],
            };
            const LOOP_ENTRY = 0.58;
            const TO_HOLD = 0.5 + 1;
            const HOLD = 1;
            const PASS = TO_HOLD + HOLD + 1;
            const MID_HOLD = LOOP_ENTRY + 1000 * PASS + TO_HOLD + HOLD / 2;

            const wakeMidHold = async () => {
                const made = makeEngine({ score: heldScore });
                made.engine.setLoop({ startTick: 480, endTick: 1920 });
                made.engine.setMetronome(true);
                made.engine.seek(0);
                await made.engine.play();
                await advance(made.ctx, 1);
                const [sources, clicks] = [made.ctx.sources.length, made.ctx.oscillators.length];
                expect(struck(made.ctx).map(({ pitch }) => pitch)).toEqual([50, 60]);
                await delayUntil(made.ctx, MID_HOLD);
                expect(made.engine.getPositionTicks()).toBe(1440);
                expect(guided(made.engine, heldScore)).toEqual([62]);
                return { ...made, sources, clicks };
            };

            it('waits out the rest of the hold and leaves the pre-loop tail silent', async () => {
                const { ctx, engine, sources, clicks } = await wakeMidHold();
                await advance(ctx, 0.475);
                expect(engine.getPositionTicks()).toBe(1440);
                await advance(ctx, 1);
                expect(struck(ctx).slice(sources)).toEqual([
                    note(62, MID_HOLD, MID_HOLD + 1),
                    note(64, MID_HOLD + 1, MID_HOLD + 1.5),
                    note(60, MID_HOLD + 1.5, MID_HOLD + 1.75),
                ]);
                expect(clickTimes(ctx).slice(clicks)).toEqual([expect.closeTo(MID_HOLD + 1.5, 3)]);
            });

            it('keeps the elapsed hold through a pause', async () => {
                const { ctx, engine, sources } = await wakeMidHold();
                engine.pause();
                await engine.play();
                await advance(ctx, 1);
                expect(struck(ctx).slice(sources + 1)).toEqual([
                    note(62, MID_HOLD + 0.08, MID_HOLD + 1.08),
                    note(64, MID_HOLD + 1.08, MID_HOLD + 1.58),
                ]);
            });
        });

        it('leaves the count-in for the live pass', async () => {
            const { ctx, engine, statuses } = await playBacklog(LOOP, { countIn: true });
            const entry = 0.08 + 5 * 0.5;
            await delayUntil(ctx, entry + 3 * 2 + 0.47);
            expect(statuses.at(-1)).toBe('playing');
            expect(engine.getPositionTicks()).toBeCloseTo(931.2, 6);
            expect(struck(ctx).map(({ pitch }) => pitch)).toEqual([40, 62, 42]);
        });

        it('seeks once from the recovered pass', async () => {
            const { ctx, engine, missed } = await recover();
            engine.seek(960);
            await advance(ctx, 0.1);
            expect(struck(ctx).slice(missed.length + 3)).toEqual([
                note(40, 6.58, 6.83),
                note(62, 6.58, 6.705),
                note(42, 6.58, 7.33),
                note(63, 6.83, 6.955),
            ]);
        });

        it('retimes only the recovered pass on a tempo edit', async () => {
            const { ctx, engine, missed } = await recover();
            const missedStops = missed.map((source) => [...source.stopTimes]);
            engine.setBpm(60);
            expect(engine.getPositionTicks()).toBeCloseTo(931.2, 6);
            expect(struck(ctx)[missed.length]).toEqual(note(40, 6.55, 7.11));
            expect(struck(ctx).slice(missed.length + 3)).toEqual([note(62, 6.59, 6.84), note(42, 6.59, 8.09)]);
            expect(missed.map((source) => source.stopTimes)).toEqual(missedStops);
        });

        const slowed = [note(40, 6.55, 7.11), note(62, 6.59, 6.84), note(42, 6.59, 8.09)];
        const unslowed = [note(40, 6.55, 6.83), note(62, 6.56, 6.685), note(42, 6.56, 7.31)];

        describe.each([
            { name: 'slowing down', edit: (engine: PlaybackEngine) => engine.setBpm(60), expected: slowed },
            {
                name: 'moving the loop',
                edit: (engine: PlaybackEngine) => engine.setLoop({ startTick: 960, endTick: 4800 }),
                expected: unslowed,
            },
            { name: 'clearing the loop', edit: (engine: PlaybackEngine) => engine.setLoop(null), expected: unslowed },
        ])('$name before the first callback', ({ edit, expected }) => {
            it.each([2.55, WAKE])('recovers the chord and position at %s s', async (wake) => {
                const { ctx, engine } = await playBacklog(LOOP);
                await advance(ctx, 1.4);
                const before = ctx.sources.length;
                ctx.currentTime = wake;
                edit(engine);
                await vi.advanceTimersByTimeAsync(25);
                expect(engine.getPositionTicks()).toBeCloseTo(931.2, 6);
                const shifted = struck(ctx)
                    .filter(({ start, stop }, i) => i >= before && stop > start)
                    .map(({ pitch, start, release, stop }) => ({
                        pitch,
                        start: start + WAKE - wake,
                        release: release + WAKE - wake,
                        stop: stop + WAKE - wake,
                    }));
                expect(shifted).toEqual(expected);
            });
        });

        describe.each([
            { at: 1.68, last: 1.67 },
            { at: 1.68, last: 0.2 },
            { at: 3.28, last: 0.2 },
        ])('editing the loop at the $at s return after a callback at $last s', ({ at, last }) => {
            it.each([
                { name: 'clearing it', loop: null },
                { name: 'starting it earlier', loop: { startTick: 1920, endTick: 6240 } },
            ])('leaves the pre-loop tie silent when $name', async ({ loop }) => {
                const { ctx, engine } = makeEngine({ bpm: 150 });
                engine.setLoop({ startTick: 4320, endTick: 6240 });
                engine.seek(4320);
                await engine.play();
                await advance(ctx, last);
                ctx.currentTime = at;
                engine.setLoop(loop);
                await vi.advanceTimersByTimeAsync(25);
                expect(engine.getPositionTicks()).toBeCloseTo(4320, 6);
                expect(guided(engine, tinyScore)).toEqual([48]);
                const sounding = struck(ctx).filter(({ start, stop }) => stop > start && start > at - 0.1);
                expect(sounding.map(({ pitch }) => pitch)).toEqual([48]);
            });
        });

        it('still revives a held note when the loop is cleared before play enters it', async () => {
            const { ctx, engine } = makeEngine({ bpm: 150 });
            engine.setLoop({ startTick: 4320, endTick: 6240 });
            engine.seek(4320);
            await engine.play();
            engine.setLoop(null);
            expect(guided(engine, tinyScore)).toEqual([81, 48]);
            const sounding = struck(ctx).filter(({ start, stop }) => stop > start);
            expect(sounding.map(({ pitch }) => pitch).sort()).toEqual([48, 81]);
        });

        describe('shortening the loop before the first callback', () => {
            const shortenTo = async (endTick: number) => {
                const { ctx, engine } = await playBacklog({ startTick: 0, endTick: 3840 });
                await advance(ctx, 1.3);
                const before = ctx.sources.length;
                ctx.currentTime = 1.65;
                engine.setLoop({ startTick: 0, endTick });
                await vi.advanceTimersByTimeAsync(25);
                return { tick: engine.getPositionTicks(), guide: guided(engine), struck: struck(ctx).slice(before) };
            };

            it('starts nothing from the removed bar when playback moves back', async () => {
                expect(await shortenTo(1920)).toEqual({ tick: expect.closeTo(67.2, 6), guide: [], struck: [] });
            });

            it('recovers the chord up to the new end when playback stays put', async () => {
                expect(await shortenTo(2160)).toEqual({
                    tick: expect.closeTo(1987.2, 6),
                    guide: [44, 66, 46],
                    struck: [note(66, 1.65, 1.705), note(46, 1.65, 1.83)],
                });
            });
        });

        it('reports playing as soon as a count-in reaches the exact return', async () => {
            const { ctx, engine } = await playBacklog(LOOP, { bpm: 150, countIn: true });
            await delayUntil(ctx, 6.88);
            expect(engine.getPositionTicks()).toBeCloseTo(480, 6);
            expect(engine.getStatus()).toBe('playing');
        });

        it('cancels only live notes when the missed sources report their end late', async () => {
            const { ctx, engine, missed, missedClicks } = await recover();
            const ended = [...missed, ...missedClicks];
            const stops = ended.map((node) => [...node.stopTimes]);
            ended.forEach((node) => node.onended?.());
            expect(ctx.sources.slice(missed.length).map((source) => source.output?.disconnected)).toEqual([
                false,
                false,
                false,
            ]);
            engine.pause();
            engine.destroy();
            expect(ended.map((node) => node.stopTimes)).toEqual(stops);
            expect(ctx.sources.slice(missed.length).map((source) => source.stoppedAt)).toEqual([
                expect.closeTo(WAKE + 0.08, 6),
                WAKE,
                WAKE,
            ]);
        });
    });
});

const fermataScore = { ...silentScore(2), holds: [{ tick: 960, beats: 3 }] };

const closeTo = (tick: number, seconds: number, bpm = 120) => ({
    tick: expect.closeTo(tick, 6),
    seconds: expect.closeTo(seconds, 6),
    bpm,
});

const playFrames = async ({
    exercise = fermataScore as typeof tinyScore,
    bpm = 120,
    countIn = false,
    loop = null as LoopRegion | null,
} = {}) => {
    const { ctx, engine } = makeEngine({ score: exercise, bpm });
    engine.setMetronome(true);
    engine.setLoop(loop);
    await engine.play({ countIn });
    const frameAt = async (time: number) => {
        ctx.currentTime = time;
        const frame = { at: time, status: engine.getStatus(), position: engine.getPosition() };
        await vi.advanceTimersByTimeAsync(25);
        return frame;
    };
    const framesTo = async (end: number) => {
        const frames = [];
        for (let time = ctx.currentTime + 1 / 60; time < end; time += 1 / 60) {
            frames.push(await frameAt(time));
        }
        return [...frames, await frameAt(end)];
    };
    const positionAt = async (time: number) => {
        await framesTo(time);
        return engine.getPosition();
    };
    return { ctx, engine, frameAt, framesTo, positionAt };
};

describe('getPosition', () => {
    it.each([
        { bpm: 120, early: 1.125, late: 2.375 },
        { bpm: 60, early: 2.25, late: 4.75 },
        { bpm: 240, early: 0.5625, late: 1.1875 },
    ])('tells two times apart inside one hold at $bpm BPM', async ({ bpm, early, late }) => {
        const { engine, positionAt } = await playFrames({ bpm });
        for (const seconds of [early, late]) {
            expect(await positionAt(0.08 + seconds)).toEqual(closeTo(960, seconds, bpm));
            expect(engine.getPositionTicks()).toBe(960);
        }
    });

    it('reads a moving audio clock once, so the tick and seconds agree', async () => {
        const { ctx, engine, positionAt } = await playFrames();
        await positionAt(0.5);
        let reads = 0;
        Object.defineProperty(ctx, 'currentTime', { get: () => 0.5 + 0.001 * ++reads });
        const map = buildTempoMap(fermataScore, 1, 120);
        for (let frame = 1; frame <= 3000; frame++) {
            const { tick, seconds } = engine.getPosition();
            expect(reads).toBe(frame);
            expect(seconds).toBeCloseTo(0.42 + 0.001 * frame, 6);
            expect(tick).toBeCloseTo(tickAtSeconds(map, seconds), 6);
        }
    });

    it('keeps the practice BPM while a local tempo change stretches the hold', async () => {
        const exercise = {
            ...fermataScore,
            tempos: [
                { tick: 0, bpm: 120 },
                { tick: 960, bpm: 60 },
            ],
        };
        const { engine, positionAt } = await playFrames({ exercise });
        expect(await positionAt(1.205)).toEqual(closeTo(960, 1.125));
        expect(await positionAt(3.955)).toEqual(closeTo(960, 3.875));
        expect(engine.getBpmAt(960)).toBe(60);
        expect(await positionAt(4.58)).toEqual(closeTo(1200, 4.5));
    });

    it('runs on through repeated holds and rests at the final barline', async () => {
        const exercise = { ...fermataScore, holds: [...fermataScore.holds, { tick: 1920, beats: 1 }] };
        const { engine, framesTo } = await playFrames({ exercise });
        const frames = await framesTo(6.2);
        for (const { at, position } of frames) {
            expect(position.seconds).toBeCloseTo(Math.min(6, Math.max(0, at - 0.08)), 6);
        }
        const heldAt = (tick: number) =>
            new Set(frames.filter(({ position }) => position.tick === tick).map(({ position }) => position.seconds));
        expect(heldAt(960).size).toBe(90);
        expect(heldAt(1920).size).toBe(30);
        expect(engine.getStatus()).toBe('ended');
        expect(engine.getPosition()).toEqual(closeTo(3840, 6));
    });

    describe('reaching a hold on the final barline between timer ticks', () => {
        const reachEnd = async () => {
            const exercise = { ...silentScore(1), holds: [{ tick: 1920, beats: 2 }] };
            const playback = await playFrames({ exercise });
            await playback.framesTo(2.075);
            playback.ctx.currentTime = 2.09;
            expect(playback.engine.getStatus()).toBe('playing');
            expect(playback.engine.getPosition()).toEqual(closeTo(1920, 2));
            return playback;
        };

        it('stays at the end through a pause, a tempo change at rest and a resume', async () => {
            const { engine, framesTo } = await reachEnd();
            engine.pause();
            expect(engine.getPosition()).toEqual(closeTo(1920, 2));
            engine.setBpm(60);
            expect(engine.getPosition()).toEqual(closeTo(1920, 4, 60));
            await engine.play();
            for (const { position } of await framesTo(2.5)) {
                expect(position).toEqual(closeTo(1920, 4, 60));
            }
            expect(engine.getStatus()).toBe('ended');
        });

        it('stays at the end through a live tempo change', async () => {
            const { engine } = await reachEnd();
            engine.setBpm(60);
            expect(engine.getPosition()).toEqual(closeTo(1920, 4, 60));
            expect(engine.getStatus()).toBe('ended');
        });
    });

    it('waits at the target through the seek lead-in, then counts the hold', async () => {
        const { engine, framesTo, positionAt } = await playFrames();
        await framesTo(0.5);
        engine.seek(960);
        for (const { position } of await framesTo(0.55)) {
            expect(position).toEqual(closeTo(960, 1));
        }
        expect(await positionAt(1.05)).toEqual(closeTo(960, 1.5));
    });

    it('waits at the entry through a count-in', async () => {
        const { engine, framesTo, positionAt } = await playFrames({ countIn: true });
        const frames = await framesTo(2.07);
        expect(new Set(frames.map(({ status }) => status))).toEqual(new Set(['counting']));
        for (const { position } of frames) {
            expect(position).toEqual(closeTo(0, 0));
        }
        expect(await positionAt(2.33)).toEqual(closeTo(240, 0.25));
        expect(engine.getStatus()).toBe('playing');
    });

    describe('in a loop from 0.5 s to 3.5 s', () => {
        const loop = { startTick: 480, endTick: 1920 };

        it('restarts the seconds on both wraps with each beat in its own pass', async () => {
            const { ctx, framesTo } = await playFrames({ loop });
            const frames = await framesTo(6.5);
            for (const { at, position } of frames) {
                expect(position.seconds).toBeCloseTo(0.5 + (Math.max(0, at - 0.08) % 3), 6);
            }
            const wraps = frames.filter(({ position }, i) => position.tick < (frames[i - 1]?.position.tick ?? 0));
            expect(wraps.map(({ at }) => Math.floor((at - 0.08) / 3))).toEqual([1, 2]);
            expectStarts(ctx.oscillators, [0.08, 0.58, 2.58, 3.08, 3.58, 5.58, 6.08, 6.58]);
        });

        it('reports the live pass after missing two returns and clicks its next beat', async () => {
            const { ctx, framesTo, frameAt } = await playFrames({ loop });
            await framesTo(1);
            expect((await frameAt(6.28)).position).toEqual(closeTo(672, 0.7));
            await framesTo(6.6);
            expectStarts(ctx.oscillators, [0.08, 0.58, 6.58]);
        });
    });

    describe('paused halfway through a hold', () => {
        const pauseMidHold = async () => {
            const playback = await playFrames();
            await playback.framesTo(1.83);
            playback.engine.pause();
            return playback;
        };

        it('keeps the elapsed half while paused and across a tempo change at rest', async () => {
            const { engine, framesTo } = await pauseMidHold();
            for (const { position } of await framesTo(3)) {
                expect(position).toEqual(closeTo(960, 1.75));
            }
            engine.setBpm(60);
            expect(engine.getPosition()).toEqual(closeTo(960, 3.5, 60));
        });

        it('resumes with only the remaining half', async () => {
            const { engine, framesTo } = await pauseMidHold();
            await framesTo(5);
            engine.setBpm(60);
            await engine.play();
            for (const { at, position } of await framesTo(7)) {
                expect(position.seconds).toBeCloseTo(3.5 + Math.max(0, at - 5.08), 6);
                expect(position.tick).toBeCloseTo(960 + 480 * Math.max(0, at - 6.58), 6);
            }
        });

        it('carries progress through a live tempo change and a second pause', async () => {
            const { engine, framesTo, positionAt } = await pauseMidHold();
            engine.setBpm(60);
            await engine.play();
            expect(await positionAt(2.66)).toEqual(closeTo(960, 4.25, 60));
            engine.setBpm(120);
            expect(engine.getPosition()).toEqual(closeTo(960, 2.125));
            await framesTo(2.8475);
            engine.pause();
            expect(engine.getPosition()).toEqual(closeTo(960, 2.3125));
            await framesTo(4);
            await engine.play();
            expect(await positionAt(4.2675)).toEqual(closeTo(960, 2.5));
            expect(await positionAt(4.5175)).toEqual(closeTo(1200, 2.75));
        });

        it('starts the hold over after a seek back to it', async () => {
            const { engine } = await pauseMidHold();
            engine.seek(960);
            expect(engine.getPosition()).toEqual(closeTo(960, 1));
        });
    });
});

describe.each([
    { attack: 'beat-aligned', attackLagSec: 0 },
    { attack: 'early', attackLagSec: 0.03 },
])('hand levels from the first note of a fresh graph, $attack attack', ({ attackLagSec }) => {
    const WARM_CONTEXT_TIME = 37.5;
    const hands = [
        { name: 'RH', hand: 0, other: 1 },
        { name: 'LH', hand: 1, other: 0 },
    ] as const;

    const playFresh = async (configure: (engine: PlaybackEngine) => void) => {
        const { ctx, engine } = makeEngine({
            attackLagSec,
            score: {
                ...tinyScore,
                notes: [
                    { t: 0, d: 480, p: 72, h: 0 },
                    { t: 0, d: 480, p: 48, h: 1 },
                ],
            },
        });
        ctx.currentTime = WARM_CONTEXT_TIME;
        configure(engine);
        await engine.play();
        const hear = (hand: 0 | 1) => {
            const bus = ctx.gains[hand === 0 ? BUS_RH : BUS_LH];
            const source = ctx.sources.find((s) => s.output?.output === bus);
            if (!bus || !source) {
                throw new Error(`hand ${hand} scheduled no note`);
            }
            expect(source.startedAt).toBeCloseTo(WARM_CONTEXT_TIME + 0.08 - attackLagSec, 9);
            return {
                param: bus.gain,
                atStart: paramValueAt(bus.gain, source.startedAt ?? NaN),
                throughout: paramValuesDuring(bus.gain, source, ctx.sampleRate),
            };
        };
        return { ctx, engine, hear };
    };

    describe.each(hands)('$name', ({ hand, other }) => {
        it.each([
            { setting: 'muted', configure: (engine: PlaybackEngine) => engine.setHandMuted(hand, true) },
            { setting: 'at volume zero', configure: (engine: PlaybackEngine) => engine.setHandVolume(hand, 0) },
        ])('passes no signal when $setting before play', async ({ configure }) => {
            const { hear } = await playFresh(configure);
            expect(hear(hand).atStart).toBe(0);
            expect(hear(hand).throughout).toEqual([0]);
            expect(hear(other).throughout).toEqual([1]);
        });

        it('starts at its selected partial volume', async () => {
            const { hear } = await playFresh((engine) => engine.setHandVolume(hand, 0.4));
            expect(hear(hand).atStart).toBeCloseTo(0.4, 9);
            expect(hear(hand).throughout).toEqual([0.4]);
            expect(hear(other).throughout).toEqual([1]);
        });

        it.each(['volume first', 'mute first'])('stays silent when muted with a saved volume, %s', async (order) => {
            const { hear } = await playFresh((engine) => {
                engine.setHandVolume(other, 0.6);
                if (order === 'mute first') {
                    engine.setHandMuted(hand, true);
                }
                engine.setHandVolume(hand, 0.4);
                if (order === 'volume first') {
                    engine.setHandMuted(hand, true);
                }
            });
            expect(hear(hand).atStart).toBe(0);
            expect(hear(hand).throughout).toEqual([0]);
            expect(hear(other).throughout).toEqual([0.6]);
        });

        it('ramps to the saved volume on a live unmute', async () => {
            const { ctx, engine, hear } = await playFresh((fresh) => {
                fresh.setHandVolume(hand, 0.4);
                fresh.setHandMuted(hand, true);
            });
            await advance(ctx, 0.5);
            const unmutedAt = ctx.currentTime;
            engine.setHandMuted(hand, false);
            const { param } = hear(hand);
            expect(param.events).toEqual([{ kind: 'target', target: 0.4, time: unmutedAt, timeConstant: 0.02 }]);
            expect(paramValueAt(param, unmutedAt)).toBe(0);
            expect(paramValueAt(param, unmutedAt + 0.02)).toBeCloseTo(0.4 * (1 - Math.exp(-1)), 9);
            expect(paramValueAt(param, unmutedAt + 0.2)).toBeCloseTo(0.4, 4);
            expect(hear(other).param.events).toEqual([]);
        });
    });

    it('keeps the default mix', async () => {
        const { ctx, hear } = await playFresh(() => {});
        expect(ctx.gains.slice(0, 4).map(({ gain }) => gain.value)).toEqual([0.9, 1, 1, 0.5]);
        expect(hear(0).throughout).toEqual([1]);
        expect(hear(1).throughout).toEqual([1]);
    });
});

describe.each([44100, 48000])('hand levels on a reused graph at %i Hz', (sampleRate) => {
    const hands = [
        { name: 'RH', hand: 0, other: 1 },
        { name: 'LH', hand: 1, other: 0 },
    ] as const;
    const SECOND_CHORD_TICK = 2880;
    const LAG = 0.023;
    const ATTACK_S = 0.1;

    const chord = (t: number, d: number): typeof tinyScore.notes => [
        { t, d, p: 72, h: 0, v: 1 },
        { t, d, p: 48, h: 1, v: 1 },
    ];

    const playChords = async (notes: typeof tinyScore.notes, attackLagSec: number) => {
        const { ctx, engine } = makeEngine({ sampleRate, attackLagSec, score: { ...silentScore(4), notes } });
        await engine.play();
        const advanceTo = async (time: number) => {
            await advance(ctx, time - ctx.currentTime);
            for (const source of ctx.sources) {
                if (source.stoppedAt <= ctx.currentTime) {
                    source.onended?.();
                }
            }
        };
        const render = (): [Float64Array, Float64Array] => [
            renderConstantSignal(ctx, ctx.gains[BUS_RH], ctx.currentTime),
            renderConstantSignal(ctx, ctx.gains[BUS_LH], ctx.currentTime),
        ];
        return { ctx, engine, advanceTo, render };
    };

    const attackAfter = (time: number, hand: 0 | 1, rendered: [Float64Array, Float64Array]) => {
        const from = Math.ceil(time * sampleRate);
        const reference = rendered[hand === 0 ? 1 : 0];
        const first = reference.findIndex((sample, frame) => frame >= from && sample !== 0);
        expect(first).toBeGreaterThan(from);
        const during = (samples: Float64Array) => samples.subarray(first, first + Math.round(ATTACK_S * sampleRate));
        return { selected: during(rendered[hand]), reference: during(reference) };
    };

    const expectLevel = (samples: Float64Array, level: number, tolerance = 0) => {
        expect(samples.length).toBeGreaterThan(0);
        expect(samples.reduce((worst, sample) => Math.max(worst, Math.abs(sample - level)), 0)).toBeLessThanOrEqual(
            tolerance,
        );
    };

    const editRapidly = (ctx: MockContext, engine: PlaybackEngine, hand: 0 | 1, endMuted: boolean) => {
        const edits = [
            () => engine.setHandMuted(hand, true),
            () => engine.setHandMuted(hand, false),
            () => engine.setHandVolume(hand, 0.35),
            () => engine.setHandMuted(hand, true),
            () => engine.setHandMuted(hand, false),
            ...(endMuted ? [() => engine.setHandMuted(hand, true)] : []),
        ];
        for (const [i, edit] of edits.entries()) {
            ctx.currentTime += i > 0 ? 0.009 : 0;
            edit();
        }
    };

    describe.each(hands)('$name', ({ hand, other }) => {
        it.each(
            [0, 0.011, LAG].flatMap((attackLagSec) => [
                { setting: 'muted', level: 0, attackLagSec },
                { setting: 'zero', level: 0, attackLagSec },
                { setting: 'quarter', level: 0.25, attackLagSec },
                { setting: 'untouched', level: 1, attackLagSec },
            ]),
        )('replays $setting from the first sample, $attackLagSec s lead', async ({ setting, level, attackLagSec }) => {
            const { ctx, engine, advanceTo, render } = await playChords(chord(0, 960), attackLagSec);
            await advanceTo(0.34);
            engine.pause();
            engine.seek(0);
            await advanceTo(0.75);
            if (setting === 'muted') {
                engine.setHandMuted(hand, true);
            } else if (setting !== 'untouched') {
                engine.setHandVolume(hand, level);
            }
            await advanceTo(1.4);
            const replayAt = ctx.currentTime;
            await engine.play({ countIn: false });
            await advanceTo(1.8);

            const { selected, reference } = attackAfter(replayAt, hand, render());
            expectLevel(selected, level);
            expectLevel(reference, 1);
        });

        describe.each([
            { ending: 'unmuted', endMuted: false, level: 0.35 },
            { ending: 'muted', endMuted: true, level: 0 },
        ])('rapid edits ending $ending', ({ endMuted, level }) => {
            it('glide on a held note to the latest level and stay there', async () => {
                const { ctx, engine, advanceTo, render } = await playChords(chord(0, 3840), 0);
                await advanceTo(0.5);
                const editedAt = ctx.currentTime;
                editRapidly(ctx, engine, hand, endMuted);
                await advanceTo(1.8);

                const rendered = render();
                const live = rendered[hand].subarray(Math.floor((editedAt - 0.1) * sampleRate));
                const largestStep = live.reduce(
                    (largest, sample, i) => Math.max(largest, Math.abs(sample - (live[i - 1] ?? sample))),
                    0,
                );
                expect(largestStep).toBeGreaterThan(0);
                expect(largestStep).toBeLessThanOrEqual(1 / (0.02 * sampleRate));
                expectLevel(live.subarray(Math.ceil(0.5 * sampleRate)), level, 1e-4);
                expectLevel(rendered[other].subarray(Math.ceil(0.1 * sampleRate)), 1);
            });

            it.each([
                { when: 'during a rest', editAt: 0.9, seekAt: 1.3 },
                { when: 'as the last note dies away', editAt: 0.605, seekAt: 0.69 },
            ])('made $when hold from the first sample of the next attack', async ({ editAt, seekAt }) => {
                const notes = [...chord(0, 240), ...chord(SECOND_CHORD_TICK, 480)];
                const { ctx, engine, advanceTo, render } = await playChords(notes, LAG);
                await advanceTo(editAt);
                editRapidly(ctx, engine, hand, endMuted);
                await advanceTo(seekAt);
                engine.seek(SECOND_CHORD_TICK);
                await advanceTo(seekAt + 0.4);

                const { selected, reference } = attackAfter(seekAt, hand, render());
                expectLevel(selected, level);
                expectLevel(reference, 1);
            });
        });
    });
});

describe('audio context creation failure recovery', () => {
    const study38: typeof tinyScore = {
        ...silentScore(4, 3, 8),
        defaultBpm: 90,
        tempos: [{ tick: 0, bpm: 90, src: 'metronome' }],
        notes: [
            { t: 720, d: 240, p: 64, h: 0 },
            { t: 960, d: 240, p: 67, h: 0 },
            { t: 960, d: 240, p: 48, h: 1 },
            { t: 1200, d: 240, p: 72, h: 0 },
        ],
    };

    const notSupported = () => new DOMException('AudioContext not supported', 'NotSupportedError');

    it.each([1, 2])(
        'retries after %d consecutive synchronous throws, preserving position, tempo, loop and hand mix',
        async (failures) => {
            const onUnhandled = vi.fn();
            process.on('unhandledRejection', onUnhandled);
            try {
                const ctx = new MockContext();
                let attempts = 0;
                const createContext = vi.fn(() => {
                    attempts += 1;
                    if (attempts <= failures) {
                        throw notSupported();
                    }
                    return ctx;
                });
                const loadBuffers = vi.fn(async () => fakeBuffers(0));
                const onWarning = vi.fn();
                const { engine, statuses } = makeEngine({
                    score: study38,
                    bpm: 90,
                    createContext,
                    loadBuffers,
                    onWarning,
                });

                const loop = { startTick: 720, endTick: 2160 };
                engine.setLoop(loop);
                engine.seek(840);
                engine.setHandMuted(1, true);
                engine.setHandVolume(0, 0.45);

                for (let tap = 1; tap <= failures; tap++) {
                    await expect(engine.play()).resolves.toBeUndefined();
                    expect(onUnhandled).not.toHaveBeenCalled();
                    expect(createContext).toHaveBeenCalledTimes(tap);
                    expect(onWarning).toHaveBeenCalledTimes(tap);
                    expect(onWarning).toHaveBeenLastCalledWith('audio_context_unavailable');
                    expect(engine.getStatus()).toBe('idle');
                    expect(statuses).toEqual([]);
                    expect(engine.getPositionTicks()).toBe(840);
                    expect(vi.getTimerCount()).toBe(0);
                    expect(loadBuffers).not.toHaveBeenCalled();
                    expect(ctx.gains).toHaveLength(0);
                    expect(ctx.sources).toHaveLength(0);

                    await vi.advanceTimersByTimeAsync(1000);
                    expect(createContext).toHaveBeenCalledTimes(tap);
                    expect(loadBuffers).not.toHaveBeenCalled();
                    expect(engine.getPositionTicks()).toBe(840);
                }

                await expect(engine.play()).resolves.toBeUndefined();
                expect(createContext).toHaveBeenCalledTimes(failures + 1);
                expect(loadBuffers).toHaveBeenCalledTimes(1);
                expect(engine.getStatus()).toBe('playing');
                expect(vi.getTimerCount()).toBe(1);

                await advance(ctx, 0.48);
                expect(engine.getPositionTicks()).toBeCloseTo(1128, 6);
                expect(engine.getBpm()).toBe(90);
                expect(engine.getLoop()).toEqual(loop);
                expect(ctx.gains[BUS_LH]?.gain.value).toBe(0);
                expect(ctx.gains[BUS_RH]?.gain.value).toBeCloseTo(0.45, 6);

                const expected960At = 0.08 + (960 - 840) / 720;
                const startsAt960 = ctx.sources.filter((s) => Math.abs((s.startedAt ?? -1) - expected960At) < 0.001);
                expect(startsAt960).toHaveLength(2);
                expect(onWarning).toHaveBeenCalledTimes(failures);
                expect(onUnhandled).not.toHaveBeenCalled();
                engine.destroy();
            } finally {
                process.off('unhandledRejection', onUnhandled);
            }
        },
    );

    it('resolves and recovers when no onWarning consumer is provided', async () => {
        const ctx = new MockContext();
        const createContext = vi
            .fn<() => AudioContextLike>()
            .mockImplementationOnce(() => {
                throw notSupported();
            })
            .mockImplementationOnce(() => ctx);
        const { engine, statuses } = makeEngine({ createContext, onWarning: undefined });

        await expect(engine.play()).resolves.toBeUndefined();
        expect(engine.getStatus()).toBe('idle');
        expect(statuses).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);

        await expect(engine.play()).resolves.toBeUndefined();
        expect(engine.getStatus()).toBe('playing');
        expect(vi.getTimerCount()).toBe(1);
        engine.destroy();
    });

    it('deduplicates an immediate double tap during recovery and ignores taps once playing', async () => {
        const ctx = new MockContext();
        const buffersGate = deferred<PianoBuffers>();
        const createContext = vi
            .fn<() => AudioContextLike>()
            .mockImplementationOnce(() => {
                throw notSupported();
            })
            .mockImplementation(() => ctx);
        const loadBuffers = vi.fn(() => buffersGate.promise);
        const { engine } = makeEngine({ createContext, loadBuffers });

        await expect(engine.play()).resolves.toBeUndefined();

        const firstRetry = engine.play();
        const secondRetry = engine.play();
        buffersGate.resolve(fakeBuffers(0));
        await Promise.all([firstRetry, secondRetry]);

        expect(createContext).toHaveBeenCalledTimes(2);
        expect(loadBuffers).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        expect(engine.getStatus()).toBe('playing');

        await expect(engine.play()).resolves.toBeUndefined();
        expect(createContext).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);

        await advance(ctx, 16);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        expect(engine.getStatus()).toBe('ended');
    });

    it('allows pause and later retry after a failure, and blocks retry after destroy', async () => {
        const ctx = new MockContext();
        const createContext = vi
            .fn<() => AudioContextLike>()
            .mockImplementationOnce(() => {
                throw notSupported();
            })
            .mockImplementation(() => ctx);
        const loadBuffers = vi.fn(async () => fakeBuffers(0));
        const onWarning = vi.fn();
        const { engine, statuses } = makeEngine({ createContext, loadBuffers, onWarning });

        await engine.play();
        engine.pause();
        expect(engine.getStatus()).toBe('idle');
        expect(statuses).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);

        await engine.play();
        expect(engine.getStatus()).toBe('playing');
        expect(loadBuffers).toHaveBeenCalledTimes(1);
        engine.destroy();

        const destroyedFactory = vi.fn<() => AudioContextLike>(() => {
            throw notSupported();
        });
        const destroyedWarn = vi.fn();
        const second = makeEngine({ createContext: destroyedFactory, onWarning: destroyedWarn });
        await second.engine.play();
        expect(destroyedFactory).toHaveBeenCalledTimes(1);
        expect(destroyedWarn).toHaveBeenCalledTimes(1);

        second.engine.destroy();
        await expect(second.engine.play()).resolves.toBeUndefined();
        expect(destroyedFactory).toHaveBeenCalledTimes(1);
        expect(destroyedWarn).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['pause', 'destroy'] as const)(
        'suppresses warning and graph setup when %s runs during createContext',
        async (action) => {
            const onWarning = vi.fn();
            const loadBuffers = vi.fn(async () => fakeBuffers(0));
            const ctx = new MockContext();
            let engineRef: PlaybackEngine | null = null;
            let phase: 'throw' | 'return' | 'normal' = 'throw';
            const createContext = vi.fn(() => {
                if (phase === 'throw') {
                    engineRef?.[action]();
                    throw notSupported();
                }
                if (phase === 'return') {
                    engineRef?.[action]();
                }
                return ctx;
            });
            const { engine } = makeEngine({ createContext, loadBuffers, onWarning });
            engineRef = engine;

            await expect(engine.play()).resolves.toBeUndefined();
            expect(onWarning).not.toHaveBeenCalled();
            expect(ctx.gains).toHaveLength(0);
            expect(loadBuffers).not.toHaveBeenCalled();

            phase = 'return';
            await expect(engine.play()).resolves.toBeUndefined();
            expect(onWarning).not.toHaveBeenCalled();
            expect(ctx.gains).toHaveLength(0);
            expect(loadBuffers).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);

            phase = 'normal';
            await expect(engine.play()).resolves.toBeUndefined();
            if (action === 'pause') {
                expect(engine.getStatus()).toBe('playing');
                expect(loadBuffers).toHaveBeenCalledTimes(1);
            } else {
                expect(engine.getStatus()).toBe('idle');
                expect(loadBuffers).not.toHaveBeenCalled();
            }
            engine.destroy();
        },
    );

    it('preserves cancellation of in-flight sample loading after a context creation failure', async () => {
        const ctx = new MockContext();
        const buffersGate = deferred<PianoBuffers>();
        const createContext = vi
            .fn<() => AudioContextLike>()
            .mockImplementationOnce(() => {
                throw notSupported();
            })
            .mockImplementation(() => ctx);
        const loadBuffers = vi.fn(() => buffersGate.promise);
        const { engine } = makeEngine({ createContext, loadBuffers });

        await engine.play();
        const pending = engine.play();
        await advance(ctx, 0.2);
        expect(engine.getStatus()).toBe('loading');

        engine.pause();
        buffersGate.resolve(fakeBuffers(0));
        await pending;
        await advance(ctx, 1);

        expect(engine.getStatus()).toBe('idle');
        expect(ctx.sources).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);

        await engine.play();
        expect(engine.getStatus()).toBe('playing');
        expect(vi.getTimerCount()).toBe(1);
        engine.destroy();
    });
});

describe('resume that leaves the clock stopped', () => {
    const resumeFailed = () => new DOMException('resume failed', 'InvalidStateError');
    const startClock = (ctx: MockContext) => {
        ctx.resume = async () => {
            ctx.state = 'running';
        };
    };

    it.each([false, true])(
        'keeps the paused place when resume rejects, then plays on the next Play (count-in %s)',
        async (countIn) => {
            const onWarning = vi.fn();
            const { ctx, engine, statuses } = makeEngine({ onWarning });
            const loop = { startTick: 480, endTick: 4320 };
            engine.setLoop(loop);
            engine.seek(480);
            engine.setHandMuted(1, true);
            engine.setHandVolume(0, 0.45);
            engine.setMetronome(true);
            await engine.play();
            await advance(ctx, 1);
            ctx.state = 'suspended';
            ctx.onstatechange?.();
            expect(engine.getStatus()).toBe('paused');
            const pausedAt = engine.getPositionTicks();
            expect(pausedAt).toBeGreaterThan(480);
            const sources = ctx.sources.length;
            const oscillators = ctx.oscillators.length;
            const emitted = [...statuses];

            ctx.resumeImpl = () => Promise.reject(resumeFailed());
            await expect(engine.play({ countIn })).resolves.toBeUndefined();
            await vi.advanceTimersByTimeAsync(1000);

            expect(engine.getStatus()).toBe('paused');
            expect(statuses).toEqual(emitted);
            expect(engine.getPositionTicks()).toBe(pausedAt);
            expect(engine.getLoop()).toEqual(loop);
            expect(ctx.gains[BUS_LH]?.gain.value).toBe(0);
            expect(ctx.gains[BUS_RH]?.gain.value).toBeCloseTo(0.45, 6);
            expect(ctx.sources).toHaveLength(sources);
            expect(ctx.oscillators).toHaveLength(oscillators);
            expect(vi.getTimerCount()).toBe(0);
            expect(onWarning.mock.calls).toEqual([['audio_context_unavailable']]);

            startClock(ctx);
            await engine.play();
            expect(engine.getStatus()).toBe('playing');
            await advance(ctx, 0.5);
            expect(engine.getPositionTicks()).toBeCloseTo(pausedAt + (0.5 - 0.08) / SPT_120, 3);
            expect(ctx.sources.length).toBeGreaterThan(sources);
            expect(ctx.oscillators.length).toBeGreaterThan(oscillators);
            expect(onWarning).toHaveBeenCalledTimes(1);
            engine.destroy();
        },
    );

    const FAILURES: Record<string, (ctx: MockContext) => void> = {
        rejects: (ctx) => {
            ctx.state = 'suspended';
            ctx.resume = () => Promise.reject(resumeFailed());
        },
        'throws synchronously': (ctx) => {
            ctx.state = 'suspended';
            ctx.resume = () => {
                throw resumeFailed();
            };
        },
        'fulfills while interrupted': (ctx) => {
            ctx.state = 'interrupted';
            ctx.resume = () => Promise.resolve();
        },
    };

    it.each(
        Object.keys(FAILURES).flatMap((failure) =>
            [true, false].flatMap((cached) => [true, false].map((countIn) => ({ failure, cached, countIn }))),
        ),
    )(
        'neither loads nor schedules when resume $failure (cached $cached, count-in $countIn)',
        async ({ failure, cached, countIn }) => {
            const onWarning = vi.fn();
            const loadBuffers = vi.fn(async () => fakeBuffers());
            const { ctx, engine, statuses } = makeEngine({ loadBuffers, onWarning });
            if (cached) {
                await engine.play();
                await advance(ctx, 1);
                engine.pause();
            }
            const status = engine.getStatus();
            const position = engine.getPositionTicks();
            const loads = loadBuffers.mock.calls.length;
            const sources = ctx.sources.length;
            const emitted = [...statuses];

            FAILURES[failure]?.(ctx);
            await expect(engine.play({ countIn })).resolves.toBeUndefined();
            await vi.advanceTimersByTimeAsync(1000);

            expect(engine.getStatus()).toBe(status);
            expect(statuses).toEqual(emitted);
            expect(engine.getPositionTicks()).toBe(position);
            expect(loadBuffers).toHaveBeenCalledTimes(loads);
            expect(ctx.sources).toHaveLength(sources);
            expect(ctx.oscillators).toHaveLength(0);
            expect(vi.getTimerCount()).toBe(0);
            expect(onWarning.mock.calls).toEqual([['audio_context_unavailable']]);

            startClock(ctx);
            await engine.play({ countIn });
            expect(engine.getStatus()).toBe(countIn ? 'counting' : 'playing');
            expect(loadBuffers).toHaveBeenCalledTimes(1);
            await advance(ctx, countIn ? 4.5 : 0.5);
            expect(engine.getPositionTicks()).toBeGreaterThan(position);
            expect(onWarning).toHaveBeenCalledTimes(1);
            engine.destroy();
        },
    );

    it('plays normally when a redundant resume rejects on a running context', async () => {
        const onWarning = vi.fn();
        const { ctx, engine } = makeEngine({ resume: () => Promise.reject(resumeFailed()), onWarning });
        await engine.play();
        expect(engine.getStatus()).toBe('playing');
        await advance(ctx, 16);
        expect(ctx.sources).toHaveLength(tinyScore.notes.length);
        expect(engine.getStatus()).toBe('ended');
        expect(onWarning).not.toHaveBeenCalled();
    });
});

describe('short notes through brief timer stalls', () => {
    const STALL_BEATS = [6, 17, 28];
    const ANCHOR_RH = 60;
    const ANCHOR_LH = 48;

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const releaseTimeOf = (source: MockSource) =>
        source.output?.gain.targets.find((event) => event.kind === 'target' && event.target === 0)?.time ?? NaN;

    const cases = [72, 98, 144].flatMap((bpm) =>
        [0, 0.016, 0.03].flatMap((rise) =>
            [24, 180].flatMap((d) =>
                [false, true].map((stalled) => ({
                    bpm,
                    rise,
                    d,
                    stalled,
                    label: `${bpm} BPM, ${rise * 1000} ms rise, ${d}-tick notes, ${stalled ? 'stalled' : 'steady'}`,
                })),
            ),
        ),
    );

    it.each(cases)('lands all 32 attacks within 1 ms ($label)', async ({ bpm, rise, d, stalled }) => {
        const notes = Array.from({ length: 32 }, (_, i) => ({
            t: i * 480,
            d,
            p: i % 2 === 0 ? ANCHOR_RH : ANCHOR_LH,
            h: (i % 2) as 0 | 1,
        }));
        const score = { ...silentScore(8), defaultBpm: bpm, notes };
        const { ctx, engine } = makeEngine({ score, bpm, attackLagSec: rise });
        await engine.play();

        const beatSec = 60 / bpm;
        const stalls = stalled
            ? STALL_BEATS.map((beat) => {
                  const at = 0.08 + beat * beatSec;
                  return { from: at - 0.18, to: at + 0.04 };
              })
            : [];
        const totalSteps = Math.ceil((0.08 + 32 * beatSec + 0.5) / 0.025);
        for (let step = 1; step <= totalSteps; step++) {
            const time = step * 0.025;
            ctx.currentTime = time;
            if (!stalls.some(({ from, to }) => time >= from && time <= to)) {
                await vi.advanceTimersByTimeAsync(25);
            }
        }

        expect(engine.getStatus()).toBe('ended');
        expect(ctx.sources).toHaveLength(32);

        const spt = 60 / (bpm * 480);
        for (let i = 0; i < 32; i++) {
            const source = ctx.sources[i];
            if (!source) {
                throw new Error(`missing source for beat ${i}`);
            }
            const beatAt = 0.08 + i * beatSec;
            const startedAt = source.startedAt ?? NaN;
            expect(Math.abs(startedAt + rise - beatAt)).toBeLessThan(0.001);
            expect(source.stoppedAt).toBeGreaterThan(startedAt);
            const expectedHand = (i % 2) as 0 | 1;
            expect(source.output?.output).toBe(ctx.gains[expectedHand === 0 ? BUS_RH : BUS_LH]);
            expect(pitchOf(source)).toBe(expectedHand === 0 ? ANCHOR_RH : ANCHOR_LH);
            const expectedRelease = Math.max(startedAt + 0.05, beatAt + d * spt - rise);
            expect(releaseTimeOf(source)).toBeCloseTo(expectedRelease, 4);
            expect(source.stoppedAt).toBeCloseTo(expectedRelease + 0.35, 4);
        }
    });
});

describe('short notes inside a loop through a brief timer stall', () => {
    const LOOP = { startTick: 1920, endTick: 5760 };
    const RESUME_LATE = 0.032;

    const chord = (t: number, d: number): ScoreNote[] => [
        { t, d, p: 60, h: HAND_RH },
        { t, d, p: 48, h: HAND_LH },
    ];

    const playStalled = async ({
        notes,
        until,
        stalls = [],
        loop = LOOP,
        bpm = 120,
        rise = 0,
        click = false,
    }: {
        notes: typeof tinyScore.notes;
        until: number;
        stalls?: Array<{ beat: number; lead: number }>;
        loop?: LoopRegion | null;
        bpm?: number;
        rise?: number;
        click?: boolean;
    }) => {
        const onWarning = vi.fn();
        const score = { ...silentScore(4), defaultBpm: bpm, notes };
        const { ctx, engine } = makeEngine({ score, bpm, attackLagSec: rise, onWarning });
        engine.setMetronome(click);
        engine.setLoop(loop);
        engine.seek(1920);
        await engine.play();
        const gaps = stalls.map(({ beat, lead }) => ({ last: beat - lead, resume: beat + RESUME_LATE }));
        const callbacks = Array.from({ length: Math.round(until / 0.025) }, (_, i) => (i + 1) * 0.025)
            .filter((time) => !gaps.some(({ last, resume }) => time > last && time < resume))
            .concat(gaps.flatMap(({ last, resume }) => [last, resume]));
        for (const time of callbacks.sort((a, b) => a - b)) {
            ctx.currentTime = time;
            await vi.advanceTimersByTimeAsync(25);
        }
        const voices = ctx.sources.map((source) => ({
            pitch: (source.buffer as unknown as { midi: number }).midi,
            hand: source.output?.output === ctx.gains[BUS_RH] ? HAND_RH : HAND_LH,
            heardAt: (source.startedAt ?? NaN) + rise,
            lead: (source.startedAt ?? NaN) + rise - source.createdAt,
            release: source.output?.gain.targets.find(({ kind }) => kind === 'target')?.time,
            stop: source.stoppedAt,
        }));
        return { ctx, voices, onWarning };
    };

    const matrix = [LOOP, null].flatMap((loop) =>
        [12, 432].flatMap((d) =>
            [0, 0.016].flatMap((rise) =>
                [98, 120, 144].flatMap((bpm) =>
                    [0.21, 0.178, 0.146, 0.09].map((lead) => ({
                        loop,
                        d,
                        rise,
                        bpm,
                        lead,
                        kind: loop ? 'loop' : 'linear',
                    })),
                ),
            ),
        ),
    );

    it.each(matrix)(
        'strikes both hands once on the beat ($kind, $d ticks, $rise s rise, $bpm BPM, last callback $lead s before)',
        async ({ loop, d, rise, bpm, lead }) => {
            const beat = 0.08 + 60 / bpm;
            const { voices } = await playStalled({
                notes: chord(2400, d),
                until: beat + 0.2,
                stalls: [{ beat, lead }],
                loop,
                bpm,
                rise,
            });
            expect(voices.map(({ pitch, hand }) => [pitch, hand])).toEqual([
                [60, HAND_RH],
                [48, HAND_LH],
            ]);
            const release = beat - rise + Math.max(0.05, (d * 60) / (bpm * 480));
            for (const voice of voices) {
                expect(Math.abs(voice.heardAt - beat)).toBeLessThan(0.001);
                expect(voice.release).toBeCloseTo(release, 6);
                expect(voice.stop).toBeCloseTo(release + 0.35, 6);
            }
        },
    );

    it.each([LOOP, null])('treats notes beyond the 240 ms window as late (loop: %o)', async (loop) => {
        const stalls = [{ beat: 0.58, lead: 0.26 }];
        const expired = await playStalled({ notes: chord(2400, 12), until: 0.8, stalls, loop });
        expect(expired.voices).toEqual([]);
        const live = await playStalled({ notes: chord(2400, 432), until: 0.8, stalls, loop });
        expect(live.voices.map(({ heardAt, release }) => [heardAt, release])).toEqual(
            [0, 1].map(() => [expect.closeTo(0.612, 6), expect.closeTo(1.03, 6)]),
        );
    });

    it('keeps attacks and clicks on time through a stall in each of three passes', async () => {
        const beats = [0.58, 4.58, 8.58];
        const { ctx, voices } = await playStalled({
            notes: chord(2400, 12),
            until: 9,
            stalls: beats.map((beat) => ({ beat, lead: 0.178 })),
            click: true,
        });
        expect(voices.map(({ heardAt }) => heardAt)).toEqual(
            beats.flatMap((beat) => [expect.closeTo(beat, 6), expect.closeTo(beat, 6)]),
        );
        expectHeard(ctx, grid(0.08, 0.5, 19));
    });

    it('queues notes near and after the return at most 120 ms ahead and never the loop end', async () => {
        const at = (t: number, p: number): ScoreNote => ({ t, d: 12, p, h: HAND_RH });
        const { voices } = await playStalled({
            notes: [at(1920, 48), at(1968, 51), at(5520, 54), at(5664, 57), at(5760, 60)],
            until: 4.2,
        });
        expect(voices.map(({ pitch, heardAt }) => [pitch, heardAt])).toEqual(
            [
                [48, 0.08],
                [51, 0.13],
                [54, 3.83],
                [57, 3.98],
                [48, 4.08],
                [51, 4.13],
            ].map(([pitch, time = NaN]) => [pitch, expect.closeTo(time, 6)]),
        );
        const [inPass = NaN, ...aroundReturn] = voices.slice(2).map(({ lead }) => lead);
        expect(inPass).toBeGreaterThan(0.214);
        expect(inPass).toBeLessThan(0.24);
        for (const lead of aroundReturn) {
            expect(lead).toBeGreaterThan(0.094);
            expect(lead).toBeLessThan(0.12);
        }
    });

    it('defers early notes in order while 64 voices ring, then queues each as a voice frees', async () => {
        const notes: ScoreNote[] = [
            ...Array.from({ length: 64 }, (_, i) => ({ t: 1920, d: i === 0 ? 456 : 480, p: 60, h: HAND_RH }) as const),
            { t: 2880, d: 12, p: 48, h: HAND_LH },
            { t: 2892, d: 12, p: 51, h: HAND_LH },
        ];
        const { ctx, voices, onWarning } = await playStalled({
            notes,
            until: 1.3,
            stalls: [{ beat: 1.08, lead: 0.13 }],
        });
        expect(voices.slice(64).map(({ pitch, heardAt }) => [pitch, heardAt])).toEqual([
            [48, expect.closeTo(1.08, 6)],
            [51, expect.closeTo(1.0925, 6)],
        ]);
        expect(ctx.sources.slice(64).map(({ createdAt }) => createdAt)).toEqual([
            expect.closeTo(0.925, 6),
            expect.closeTo(0.95, 6),
        ]);
        for (const { createdAt } of ctx.sources) {
            const ringing = ctx.sources.filter((other) => other.createdAt <= createdAt && other.stoppedAt > createdAt);
            expect(ringing.length).toBeLessThanOrEqual(64);
        }
        expect(onWarning).not.toHaveBeenCalled();
    });
});

describe('edits while a loop note is queued 120 to 240 ms ahead', () => {
    const LOOP = { startTick: 1920, endTick: 5760 };
    const BEAT = 0.58;
    const TARGETS = [60, 48];
    const HELD = 72;
    const AFTER_LOOP = 54;
    const RESUME_AT = 0.612;

    interface Setup {
        lead: number;
        rise: number;
        d: number;
    }
    const SETUPS: Setup[] = [0.21, 0.178, 0.146].flatMap((lead) =>
        [0, 0.016].flatMap((rise) => [12, 432].map((d) => ({ lead, rise, d }))),
    );
    const eachSetup = <const T extends object>(cases: readonly T[]) =>
        cases.flatMap((edit) => SETUPS.map((setup) => ({ ...edit, ...setup })));

    const pitchOf = (source: MockSource) => (source.buffer as unknown as { midi: number }).midi;
    const beatOfTick = (tick: number) => 0.08 + (tick - LOOP.startTick) * SPT_120;
    const retimed = (beatAt: number, editAt: number, bpm: number) => editAt + ((beatAt - editAt) * 120) / bpm;

    const playToEdit = async ({ lead, rise, d, editAt = BEAT - lead }: Setup & { editAt?: number }) => {
        const notes: ScoreNote[] = [
            { t: 1920, d: 3840, p: HELD, h: HAND_RH },
            { t: 2400, d, p: 60, h: HAND_RH },
            { t: 2400, d, p: 48, h: HAND_LH },
            { t: 5760, d: 12, p: AFTER_LOOP, h: HAND_RH },
        ];
        const { ctx, engine } = makeEngine({ score: { ...silentScore(4), notes }, attackLagSec: rise });
        engine.setLoop(LOOP);
        engine.seek(LOOP.startTick);
        await engine.play();
        await advance(ctx, 0.325);
        expect(ctx.sources.map(pitchOf)).toEqual([HELD]);
        const lastCallback = BEAT - lead;
        ctx.currentTime = lastCallback;
        await vi.advanceTimersByTimeAsync(25);
        const [held, ...queued] = ctx.sources;
        expect(queued.map(pitchOf)).toEqual(TARGETS);
        for (const source of queued) {
            expect(source.createdAt).toBe(lastCallback);
            expect(source.startedAt).toBeCloseTo(BEAT - rise, 6);
        }
        if (!held) {
            throw new Error('expected the held note to be ringing');
        }
        ctx.currentTime = editAt;

        const attacks = (pitches: number[], after = editAt) =>
            ctx.sources
                .filter((s) => pitches.includes(pitchOf(s)) && (s.startedAt ?? 0) > after)
                .filter((s) => (s.startedAt ?? 0) < s.stoppedAt && !s.output?.disconnected)
                .map((s) => [pitchOf(s), (s.startedAt ?? NaN) + rise]);
        const resumeCallbacks = async (until: number) => {
            ctx.currentTime = RESUME_AT;
            await vi.advanceTimersByTimeAsync(25);
            await advance(ctx, until - RESUME_AT);
        };
        return { ctx, engine, editAt, held, queued, attacks, resumeCallbacks };
    };

    const chordAt = (time: number) => TARGETS.map((pitch) => [pitch, expect.closeTo(time, 6)]);

    const expectNeverStarts = (sources: MockSource[], editAt: number) => {
        for (const source of sources) {
            expect(source.startedAt).toBeGreaterThan(editAt);
            expect(source.stoppedAt).toBe(editAt);
            expect(source.output?.disconnected).toBe(true);
            expect(source.onended).toBeNull();
        }
    };

    const expectFadedAt = (source: MockSource, time: number) => {
        expect(source.output?.gain.events).toEqual([{ kind: 'target', target: 0, time, timeConstant: 0.02 }]);
        expect(source.stoppedAt).toBeCloseTo(time + 0.08, 9);
    };

    const expectRelease = (source: MockSource | undefined, release: number) => {
        const time = expect.closeTo(release, 6);
        expect(source?.output?.gain.targets).toEqual([
            { kind: 'set', target: source?.output?.gain.value, time },
            { kind: 'target', target: 0, time },
        ]);
        expect(source?.stoppedAt).toBeCloseTo(release + 0.35, 6);
    };

    it.each(
        eachSetup([
            { action: 'pause', beatAfterPlay: (editAt: number) => 0.08 + BEAT - editAt },
            { action: 'stop', beatAfterPlay: () => BEAT },
        ]),
    )(
        '$action silences the chord until play strikes it once ($lead s ahead, $rise s rise, $d ticks)',
        async ({ action, beatAfterPlay, ...setup }) => {
            const { ctx, engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine[action]();
            expectNeverStarts(queued, editAt);
            expectFadedAt(held, editAt);
            await resumeCallbacks(1);
            expect(attacks([HELD, ...TARGETS])).toEqual([]);

            const playedAt = ctx.currentTime;
            await engine.play();
            await advance(ctx, 1);
            expect(attacks(TARGETS)).toEqual(chordAt(playedAt + beatAfterPlay(editAt)));
        },
    );

    it.each(
        eachSetup([
            { to: 1920, wait: 0.55 },
            { to: 2880, wait: 3.55 },
        ]),
    )(
        'a seek to $to moves the chord to its new time ($lead s ahead, $rise s rise, $d ticks)',
        async ({ to, wait, ...setup }) => {
            const { engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.seek(to);
            expectNeverStarts(queued, editAt);
            expectFadedAt(held, editAt);
            await resumeCallbacks(editAt + wait + 0.2);
            expect(attacks(TARGETS)).toEqual(chordAt(editAt + wait));
        },
    );

    it.each(eachSetup([{ bpm: 60 }, { bpm: 108 }, { bpm: 180 }]))(
        'a change to $bpm BPM strikes the chord once on its new beat ($lead s ahead, $rise s rise, $d ticks)',
        async ({ bpm, ...setup }) => {
            const { engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.setBpm(bpm);
            expectNeverStarts(queued, editAt);
            expectRelease(held, retimed(beatOfTick(5760), editAt, bpm) - setup.rise);
            await resumeCallbacks(1.5);
            expect(attacks([HELD, ...TARGETS])).toEqual(chordAt(retimed(BEAT, editAt, bpm)));
        },
    );

    it.each(
        eachSetup([
            { hand: HAND_RH, name: 'right hand over a held key', muted: BUS_RH, other: BUS_LH },
            { hand: HAND_LH, name: 'idle left hand', muted: BUS_LH, other: BUS_RH },
        ]),
    )(
        'muting the $name silences only its queued note ($lead s ahead, $rise s rise, $d ticks)',
        async ({ hand, muted, other, ...setup }) => {
            const { ctx, engine, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.setHandMuted(hand, true);
            await resumeCallbacks(1);
            expect(attacks([HELD, ...TARGETS])).toEqual(chordAt(BEAT));
            const from = Math.ceil((BEAT - setup.rise) * ctx.sampleRate);
            const peak = (bus: number) =>
                renderConstantSignal(ctx, ctx.gains[bus], 1)
                    .subarray(from)
                    .reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
            expect(peak(muted)).toBeLessThan(0.01);
            expect(peak(other)).toBeGreaterThan(0.6);
            expect(paramValueAt(ctx.gains[other]?.gain ?? new MockParam(), BEAT)).toBe(1);
        },
    );

    it.each(SETUPS)(
        'clearing the loop strikes the chord once and plays on past it ($lead s ahead, $rise s rise, $d ticks)',
        async (setup) => {
            const { engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.setLoop(null);
            expectNeverStarts(queued, editAt);
            expectRelease(held, beatOfTick(5760) - setup.rise);
            await resumeCallbacks(4.7);
            expect(attacks([HELD, ...TARGETS, AFTER_LOOP])).toEqual([
                ...chordAt(BEAT),
                [AFTER_LOOP, expect.closeTo(beatOfTick(5760), 6)],
            ]);
        },
    );

    it.each(
        eachSetup([
            { endTick: 2400, release: beatOfTick(2400) },
            { endTick: 2352, release: beatOfTick(2352) },
            { endTick: 2160, release: beatOfTick(5760) },
        ]),
    )(
        'shortening the loop to $endTick removes the chord from every pass ($lead s ahead, $rise s rise, $d ticks)',
        async ({ endTick, release, ...setup }) => {
            const { engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.setLoop({ ...LOOP, endTick });
            expectNeverStarts(queued, editAt);
            expectRelease(held, release - setup.rise);
            await resumeCallbacks(2);
            expect(attacks(TARGETS)).toEqual([]);
            expect(attacks([HELD]).length).toBeGreaterThan(1);
        },
    );

    describe('a slowdown then a shorter loop during a delayed callback', () => {
        const SETUPS_AT_178_MS = SETUPS.filter(({ lead }) => lead === 0.178);

        it.each(
            [
                { editAt: 0.48, endTick: 2400 },
                { editAt: 0.48, endTick: 2352 },
                { editAt: 0.55, endTick: 2400 },
            ].flatMap((edit) => SETUPS_AT_178_MS.map((setup) => ({ ...setup, ...edit }))),
        )(
            'drops the original and the retimed chord ($editAt s, end $endTick, $rise s rise, $d ticks)',
            async ({ endTick, ...setup }) => {
                const { ctx, engine, editAt, held, queued, attacks, resumeCallbacks } = await playToEdit(setup);
                engine.setBpm(60);
                const requeued = ctx.sources.slice(3);
                expect(requeued.map(pitchOf)).toEqual(TARGETS);
                engine.setLoop({ ...LOOP, endTick });
                expectNeverStarts([...queued, ...requeued], editAt);

                const returnAt = retimed(beatOfTick(endTick), editAt, 60);
                expectRelease(held, returnAt - setup.rise);
                const pass = (endTick - LOOP.startTick) * SPT_120 * 2;
                await resumeCallbacks(returnAt + pass + 0.2);
                expect(attacks([HELD, ...TARGETS])).toEqual(
                    [returnAt, returnAt + pass].map((at) => [HELD, expect.closeTo(at, 6)]),
                );
            },
        );

        it.each([
            { endTick: 2880, kept: true },
            { endTick: 2400, kept: false },
        ])('handles a chord already in its sample rise (end $endTick, kept: $kept)', async ({ endTick, kept }) => {
            const editAt = 0.568;
            const setup = { lead: 0.178, rise: 0.016, d: 432, editAt };
            const { ctx, engine, queued, attacks, resumeCallbacks } = await playToEdit(setup);
            engine.setBpm(60);
            engine.setLoop({ ...LOOP, endTick });
            for (const source of queued) {
                if (kept) {
                    expectRelease(source, BEAT + 432 * SPT_120 * 2 - setup.rise);
                } else {
                    expectFadedAt(source, editAt);
                }
            }
            await resumeCallbacks(1.4);
            expect(attacks(TARGETS)).toEqual([]);
            expect(ctx.sources.filter((s) => TARGETS.includes(pitchOf(s)))).toEqual(queued);
        });
    });
});

describe('dense passage with a full voice pool', () => {
    const PITCHES = [48, 51, 54, 57, 60, 63, 66, 69];

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const deliverEnded = (ctx: MockContext) => {
        for (const source of ctx.sources) {
            if (source.onended && source.stoppedAt <= ctx.currentTime) {
                source.onended();
            }
        }
        for (const osc of ctx.oscillators) {
            if (osc.onended && osc.stoppedAt <= ctx.currentTime) {
                osc.onended();
            }
        }
    };

    const stepClock = async (ctx: MockContext, stepSec: number, order: 'ends-first' | 'timer-first') => {
        ctx.currentTime += stepSec;
        if (order === 'ends-first') {
            deliverEnded(ctx);
            await vi.advanceTimersByTimeAsync(25);
        } else {
            await vi.advanceTimersByTimeAsync(25);
            deliverEnded(ctx);
        }
    };

    const advanceReleasingSources = async (
        ctx: MockContext,
        seconds: number,
        order: 'ends-first' | 'timer-first' = 'ends-first',
    ) => {
        const steps = Math.ceil(seconds / 0.025);
        let peakActive = 0;
        for (let i = 0; i < steps; i++) {
            await stepClock(ctx, seconds / steps, order);
            const live = ctx.sources.filter((source) => source.onended !== null).length;
            peakActive = Math.max(peakActive, live);
        }
        return peakActive;
    };

    const denseNotes = (groups: number, d: number) =>
        Array.from({ length: groups }, (_, g) =>
            PITCHES.map((p, k) => ({ t: g * 120, d, p, h: (k < 4 ? 1 : 0) as 0 | 1 })),
        ).flat();

    it.each(['ends-first', 'timer-first'] as const)(
        'keeps all 256 starts without warning when voices free before the original window (%s)',
        async (order) => {
            const onWarning = vi.fn();
            const score = { ...silentScore(2), defaultBpm: 200, notes: denseNotes(32, 120) };
            const { ctx, engine } = makeEngine({ score, bpm: 200, attackLagSec: 0.02, onWarning });
            await engine.play();
            const peakActive = await advanceReleasingSources(ctx, 3.2, order);

            expect(engine.getStatus()).toBe('ended');
            expect(peakActive).toBe(64);
            expect(onWarning).not.toHaveBeenCalled();
            expect(ctx.sources).toHaveLength(256);

            const spt = 60 / (200 * 480);
            for (let g = 0; g < 32; g++) {
                const expectedBeat = 0.08 + g * 120 * spt;
                const slice = ctx.sources.slice(g * 8, (g + 1) * 8);
                expect(slice.map(pitchOf)).toEqual(PITCHES);
                for (const source of slice) {
                    expect(Math.abs((source.startedAt ?? NaN) + 0.02 - expectedBeat)).toBeLessThan(0.001);
                }
            }
        },
    );

    it.each(['timer-first', 'ends-first'] as const)(
        'reconciles stopped sources before cap checks after a stall (%s)',
        async (order) => {
            const onWarning = vi.fn();
            const notes = denseNotes(9, 120).map((note) => (note.t === 7 * 120 ? { ...note, d: 24 } : note));
            const score = { ...silentScore(2), defaultBpm: 200, notes };
            const { ctx, engine } = makeEngine({ score, bpm: 200, attackLagSec: 0.02, onWarning });
            await engine.play();

            await advanceReleasingSources(ctx, 0.45, order);
            expect(ctx.sources).toHaveLength(64);

            ctx.currentTime = 0.65;
            if (order === 'timer-first') {
                await vi.advanceTimersByTimeAsync(25);
                deliverEnded(ctx);
            } else {
                deliverEnded(ctx);
                await vi.advanceTimersByTimeAsync(25);
            }
            const peakAfterRecovery = await advanceReleasingSources(ctx, 2.0, order);

            expect(engine.getStatus()).toBe('ended');
            expect(peakAfterRecovery).toBeLessThanOrEqual(64);
            expect(onWarning).not.toHaveBeenCalled();
            expect(ctx.sources).toHaveLength(72);

            const finalBeatStarts = ctx.sources.filter(
                (source) => source.startedAt !== null && Math.abs(source.startedAt - 0.66) < 0.001,
            );
            expect(finalBeatStarts).toHaveLength(8);
            expect(finalBeatStarts.map(pitchOf)).toEqual(PITCHES);
        },
    );

    it('rejects a chord inside the original window just before the first voices stop, without premature release', async () => {
        const onWarning = vi.fn();
        const notes = [
            ...denseNotes(8, 120),
            ...PITCHES.map((p, k) => ({ t: 800, d: 120, p, h: (k < 4 ? 1 : 0) as 0 | 1 })),
        ];
        const score = { ...silentScore(2), defaultBpm: 200, notes };
        const { ctx, engine } = makeEngine({ score, bpm: 200, attackLagSec: 0.02, onWarning });
        await engine.play();

        for (let step = 1; step <= 19; step++) {
            ctx.currentTime = step * 0.025;
            await vi.advanceTimersByTimeAsync(25);
        }

        expect(ctx.currentTime).toBeCloseTo(0.475, 6);
        expect(ctx.sources).toHaveLength(64);
        expect(onWarning).toHaveBeenCalledTimes(1);
        expect(onWarning).toHaveBeenCalledWith('too_many_voices');
    });

    it('unblocks optional prefetch once stopped sources pass their stop time even before onended fires', async () => {
        const onWarning = vi.fn();
        const notes = [
            ...denseNotes(8, 120),
            ...PITCHES.map((p, k) => ({ t: 960, d: 120, p, h: (k < 4 ? 1 : 0) as 0 | 1 })),
        ];
        const score = { ...silentScore(2), defaultBpm: 200, notes };
        const { ctx, engine } = makeEngine({ score, bpm: 200, attackLagSec: 0.02, onWarning });
        await engine.play();

        for (let step = 1; step <= 19; step++) {
            ctx.currentTime = step * 0.025;
            await vi.advanceTimersByTimeAsync(25);
        }
        expect(ctx.sources).toHaveLength(64);
        expect(onWarning).not.toHaveBeenCalled();

        ctx.currentTime = 0.5;
        await vi.advanceTimersByTimeAsync(25);
        expect(ctx.sources).toHaveLength(72);
        expect(onWarning).not.toHaveBeenCalled();
    });

    it.each(['ends-first', 'timer-first'] as const)(
        'preserves the 64-source limit and single warning under sustained overload (%s)',
        async (order) => {
            const onWarning = vi.fn();
            const score = { ...silentScore(2), defaultBpm: 200, notes: denseNotes(24, 1920) };
            const { ctx, engine } = makeEngine({ score, bpm: 200, attackLagSec: 0.02, onWarning });
            await engine.play();
            const peakActive = await advanceReleasingSources(ctx, 3.2, order);

            expect(engine.getStatus()).toBe('ended');
            expect(peakActive).toBe(64);
            expect(onWarning).toHaveBeenCalledTimes(1);
            expect(onWarning).toHaveBeenCalledWith('too_many_voices');
            expect(ctx.sources).toHaveLength(80);
        },
    );
});

describe('controls 120 to 239 ms before a target attack', () => {
    const LAG = 0.016;
    const TARGET_TICK = 1920;
    const TARGET_BEAT = 2.08;

    const linearScore = {
        ...silentScore(4),
        notes: Array.from({ length: 8 }, (_, i) => [
            { t: i * 480, d: 120, p: i >= 4 ? 72 : 60, h: 0 as const },
            { t: i * 480, d: 120, p: i >= 4 ? 55 : 48, h: 1 as const },
        ]).flat(),
    };

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const audibleSources = (ctx: MockContext) =>
        ctx.sources.filter((s) => s.startedAt !== null && s.startedAt < s.stoppedAt);

    const advanceToTick = async (ctx: MockContext, time: number) => {
        const pre = Math.floor((time - 0.025) / 0.025) * 0.025;
        if (pre > ctx.currentTime) {
            await advance(ctx, pre - ctx.currentTime);
        }
        ctx.currentTime = time;
        await vi.advanceTimersByTimeAsync(25);
    };

    const playToOffset = async (offset: number, options?: { loop?: LoopRegion | null; metronome?: boolean }) => {
        const { ctx, engine } = makeEngine({ score: linearScore, bpm: 120, attackLagSec: LAG });
        if (options?.loop) {
            engine.setLoop(options.loop);
        }
        if (options?.metronome) {
            engine.setMetronome(true);
        }
        await engine.play();
        const editAt = TARGET_BEAT - offset;
        await advanceToTick(ctx, editAt);
        const queuedTarget = ctx.sources.filter(
            (s) => s.startedAt !== null && Math.abs(s.startedAt - (TARGET_BEAT - LAG)) < 1e-4 && s.stoppedAt > editAt,
        );
        return { ctx, engine, editAt, queuedTarget };
    };

    describe.each([0.119, 0.12, 0.18, 0.239])('at %s s before the bar-2 target', (offset) => {
        it.each(['pause', 'stop', 'destroy'] as const)(
            '%s silences the queued target with no audible attack',
            async (action) => {
                const { ctx, engine, editAt, queuedTarget } = await playToOffset(offset);
                expect(queuedTarget).toHaveLength(2);

                engine[action]();
                for (const source of queuedTarget) {
                    expect(source.stoppedAt).toBeLessThanOrEqual(editAt);
                    expect(source.output?.disconnected).toBe(true);
                    expect(source.onended).toBeNull();
                }

                await advance(ctx, 1);
                expect(audibleSources(ctx).filter((s) => (s.startedAt ?? 0) > editAt)).toEqual([]);
            },
        );

        it('seek cancels the queued target and replays cleanly without duplicate onsets', async () => {
            const { ctx, engine, editAt, queuedTarget } = await playToOffset(offset);
            expect(queuedTarget).toHaveLength(2);

            engine.seek(480);
            for (const source of queuedTarget) {
                expect(source.stoppedAt).toBeLessThanOrEqual(editAt);
                expect(source.output?.disconnected).toBe(true);
            }

            await advance(ctx, 2.5);
            const afterSeek = audibleSources(ctx).filter((s) => (s.startedAt ?? 0) > editAt);
            const targetStarts = afterSeek.filter((s) => pitchOf(s) === 72 || pitchOf(s) === 55);
            const expectedTargetAt = editAt + 0.05 + (TARGET_TICK - 480) * SPT_120 - LAG;
            const atTarget = targetStarts.filter((s) => Math.abs((s.startedAt ?? 0) - expectedTargetAt) < 1e-3);
            expect(atTarget).toHaveLength(2);
            expect(afterSeek.some((s) => Math.abs((s.startedAt ?? 0) - (TARGET_BEAT - LAG)) < 1e-3)).toBe(false);
        });

        it('setHandMuted attenuates the already-queued LH target before it sounds', async () => {
            const { ctx, engine, queuedTarget } = await playToOffset(offset);
            expect(queuedTarget).toHaveLength(2);

            engine.setHandMuted(1, true);
            const lhBus = ctx.gains[BUS_LH];
            const rhBus = ctx.gains[BUS_RH];
            const lhSource = queuedTarget.find((s) => s.output?.output === lhBus);
            const rhSource = queuedTarget.find((s) => s.output?.output === rhBus);
            if (!lhBus || !rhBus || !lhSource || !rhSource) {
                throw new Error('expected queued RH and LH target sources');
            }
            expect(paramValueAt(lhBus.gain, lhSource.startedAt ?? NaN)).toBeLessThan(0.01);
            expect(paramValueAt(rhBus.gain, rhSource.startedAt ?? NaN)).toBe(1);

            await advance(ctx, 0.5);
            const atTarget = audibleSources(ctx).filter(
                (s) => Math.abs((s.startedAt ?? 0) - (TARGET_BEAT - LAG)) < 1e-3,
            );
            expect(atTarget).toHaveLength(2);
        });

        it('setBpm replaces the queued target once at the retimed beat', async () => {
            const { ctx, engine, editAt, queuedTarget } = await playToOffset(offset);
            expect(queuedTarget).toHaveLength(2);

            engine.setBpm(60);
            for (const source of queuedTarget) {
                expect(source.stoppedAt).toBeLessThanOrEqual(editAt);
                expect(source.output?.disconnected).toBe(true);
            }

            await advance(ctx, 1);
            const afterEdit = audibleSources(ctx).filter((s) => (s.startedAt ?? 0) > editAt);
            const retimedAt = editAt + offset * 2 - LAG;
            const retimed = afterEdit.filter((s) => Math.abs((s.startedAt ?? 0) - retimedAt) < 1e-3);
            expect(retimed).toHaveLength(2);
            expect(afterEdit.some((s) => Math.abs((s.startedAt ?? 0) - (TARGET_BEAT - LAG)) < 1e-3)).toBe(false);
        });

        it('setLoop cancels out-of-loop queued content and wraps cleanly with metronome intact', async () => {
            const { ctx, engine, editAt, queuedTarget } = await playToOffset(offset, { metronome: true });
            expect(queuedTarget).toHaveLength(2);

            engine.setLoop({ startTick: 0, endTick: TARGET_TICK });
            for (const source of queuedTarget) {
                expect(source.stoppedAt).toBeLessThanOrEqual(editAt);
                expect(source.output?.disconnected).toBe(true);
            }

            await advance(ctx, 3.9 - ctx.currentTime);
            const audible = audibleSources(ctx);
            expect(audible.filter((s) => pitchOf(s) === 72 || pitchOf(s) === 55)).toEqual([]);
            const wrapStarts = audible.filter((s) => Math.abs((s.startedAt ?? 0) - (TARGET_BEAT - LAG)) < 1e-3);
            expect(wrapStarts).toHaveLength(2);
            expect(wrapStarts.map(pitchOf).sort((a, b) => a - b)).toEqual([48, 60]);
            expectHeard(ctx, grid(0.08, 0.5, 8));
        });

        it('clearing a loop schedules the linear target once with no stale wrap content', async () => {
            const { ctx, engine, editAt } = await playToOffset(offset, {
                loop: { startTick: 0, endTick: TARGET_TICK },
                metronome: true,
            });

            engine.setLoop(null);
            await advance(ctx, 2.8 - ctx.currentTime);

            const afterEdit = audibleSources(ctx).filter((s) => (s.startedAt ?? 0) > editAt);
            const atTarget = afterEdit.filter((s) => Math.abs((s.startedAt ?? 0) - (TARGET_BEAT - LAG)) < 1e-3);
            expect(atTarget).toHaveLength(2);
            expect(atTarget.map(pitchOf).sort((a, b) => a - b)).toEqual([55, 72]);
            expectHeard(ctx, grid(0.08, 0.5, 6));
        });

        it('preserves count-in timing and cancels an early-window entry on pause', async () => {
            const { ctx, engine } = makeEngine({ score: linearScore, bpm: 120, attackLagSec: LAG });
            await engine.play({ countIn: true });
            const editAt = TARGET_BEAT - offset;
            await advanceToTick(ctx, editAt);
            expect(engine.getStatus()).toBe('counting');
            const queuedEntry = ctx.sources.filter(
                (s) =>
                    s.startedAt !== null && Math.abs(s.startedAt - (TARGET_BEAT - LAG)) < 1e-4 && s.stoppedAt > editAt,
            );
            expect(queuedEntry).toHaveLength(2);

            engine.pause();
            for (const source of queuedEntry) {
                expect(source.stoppedAt).toBeLessThanOrEqual(editAt);
                expect(source.output?.disconnected).toBe(true);
            }
            await advance(ctx, 0.5);
            expect(audibleSources(ctx)).toEqual([]);
            expectHeard(ctx, grid(0.08, 0.5, 4));
        });
    });
});

describe('a live seek before a late timer callback', () => {
    const LEAD_BY_PITCH: Record<number, number> = { 48: 0, 60: 0.016, 72: 0.03 };
    const DESTINATION_TICK = 1920;

    const chordAt = (t: number, d = 360) => [
        { t, d, p: 48, h: 1 as const },
        { t, d, p: 60, h: 0 as const },
        { t, d, p: 72, h: 0 as const },
    ];

    const leadedBuffers = () => {
        const buffers = fakeBuffers(0);
        for (const [midi, lag] of Object.entries(LEAD_BY_PITCH)) {
            const voice = buffers.get(Number(midi));
            if (voice) {
                voice.attackLagSec = lag;
            }
        }
        return buffers;
    };

    const pitchOf = (source: MockSource) =>
        (source.buffer as unknown as { midi: number }).midi + Math.round(12 * Math.log2(source.playbackRate.value));

    const nominalAttackOf = (source: MockSource) => (source.startedAt ?? NaN) + (LEAD_BY_PITCH[pitchOf(source)] ?? 0);

    const isAudible = (node: { startedAt: number | null; stoppedAt: number }) =>
        node.startedAt !== null && node.startedAt < node.stoppedAt;

    const audibleAfter = <T extends { startedAt: number | null; stoppedAt: number }>(
        nodes: readonly T[],
        time: number,
    ) => nodes.filter((node) => isAudible(node) && (node.startedAt ?? -Infinity) > time);

    const expectClickAt = (click: MockOscillator | undefined, freq: number, at: number) => {
        expect(click?.frequency.value).toBe(freq);
        expect(Math.abs((click?.startedAt ?? NaN) - at)).toBeLessThanOrEqual(0.001);
    };

    const expectChordAt = (sources: readonly MockSource[], at: number) => {
        expect(sources.map(pitchOf)).toEqual([48, 60, 72]);
        for (const source of sources) {
            expect(source.playbackRate.value).toBe(1);
            expect(Math.abs(nominalAttackOf(source) - at)).toBeLessThanOrEqual(0.001);
        }
    };

    const setupSeek = async (options?: {
        notes?: typeof tinyScore.notes;
        click?: boolean;
        countIn?: boolean;
        loop?: LoopRegion | null;
        onStatus?: (status: PlaybackStatus) => void;
        onPositionJump?: () => void;
    }) => {
        const score = { ...silentScore(5), notes: options?.notes ?? chordAt(DESTINATION_TICK) };
        const made = makeEngine({
            score,
            bpm: 120,
            buffers: leadedBuffers(),
            onStatus: options?.onStatus,
            onPositionJump: options?.onPositionJump,
        });
        if (options?.loop) {
            made.engine.setLoop(options.loop);
        }
        if (options?.click ?? true) {
            made.engine.setMetronome(true);
        }
        await made.engine.play({ countIn: options?.countIn });
        await advance(made.ctx, 0.25);
        return { ...made, score, seekAt: made.ctx.currentTime };
    };

    it.each([360, 48].flatMap((duration) => [10, 25, 49, 51, 90, 174].map((delayMs) => ({ duration, delayMs }))))(
        'lands the accent and $duration-tick chord at +50 ms with a $delayMs ms first callback',
        async ({ duration, delayMs }) => {
            const { ctx, engine, seekAt } = await setupSeek({ notes: chordAt(DESTINATION_TICK, duration) });
            const sourcesBefore = ctx.sources.length;
            const clicksBefore = ctx.oscillators.length;
            const timersBefore = vi.getTimerCount();

            engine.seek(DESTINATION_TICK);
            expect(vi.getTimerCount()).toBe(timersBefore);

            ctx.currentTime = seekAt + delayMs / 1000;
            await vi.advanceTimersToNextTimerAsync();

            const firstClicks = ctx.oscillators.slice(clicksBefore);
            const chord = ctx.sources.slice(sourcesBefore);
            expect({
                accentMs: firstClicks.map((c) => Math.round(((c.startedAt ?? NaN) - seekAt) * 1000)),
                attacksMs: chord.map((s) => Math.round((nominalAttackOf(s) - seekAt) * 1000)),
            }).toEqual({ accentMs: [50], attacksMs: [50, 50, 50] });
            expectClickAt(firstClicks[0], 1800, seekAt + 0.05);
            expectChordAt(chord, seekAt + 0.05);

            for (const source of chord) {
                const pitch = pitchOf(source);
                const lead = LEAD_BY_PITCH[pitch] ?? 0;
                expect(source.output?.output).toBe(pitch === 48 ? ctx.gains[BUS_LH] : ctx.gains[BUS_RH]);
                const releases = source.output?.gain.events.filter((e) => e.kind === 'target' && e.target === 0) ?? [];
                expect(releases).toHaveLength(1);
                const expectedRelease = Math.max(
                    (source.startedAt ?? 0) + 0.05,
                    seekAt + 0.05 + duration * SPT_120 - lead,
                );
                expect(releases[0]?.time).toBeCloseTo(expectedRelease, 4);
                expect(source.stoppedAt).toBeCloseTo(expectedRelease + 0.35, 4);
            }

            await advance(ctx, 2);
            expect(ctx.sources.slice(sourcesBefore)).toHaveLength(3);
            expect(vi.getTimerCount()).toBe(timersBefore);

            const barClicks = ctx.oscillators.slice(clicksBefore).filter(isAudible);
            expect(barClicks.map((osc) => osc.frequency.value)).toEqual([1800, 1300, 1300, 1300, 1800]);
            barClicks.forEach((osc, i) => expect(osc.startedAt).toBeCloseTo(seekAt + 0.05 + i * 0.5, 4));
        },
    );

    it.each([
        { name: 'pause', act: (engine: PlaybackEngine) => engine.pause() },
        { name: 'stop', act: (engine: PlaybackEngine) => engine.stop() },
        { name: 'seek to a rest', act: (engine: PlaybackEngine) => engine.seek(2880) },
        { name: 'tempo change', act: (engine: PlaybackEngine) => engine.setBpm(90) },
    ])('cancels obsolete future sources and clicks on $name 5 ms after the jump', async ({ name, act }) => {
        const notes = [{ t: 0, d: 960, p: 60, h: 0 as const }, ...chordAt(DESTINATION_TICK)];
        const { ctx, engine, seekAt } = await setupSeek({ notes });
        const alreadySounding = ctx.sources[0];
        if (!alreadySounding || (alreadySounding.startedAt ?? Infinity) >= seekAt) {
            throw new Error('expected a bar-1 note already sounding before seek');
        }
        const sourcesBeforeSeek = ctx.sources.length;
        const clicksBeforeSeek = ctx.oscillators.length;

        engine.seek(DESTINATION_TICK);
        const destSources = ctx.sources.slice(sourcesBeforeSeek);
        const destClicks = ctx.oscillators.slice(clicksBeforeSeek);
        expect(destSources).toHaveLength(3);
        expect(destClicks).toHaveLength(1);
        const soundingStopsAfterSeek = alreadySounding.stopTimes.length;

        const editAt = seekAt + 0.005;
        ctx.currentTime = editAt;
        const sourcesBeforeEdit = ctx.sources.length;
        const clicksBeforeEdit = ctx.oscillators.length;
        act(engine);

        for (const source of destSources) {
            expect(source.stoppedAt).toBeLessThanOrEqual(source.startedAt ?? -Infinity);
            expect(source.stoppedAt).toBe(editAt);
            expect(source.output?.disconnected).toBe(true);
            expect(source.onended).toBeNull();
        }
        destClicks.forEach((click) => expectSilencedAt(click, editAt));
        expect(alreadySounding.output?.disconnected).toBe(false);
        expect(alreadySounding.output?.gain.events.at(-1)).toEqual({
            kind: 'target',
            target: 0,
            time: seekAt,
            timeConstant: 0.02,
        });
        expect(alreadySounding.stoppedAt).toBeCloseTo(seekAt + 0.08, 6);
        expect(alreadySounding.stopTimes).toHaveLength(soundingStopsAfterSeek);

        await advance(ctx, 0.5);
        if (name === 'pause' || name === 'stop') {
            for (const source of ctx.sources.slice(sourcesBeforeEdit)) {
                expect(source.stoppedAt).toBeLessThanOrEqual(source.startedAt ?? -Infinity);
                expect(source.output?.disconnected).toBe(true);
            }
            ctx.oscillators.slice(clicksBeforeEdit).forEach((click) => expectSilencedAt(click, editAt));
            expect(audibleAfter(ctx.sources, editAt)).toEqual([]);
            expect(audibleAfter(ctx.oscillators, editAt)).toEqual([]);
        } else if (name === 'seek to a rest') {
            expect(audibleAfter(ctx.sources, editAt)).toEqual([]);
            const restClicks = audibleAfter(ctx.oscillators, editAt);
            expect(restClicks.map((osc) => osc.frequency.value)).toEqual([1300, 1300]);
            restClicks.forEach((osc, i) => expect(osc.startedAt).toBeCloseTo(editAt + 0.05 + i * 0.5, 4));
        } else {
            expect(ctx.sources.slice(sourcesBeforeEdit).filter(isAudible).map(pitchOf)).toEqual([48, 60, 72]);
            const retimedClicks = ctx.oscillators.slice(clicksBeforeEdit).filter(isAudible);
            expect(retimedClicks.map((c) => c.frequency.value)).toEqual([1800, 1300]);
            expect(retimedClicks[0]?.startedAt).toBeCloseTo(editAt, 4);
            expect(retimedClicks[1]?.startedAt).toBeCloseTo(editAt + 60 / 90, 4);
        }
    });

    it('restores a sustained note once when seeking inside it', async () => {
        const { ctx, engine, seekAt } = await setupSeek({
            notes: [{ t: DESTINATION_TICK, d: 1920, p: 60, h: 0 as const }],
        });
        const sourcesBefore = ctx.sources.length;

        engine.seek(2400);
        ctx.currentTime = seekAt + 0.09;
        await vi.advanceTimersToNextTimerAsync();
        await advance(ctx, 0.05);

        const restored = ctx.sources.slice(sourcesBefore);
        expect(restored).toHaveLength(1);
        const source = restored[0]!;
        expect(Math.abs(nominalAttackOf(source) - (seekAt + 0.05))).toBeLessThanOrEqual(0.001);
        const releases = source.output?.gain.events.filter((e) => e.kind === 'target' && e.target === 0) ?? [];
        expect(releases).toHaveLength(1);
        const expectedRelease = seekAt + 0.05 + (3840 - 2400) * SPT_120 - (LEAD_BY_PITCH[60] ?? 0);
        expect(releases[0]?.time).toBeCloseTo(expectedRelease, 4);
        expect(source.stoppedAt).toBeCloseTo(expectedRelease + 0.35, 4);

        await advance(ctx, 1.6);
        expect(ctx.sources.slice(sourcesBefore)).toHaveLength(1);
    });

    it.each([
        { name: 'weak beat', tick: 2400, click: true, notes: chordAt(2400), expectedFreq: 1300 },
        {
            name: 'click off',
            tick: DESTINATION_TICK,
            click: false,
            notes: chordAt(DESTINATION_TICK),
            expectedFreq: null,
        },
    ])('preserves landing without duplicated attacks on $name', async ({ tick, click, notes, expectedFreq }) => {
        const { ctx, engine, seekAt } = await setupSeek({ notes, click });
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;

        engine.seek(tick);
        ctx.currentTime = seekAt + 0.09;
        await vi.advanceTimersToNextTimerAsync();

        const clicks = ctx.oscillators.slice(clicksBefore);
        if (expectedFreq === null) {
            expect(clicks).toHaveLength(0);
        } else {
            expect(clicks).toHaveLength(1);
            expectClickAt(clicks[0], expectedFreq, seekAt + 0.05);
        }
        expectChordAt(ctx.sources.slice(sourcesBefore), seekAt + 0.05);

        await advance(ctx, 0.4);
        expect(ctx.sources.slice(sourcesBefore)).toHaveLength(3);
        if (expectedFreq === null) {
            expect(ctx.oscillators.slice(clicksBefore)).toHaveLength(0);
        }
    });

    it('interrupts count-in cleanly and lands the destination on time', async () => {
        const { ctx, engine, statuses, seekAt } = await setupSeek({ countIn: true });
        expect(engine.getStatus()).toBe('counting');
        const futureCountIn = ctx.oscillators.filter((osc) => (osc.startedAt ?? 0) > seekAt);
        expect(futureCountIn.length).toBeGreaterThan(0);
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;

        engine.seek(DESTINATION_TICK);
        futureCountIn.forEach((click) => expectSilencedAt(click, seekAt));
        expect(statuses.slice(-2)).toEqual(['counting', 'playing']);

        ctx.currentTime = seekAt + 0.09;
        await vi.advanceTimersToNextTimerAsync();
        await advance(ctx, 0.4);

        const clicks = ctx.oscillators.slice(clicksBefore);
        expect(clicks.map((osc) => osc.frequency.value)).toEqual([1800, 1300]);
        expectClickAt(clicks[0], 1800, seekAt + 0.05);
        expectChordAt(ctx.sources.slice(sourcesBefore), seekAt + 0.05);
    });

    it('keeps loop return timing and accent count intact after a late callback', async () => {
        const notes = [...chordAt(DESTINATION_TICK), ...chordAt(3600, 120)];
        const { ctx, engine, seekAt } = await setupSeek({
            notes,
            loop: { startTick: DESTINATION_TICK, endTick: 3840 },
        });
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;

        engine.seek(3600);
        ctx.currentTime = seekAt + 0.09;
        await vi.advanceTimersToNextTimerAsync();
        await advance(ctx, 2.3);

        const afterSeek = ctx.sources.slice(sourcesBefore);
        const returnAt = seekAt + 0.05 + (3840 - 3600) * SPT_120;
        const expectedBeats = [seekAt + 0.05, returnAt, returnAt + 1.75, returnAt + 2];
        expect(afterSeek).toHaveLength(expectedBeats.length * 3);
        expectedBeats.forEach((beat, pass) => expectChordAt(afterSeek.slice(pass * 3, pass * 3 + 3), beat));

        const clicks = ctx.oscillators.slice(clicksBefore).filter(isAudible);
        expect(clicks.map((osc) => osc.frequency.value)).toEqual([1800, 1300, 1300, 1300, 1800]);
        clicks.forEach((osc, i) => expect(osc.startedAt).toBeCloseTo(returnAt + i * 0.5, 4));
    });

    it('schedules nothing on a paused seek until play starts at +80 ms', async () => {
        const { ctx, engine } = await setupSeek();
        engine.pause();
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;

        engine.seek(DESTINATION_TICK);
        expect(engine.getStatus()).toBe('paused');
        expect(ctx.sources).toHaveLength(sourcesBefore);
        expect(ctx.oscillators).toHaveLength(clicksBefore);

        ctx.currentTime += 0.1;
        const playAt = ctx.currentTime;
        await engine.play();
        await advance(ctx, 0.2);

        const clicks = ctx.oscillators.slice(clicksBefore);
        expect(clicks).toHaveLength(1);
        expectClickAt(clicks[0], 1800, playAt + 0.08);
        expectChordAt(ctx.sources.slice(sourcesBefore), playAt + 0.08);
    });

    it('preserves jump-before-ended status order when seeking to the end and replays from tick 0', async () => {
        const events: string[] = [];
        const { ctx, engine, statuses, score } = await setupSeek({
            notes: [...chordAt(0), ...chordAt(DESTINATION_TICK)],
            onStatus: (status) => events.push(`status:${status}`),
            onPositionJump: () => events.push('jump'),
        });
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;

        engine.seek(score.totalTicks);
        expect(statuses.slice(-2)).toEqual(['playing', 'ended']);
        expect(events.lastIndexOf('jump')).toBeGreaterThan(-1);
        expect(events.lastIndexOf('jump')).toBeLessThan(events.lastIndexOf('status:ended'));
        expect(ctx.sources.slice(sourcesBefore)).toHaveLength(0);
        expect(ctx.oscillators.slice(clicksBefore)).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);

        const replayAt = ctx.currentTime;
        await engine.play();
        await advance(ctx, 0.2);

        expect(engine.getStatus()).toBe('playing');
        const replayClicks = ctx.oscillators.slice(clicksBefore);
        expect(replayClicks).toHaveLength(1);
        expectClickAt(replayClicks[0], 1800, replayAt + 0.08);
        expectChordAt(ctx.sources.slice(sourcesBefore), replayAt + 0.08);
    });

    it('mutes the LH bus right after the seek while RH sources still land at +50 ms', async () => {
        const { ctx, engine, seekAt } = await setupSeek();
        const sourcesBefore = ctx.sources.length;

        engine.seek(DESTINATION_TICK);
        engine.setHandMuted(1, true);
        ctx.currentTime = seekAt + 0.09;
        await vi.advanceTimersToNextTimerAsync();
        await advance(ctx, 0.2);

        const lhBus = ctx.gains[BUS_LH]!;
        const rhBus = ctx.gains[BUS_RH]!;
        expect(paramValueAt(lhBus.gain, seekAt + 0.05)).toBe(0);
        expect(paramValueAt(lhBus.gain, seekAt + 0.2)).toBe(0);
        expect(paramValueAt(rhBus.gain, seekAt + 0.05)).toBe(1);

        const chord = ctx.sources.slice(sourcesBefore);
        expectChordAt(chord, seekAt + 0.05);
        expect(chord.filter((s) => s.output?.output === rhBus).map(pitchOf)).toEqual([60, 72]);
    });
});

describe('startup status listener interruptions', () => {
    const SELECTED_TICK = 3000;
    const loop: LoopRegion = { startTick: 2400, endTick: 6240 };
    type Interruption = 'pause' | 'stop' | 'destroy';

    const interruptStart = async (on: PlaybackStatus, action: Interruption, region: LoopRegion | null = null) => {
        let armed = true;
        const { ctx, engine, statuses } = makeEngine({
            onStatus: (status) => {
                if (armed && status === on) {
                    armed = false;
                    engine[action]();
                }
            },
        });
        engine.setLoop(region);
        engine.setMetronome(true);
        engine.seek(SELECTED_TICK);
        await engine.play({ countIn: on === 'counting' });
        await advance(ctx, 0.5);
        return { ctx, engine, statuses };
    };

    const expectSilent = (ctx: MockContext) => {
        expect(vi.getTimerCount()).toBe(0);
        expect(ctx.sources).toHaveLength(0);
        expect(ctx.oscillators).toHaveLength(0);
    };

    const starts = [
        { start: 'direct', on: 'playing' },
        { start: 'count-in', on: 'counting' },
    ] as const;
    const recoverable = starts.flatMap((start) => [
        { ...start, action: 'pause', region: null, tick: SELECTED_TICK } as const,
        { ...start, action: 'stop', region: null, tick: 0 } as const,
        { ...start, action: 'stop', region: loop, tick: loop.startTick } as const,
    ]);

    it.each(recoverable)(
        '$action from the $on callback holds at $tick, then plays once',
        async ({ on, action, region, tick }) => {
            const { ctx, engine, statuses } = await interruptStart(on, action, region);

            expect(statuses).toEqual(['loading', on, 'paused']);
            expect(engine.getPositionTicks()).toBe(tick);
            expectSilent(ctx);

            const resumedAt = ctx.currentTime;
            await engine.play();
            expect(vi.getTimerCount()).toBe(1);
            await advance(ctx, 0.05);

            expect(engine.getStatus()).toBe('playing');
            const entering = tinyScore.notes.filter((n) => n.t === tick || (n.t < tick && n.t + n.d > tick));
            const entryStarts = ctx.sources.filter((s) => Math.abs((s.startedAt ?? 0) - resumedAt - 0.08) < 1e-6);
            expect(entryStarts).toHaveLength(entering.length);

            engine.destroy();
            expect(vi.getTimerCount()).toBe(0);
        },
    );

    it.each(['pause', 'stop'] as const)('counts in once after %s interrupts a count-in', async (action) => {
        const { ctx, engine } = await interruptStart('counting', action);
        const resumedAt = ctx.currentTime;

        await engine.play({ countIn: true });

        expect(engine.getStatus()).toBe('counting');
        expect(vi.getTimerCount()).toBe(1);
        const clickTimes = ctx.oscillators.map((osc) => osc.startedAt ?? 0);
        expect(clickTimes[0]).toBeCloseTo(resumedAt + 0.08, 6);
        expect(new Set(clickTimes).size).toBe(clickTimes.length);
    });

    it.each(starts)('destroy from the $on callback is final', async ({ on }) => {
        const { ctx, engine, statuses } = await interruptStart(on, 'destroy');
        expect(statuses).toEqual(['loading', on, 'idle']);
        expectSilent(ctx);

        await engine.play();
        await engine.play({ countIn: true });
        await advance(ctx, 0.5);

        expect(engine.getStatus()).toBe('idle');
        expectSilent(ctx);
    });

    it.each(starts)('an uninterrupted $start start runs one scheduler until the end', async ({ on }) => {
        const { ctx, engine } = makeEngine({ score: silentScore(1) });
        await engine.play({ countIn: on === 'counting' });
        expect(engine.getStatus()).toBe(on);
        expect(vi.getTimerCount()).toBe(1);
        await advance(ctx, 4.2);
        expect(engine.getStatus()).toBe('ended');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the hold progress when a resume inside a fermata is paused again', async () => {
        let interrupt = false;
        const { ctx, engine } = makeEngine({
            score: { ...silentScore(1), holds: [{ tick: 480, beats: 2 }] },
            onStatus: (status) => {
                if (interrupt && status === 'playing') {
                    engine.pause();
                }
            },
        });
        await engine.play();
        await advance(ctx, 1);
        engine.pause();
        const held = engine.getPosition();
        interrupt = true;

        await engine.play();

        expect(engine.getPosition().tick).toBe(480);
        expect(engine.getPosition().seconds).toBeCloseTo(held.seconds, 6);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('resumes at the paused spot when the pause followed a queued loop return', async () => {
        let interrupt = false;
        const { ctx, engine } = makeEngine({
            onStatus: (status) => {
                if (interrupt && status === 'playing') {
                    engine.pause();
                }
            },
        });
        engine.setLoop({ startTick: 0, endTick: 480 });
        await engine.play();
        await advance(ctx, 0.5);
        engine.pause();
        const paused = engine.getPositionTicks();
        expect(paused).toBeGreaterThan(360);
        ctx.currentTime += 1;
        interrupt = true;

        await engine.play();

        expect(engine.getPositionTicks()).toBeCloseTo(paused, 6);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('runs one scheduler when the listener pauses and plays again', async () => {
        let armed = true;
        let replay: Promise<void> | undefined;
        const { ctx, engine } = makeEngine({
            onStatus: (status) => {
                if (armed && status === 'playing') {
                    armed = false;
                    engine.pause();
                    replay = engine.play();
                }
            },
        });
        await engine.play();
        await replay;

        expect(engine.getStatus()).toBe('playing');
        expect(vi.getTimerCount()).toBe(1);
        expect(ctx.sources).toHaveLength(1);
        engine.destroy();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('seeks out of the count-in from the counting callback without doubling notes', async () => {
        const { ctx, engine } = makeEngine({
            onStatus: (status) => {
                if (status === 'counting') {
                    engine.seek(SELECTED_TICK);
                }
            },
        });
        await engine.play({ countIn: true });

        expect(engine.getStatus()).toBe('playing');
        expect(vi.getTimerCount()).toBe(1);
        expect(ctx.oscillators).toHaveLength(0);
        expect(ctx.sources).toHaveLength(2);
    });

    it.each(['pause', 'stop', 'destroy'] as const)('%s as the count-in hands over stays silent', async (action) => {
        const { ctx, engine } = makeEngine({
            onStatus: (status) => {
                if (status === 'playing') {
                    engine[action]();
                }
            },
        });
        await engine.play({ countIn: true });
        ctx.currentTime = 0.08 + 7 * 0.5;
        const sourcesBefore = ctx.sources.length;
        const clicksBefore = ctx.oscillators.length;
        await advance(ctx, 0.5);

        expect(engine.getStatus()).toBe(action === 'destroy' ? 'idle' : 'paused');
        expect(vi.getTimerCount()).toBe(0);
        expect(ctx.sources).toHaveLength(sourcesBefore);
        expect(ctx.oscillators).toHaveLength(clicksBefore);
    });

    it('does not load samples after the loading callback destroys the engine', async () => {
        const loadBuffers = vi.fn(async () => fakeBuffers());
        const { engine, statuses } = makeEngine({
            loadBuffers,
            onStatus: (status) => {
                if (status === 'loading') {
                    engine.destroy();
                }
            },
        });
        await engine.play();

        expect(statuses).toEqual(['loading', 'idle']);
        expect(loadBuffers).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('listener interruptions as the count-in hands over to short notes', () => {
    type Interruption = 'pause' | 'stop' | 'destroy';
    const STEP_S = 0.025;
    const STEPS_IN_400_MS = 16;
    const NOTE_LENGTH = 105;
    const noteTicks = Array.from({ length: 9 }, (_, i) => i * 120);

    const shortNotesScore = (num: number): typeof tinyScore => ({
        ...silentScore(3, num),
        notes: noteTicks.map((t) => ({ t, d: NOTE_LENGTH, p: 60, h: 0 })),
    });
    const beatTicks = (num: number) => Array.from({ length: 3 * num }, (_, i) => i * 480);

    const cases = [
        { meter: '3/4', num: 3, entryAt: 1.58 },
        { meter: '4/4', num: 4, entryAt: 2.08 },
    ].flatMap((meter) => [
        { ...meter, click: 'off' },
        { ...meter, click: 'on' },
    ]);

    const step = async (ctx: MockContext, steps: number) => {
        for (let i = 0; i < steps; i++) {
            await advance(ctx, STEP_S);
            expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
        }
    };

    const stepToEnd = (ctx: MockContext, num: number) => step(ctx, (3 * num * 0.5 + 0.2) / STEP_S);

    const expectStarts = (nodes: Array<{ startedAt: number | null }>, expected: number[]) => {
        const starts = nodes.map(({ startedAt }) => startedAt ?? NaN).sort((a, b) => a - b);
        expect(starts).toHaveLength(expected.length);
        for (const [i, time] of expected.entries()) {
            expect(starts[i]).toBeCloseTo(time, 6);
        }
    };

    const downbeats = (clicks: MockOscillator[]) => clicks.filter((osc) => osc.frequency.value === 1800);

    const interruptHandover = async (num: number, click: string, action: Interruption, loop?: LoopRegion) => {
        const handovers: Array<{ time: number; sources: number; clicks: number }> = [];
        const onPositionJump = vi.fn();
        const { ctx, engine, statuses } = makeEngine({
            score: shortNotesScore(num),
            onPositionJump,
            onStatus: (status) => {
                if (status === 'playing' && handovers.length === 0) {
                    onPositionJump.mockClear();
                    engine[action]();
                    handovers.push({
                        time: ctx.currentTime,
                        sources: ctx.sources.length,
                        clicks: ctx.oscillators.length,
                    });
                }
            },
        });
        engine.setMetronome(click === 'on');
        engine.setLoop(loop ?? null);
        await engine.play({ countIn: true });
        for (let i = 0; i < 200 && handovers.length === 0; i++) {
            await step(ctx, 1);
        }
        const [handover] = handovers;
        if (!handover) {
            throw new Error('the count-in never handed over to playing');
        }
        const expectSilentSince = () => {
            expect(vi.getTimerCount()).toBe(0);
            expect(ctx.sources).toHaveLength(handover.sources);
            expect(ctx.oscillators).toHaveLength(handover.clicks);
        };
        return { ctx, engine, statuses, handover, onPositionJump, expectSilentSince };
    };

    it.each(
        cases.flatMap((c) => [
            { ...c, action: 'pause', held: 'paused', tick: 0.02 / SPT_120 } as const,
            { ...c, action: 'stop', held: 'paused', tick: 0 } as const,
            { ...c, action: 'destroy', held: 'idle', tick: 0 } as const,
        ]),
    )(
        '$action in $meter with the click $click starts nothing more',
        async ({ num, click, entryAt, action, held, tick }) => {
            const { ctx, engine, statuses, handover, expectSilentSince } = await interruptHandover(num, click, action);
            expect(handover.time).toBeCloseTo(entryAt + 0.02, 6);

            for (const steps of [0, STEPS_IN_400_MS]) {
                await step(ctx, steps);
                expectSilentSince();
                expect(engine.getStatus()).toBe(held);
                expect(engine.getPositionTicks()).toBeCloseTo(tick, 6);
            }
            expect(statuses).toEqual(['loading', 'counting', 'playing', held]);

            const [sounding, queued] = ctx.sources;
            expectStarts(ctx.sources, [entryAt, entryAt + 0.125]);
            expect(sounding?.stoppedAt).toBeCloseTo(handover.time + 0.08, 6);
            expect(sounding?.output?.gain.targets.at(-1)).toEqual({ kind: 'target', target: 0, time: handover.time });
            expect(queued?.stoppedAt).toBe(handover.time);
            expect(queued?.output?.disconnected).toBe(true);
            for (const osc of ctx.oscillators) {
                expect(osc.stoppedAt).toBeLessThanOrEqual(handover.time);
            }
        },
    );

    it.each(
        cases.flatMap((c) => [
            { ...c, action: 'pause', tick: 0.02 / SPT_120, bars: 2 } as const,
            { ...c, action: 'stop', tick: 0, bars: 3 } as const,
        ]),
    )(
        'a later Play after $action in $meter with the click $click sounds everything once',
        async ({ num, click, action, tick, bars }) => {
            const { ctx, engine, handover } = await interruptHandover(num, click, action);
            await step(ctx, STEPS_IN_400_MS);
            const entryAt = ctx.currentTime + 0.08;

            await engine.play();
            expect(engine.getStatus()).toBe('playing');
            expect(vi.getTimerCount()).toBe(1);
            await stepToEnd(ctx, num);

            expect(engine.getStatus()).toBe('ended');
            expect(vi.getTimerCount()).toBe(0);
            const timeOf = (t: number) => entryAt + Math.max(0, t - tick) * SPT_120;
            expectStarts(ctx.sources.slice(handover.sources), noteTicks.map(timeOf));
            const clicks = ctx.oscillators.slice(handover.clicks);
            const beats = beatTicks(num).filter((t) => t >= tick);
            expectStarts(clicks, click === 'on' ? beats.map(timeOf) : []);
            expect(downbeats(clicks)).toHaveLength(click === 'on' ? bars : 0);
        },
    );

    it.each(cases)(
        'stop in a $meter loop with the click $click rewinds to the loop start in silence',
        async ({ num, click }) => {
            const loop = { startTick: 480, endTick: 1440 };
            const { ctx, engine, onPositionJump, expectSilentSince } = await interruptHandover(
                num,
                click,
                'stop',
                loop,
            );
            await step(ctx, STEPS_IN_400_MS);

            expectSilentSince();
            expect(engine.getStatus()).toBe('paused');
            expect(engine.getPositionTicks()).toBe(loop.startTick);
            expect(onPositionJump).toHaveBeenCalledTimes(1);
        },
    );

    it.each(cases)('destroy in $meter with the click $click ignores a later Play', async ({ num, click }) => {
        const { ctx, engine, expectSilentSince } = await interruptHandover(num, click, 'destroy');

        await engine.play();
        await engine.play({ countIn: true });
        await step(ctx, STEPS_IN_400_MS);

        expect(engine.getStatus()).toBe('idle');
        expectSilentSince();
    });

    it.each(
        cases.flatMap((c) => [
            { ...c, start: 'count-in', countIn: true },
            { ...c, start: 'direct', countIn: false },
        ]),
    )(
        'an uninterrupted $start start in $meter with the click $click sounds everything once',
        async ({ num, click, entryAt: countedEntryAt, countIn }) => {
            const { ctx, engine, statuses } = makeEngine({ score: shortNotesScore(num) });
            const entryAt = countIn ? countedEntryAt : 0.08;
            engine.setMetronome(click === 'on');
            await engine.play({ countIn });
            expect(vi.getTimerCount()).toBe(1);
            await step(ctx, Math.ceil(entryAt / STEP_S));
            expect(engine.getStatus()).toBe('playing');
            expect(vi.getTimerCount()).toBe(1);
            await stepToEnd(ctx, num);

            expect(statuses).toEqual(['loading', ...(countIn ? ['counting'] : []), 'playing', 'ended']);
            expect(vi.getTimerCount()).toBe(0);
            const timeOf = (t: number) => entryAt + t * SPT_120;
            expectStarts(ctx.sources, noteTicks.map(timeOf));
            const countInTimes = countIn ? Array.from({ length: num }, (_, i) => 0.08 + i * 0.5) : [];
            const beatTimes = click === 'on' ? beatTicks(num).map(timeOf) : [];
            expectStarts(ctx.oscillators, [...countInTimes, ...beatTimes]);
            expect(downbeats(ctx.oscillators)).toHaveLength((countIn ? 1 : 0) + (click === 'on' ? 3 : 0));
        },
    );
});

describe('control edits from the startup status callback', () => {
    const BPM = 88;
    const BEAT = 480;
    const START_S = 0.08;
    const SEEK_S = 0.05;

    const score: typeof tinyScore = {
        ...silentScore(2, 3),
        defaultBpm: BPM,
        notes: [
            { t: 0, d: 2 * BEAT, p: 60, h: 0 },
            { t: 0, d: BEAT / 2, p: 48, h: 1 },
            { t: BEAT, d: BEAT / 2, p: 64, h: 0 },
            { t: BEAT, d: BEAT / 2, p: 52, h: 1 },
        ],
    };
    const openingChord = ['RH 60', 'LH 48'];
    const nextChord = ['RH 64', 'LH 52'];
    const secondsFor = (ticks: number, bpm = BPM) => (ticks / BEAT) * (60 / bpm);

    type Edit = (engine: PlaybackEngine) => void;
    const turnClickOn: Edit = (engine) => engine.setMetronome(true);

    const setup = (on: PlaybackStatus, edit: Edit, custom = score) => {
        let armed = true;
        const made = makeEngine({
            score: custom,
            bpm: BPM,
            onStatus: (status) => {
                if (armed && status === on) {
                    armed = false;
                    edit(made.engine);
                }
            },
        });
        return made;
    };

    const connected = <T extends MockSource | MockOscillator>(nodes: T[], until = Infinity) =>
        nodes
            .filter((n) => n.output && !n.output.disconnected)
            .filter((n) => n.startedAt !== null && n.startedAt < Math.min(n.stoppedAt, until))
            .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

    const nameOf = (ctx: MockContext, { buffer, playbackRate, output }: MockSource) => {
        const { midi } = buffer as unknown as { midi: number };
        const hand = output?.output === ctx.gains[BUS_RH] ? 'RH' : 'LH';
        return `${hand} ${midi + Math.round(12 * Math.log2(playbackRate.value))}`;
    };
    const voices = (ctx: MockContext, until?: number) => connected(ctx.sources, until).map((s) => nameOf(ctx, s));
    const clicks = (ctx: MockContext, until?: number) =>
        connected(ctx.oscillators, until).map((o) => o.frequency.value);

    const advanceKeepingClicks = async (ctx: MockContext, seconds: number) => {
        for (let elapsed = 0; elapsed < seconds; elapsed += 0.025) {
            ctx.currentTime += 0.025;
            await vi.advanceTimersByTimeAsync(25);
        }
    };

    const expectTimes = (nodes: Array<{ startedAt: number | null }>, expected: number[]) => {
        expect(nodes).toHaveLength(expected.length);
        for (const [i, time] of expected.entries()) {
            expect(nodes[i]?.startedAt).toBeCloseTo(time, 6);
        }
    };

    const expectSilent = (ctx: MockContext) => {
        expect(connected(ctx.sources)).toHaveLength(0);
        expect(connected(ctx.oscillators)).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    };

    it('strikes each hand and the downbeat once when the callback turns the metronome on', async () => {
        const { ctx, engine } = setup('playing', turnClickOn);
        await engine.play();
        ctx.currentTime = START_S;

        expect(voices(ctx)).toEqual(openingChord);
        expect(clicks(ctx)).toEqual([1800]);
        expect(vi.getTimerCount()).toBe(1);

        await advanceKeepingClicks(ctx, secondsFor(BEAT) + 0.05);

        expect(voices(ctx)).toEqual([...openingChord, ...nextChord]);
        expect(clicks(ctx, ctx.currentTime)).toEqual([1800, 1300]);
        expectTimes(connected(ctx.sources).slice(2), Array(2).fill(START_S + secondsFor(BEAT)));
        expect(vi.getTimerCount()).toBe(1);

        engine.pause();
        expect(vi.getTimerCount()).toBe(0);
    });

    const starts = [
        { on: 'playing', entry: 0, countIn: [] },
        { on: 'playing', entry: BEAT, countIn: [] },
        { on: 'counting', entry: 0, countIn: [1800, 1300, 1300] },
        { on: 'counting', entry: BEAT, countIn: [1800, 1300, 1300, 1800] },
    ] as const;
    const edits: Array<{ name: string; edit: Edit; bpm?: number; seekTo?: number; loopStart?: number }> = [
        { name: 'no edit', edit: () => undefined },
        { name: 'metronome toggles', edit: (engine) => [false, true].forEach((on) => engine.setMetronome(on)) },
        { name: 'a faster tempo', edit: (engine) => engine.setBpm(110), bpm: 110 },
        { name: 'a loop from the start', edit: (engine) => engine.setLoop({ startTick: 0, endTick: 3 * BEAT }) },
        {
            name: 'a loop from beat two',
            edit: (engine) => engine.setLoop({ startTick: BEAT, endTick: 3 * BEAT }),
            loopStart: BEAT,
        },
        { name: 'a seek to beat two', edit: (engine) => engine.seek(BEAT), seekTo: BEAT },
        {
            name: 'a seek, tempo, loop and metronome together',
            edit: (engine) => {
                engine.seek(BEAT);
                engine.setBpm(110);
                engine.setLoop({ startTick: 0, endTick: 3 * BEAT });
                engine.setMetronome(false);
                engine.setMetronome(true);
            },
            bpm: 110,
            seekTo: BEAT,
        },
    ];

    it.each(starts.flatMap((start) => edits.map((edit) => ({ ...start, ...edit }))))(
        'sounds everything once after $name while $on from $entry',
        async ({ on, entry, countIn, edit, bpm = BPM, seekTo, loopStart = 0 }) => {
            const { ctx, engine } = setup(on, edit);
            engine.setMetronome(true);
            engine.seek(entry);
            await engine.play({ countIn: on === 'counting' });

            const from = seekTo ?? entry;
            const counted = seekTo === undefined ? countIn : [];
            const entryAt = seekTo === undefined ? START_S + secondsFor(counted.length * BEAT, bpm) : SEEK_S;
            const timeOf = (tick: number) => entryAt + secondsFor(Math.max(0, tick - from), bpm);
            await advanceKeepingClicks(ctx, timeOf(BEAT) + 0.05);

            const heard = score.notes.filter(({ t, d }) => t + d > from && t >= Math.min(from, loopStart));
            expect(voices(ctx, ctx.currentTime)).toEqual(heard.map(({ p, h }) => `${h === 0 ? 'RH' : 'LH'} ${p}`));
            expectTimes(
                connected(ctx.sources, ctx.currentTime),
                heard.map(({ t }) => timeOf(t)),
            );
            const beats = from === 0 ? [0, BEAT] : [BEAT];
            expect(clicks(ctx, ctx.currentTime)).toEqual([...counted, ...beats.map((t) => (t === 0 ? 1800 : 1300))]);
            expectTimes(connected(ctx.oscillators, ctx.currentTime), [
                ...counted.map((_, i) => START_S + secondsFor(i * BEAT, bpm)),
                ...beats.map(timeOf),
            ]);
            expect(vi.getTimerCount()).toBe(1);

            engine.pause();
            expect(vi.getTimerCount()).toBe(0);
        },
    );

    describe('counting in to an entry past the end of the loop', () => {
        const entry = 4 * BEAT;
        const loopTo =
            (endTick: number, startTick = 0): Edit =>
            (engine) =>
                engine.setLoop({ startTick, endTick });
        const faster: Edit = (engine) => engine.setBpm(120);
        const inOrder =
            (...steps: Edit[]): Edit =>
            (engine) =>
                steps.forEach((step) => step(engine));
        const opening = [1800, 1300, 1300, 1800, 1300];

        it.each([
            { name: 'tempo then loop', edit: inOrder(faster, loopTo(3 * BEAT)), bpm: 120 },
            { name: 'loop then tempo', edit: inOrder(loopTo(3 * BEAT), faster), bpm: 120 },
            { name: 'loop only', edit: loopTo(3 * BEAT) },
            { name: 'a loop ending earlier in the count-in', edit: loopTo(2 * BEAT) },
            { name: 'a loop ending at the entry', edit: loopTo(entry) },
            { name: 'a loop set before the entry was chosen', edit: () => undefined, before: loopTo(3 * BEAT) },
        ])('sounds each beat once with $name', async ({ edit, before, bpm = BPM }) => {
            const { ctx, engine } = setup('counting', edit);
            engine.setMetronome(true);
            before?.(engine);
            engine.seek(entry);
            await engine.play({ countIn: true });
            await advanceKeepingClicks(ctx, START_S + secondsFor(4 * BEAT, bpm) + 0.05);

            const beatAt = (beat: number) => START_S + secondsFor(beat * BEAT, bpm);
            expect(clicks(ctx, ctx.currentTime)).toEqual(opening);
            expectTimes(connected(ctx.oscillators, ctx.currentTime), [0, 1, 2, 3, 4].map(beatAt));
            expect(voices(ctx, ctx.currentTime)).toEqual([...openingChord, ...nextChord]);
            expectTimes(connected(ctx.sources, ctx.currentTime), [3, 3, 4, 4].map(beatAt));
        });

        it('counts a full bar with the metronome off before the loop sounds', async () => {
            const { ctx, engine } = setup('counting', loopTo(2 * BEAT));
            engine.seek(entry);
            await engine.play({ countIn: true });
            await advanceKeepingClicks(ctx, START_S + secondsFor(3 * BEAT) + 0.05);

            expect(clicks(ctx)).toEqual([1800, 1300, 1300]);
            expectTimes(connected(ctx.sources, ctx.currentTime), Array(2).fill(START_S + secondsFor(3 * BEAT)));
        });

        it('leads in to a loop that starts mid-bar', async () => {
            const { ctx, engine } = setup('counting', loopTo(3 * BEAT, BEAT));
            engine.setMetronome(true);
            engine.seek(entry);
            await engine.play({ countIn: true });
            await advanceKeepingClicks(ctx, START_S + secondsFor(4 * BEAT) + 0.05);

            expect(clicks(ctx, ctx.currentTime)).toEqual([1800, 1300, 1300, 1800, 1300]);
            expect(voices(ctx, ctx.currentTime)).toEqual(nextChord);
            expectTimes(connected(ctx.sources, ctx.currentTime), Array(2).fill(START_S + secondsFor(4 * BEAT)));
        });

        it('keeps the count-in to an entry just inside the loop', async () => {
            const { ctx, engine } = setup('counting', inOrder(faster, loopTo(5 * BEAT)));
            engine.setMetronome(true);
            engine.seek(entry);
            await engine.play({ countIn: true });
            const beatAt = (beat: number) => START_S + secondsFor(beat * BEAT, 120);
            await advanceKeepingClicks(ctx, beatAt(5) + 0.05);

            expect(clicks(ctx, ctx.currentTime)).toEqual([1800, 1300, 1300, 1800, 1300, 1800]);
            expectTimes(connected(ctx.oscillators, ctx.currentTime), [0, 1, 2, 3, 4, 5].map(beatAt));
            expectTimes(connected(ctx.sources, ctx.currentTime), Array(2).fill(beatAt(5)));
        });
    });

    it('keeps one attack each when a seek out of the count-in triggers another edit', async () => {
        const { ctx, engine } = makeEngine({
            score,
            bpm: BPM,
            onStatus: (status) => {
                if (status === 'counting') {
                    engine.seek(BEAT);
                } else if (status === 'playing') {
                    engine.setMetronome(true);
                }
            },
        });
        await engine.play({ countIn: true });

        expect(voices(ctx)).toEqual(['RH 60', ...nextChord]);
        expect(clicks(ctx)).toEqual([1300]);
        expect(vi.getTimerCount()).toBe(1);
    });

    it('applies mute and volume without adding voices', async () => {
        const { ctx, engine } = setup('playing', (e) => {
            e.setHandMuted(1, true);
            e.setHandVolume(0, 0.4);
            e.setMetronome(true);
        });
        await engine.play();

        expect(paramValueAt(ctx.gains[BUS_LH]!.gain, 0.5)).toBeCloseTo(0, 6);
        expect(paramValueAt(ctx.gains[BUS_RH]!.gain, 0.5)).toBeCloseTo(0.4, 6);
        expect(voices(ctx)).toEqual(openingChord);
        expect(clicks(ctx)).toEqual([1800]);
    });

    it('keeps simultaneous events that share a pitch', async () => {
        const unison = [0, 1].map((h) => ({ t: 0, d: BEAT, p: 60, h: h as 0 | 1 }));
        const { ctx, engine } = setup('playing', turnClickOn, { ...score, notes: unison });
        await engine.play();

        expect(voices(ctx)).toEqual(['RH 60', 'LH 60']);
        expect(clicks(ctx)).toEqual([1800]);
    });

    it('keeps the hold progress when the tempo changes on a resume inside a fermata', async () => {
        let edit = false;
        const { ctx, engine } = makeEngine({
            score: { ...silentScore(1), holds: [{ tick: BEAT, beats: 2 }] },
            onStatus: (status) => {
                if (edit && status === 'playing') {
                    engine.setBpm(60);
                }
            },
        });
        await engine.play();
        await advance(ctx, 1);
        engine.pause();
        const held = engine.getPosition();
        edit = true;

        await engine.play();

        expect(engine.getPosition().tick).toBe(BEAT);
        expect(engine.getPosition().seconds).toBeCloseTo(held.seconds * 2, 6);
    });

    it.each(
        (['playing', 'counting'] as const).flatMap((on) =>
            (['pause', 'stop', 'destroy'] as const).flatMap((action) =>
                edits.map(({ name, edit }) => ({ on, action, name, edit })),
            ),
        ),
    )('stays silent when $action follows $name while $on', async ({ on, action, edit }) => {
        const { ctx, engine } = setup(on, (e) => {
            edit(e);
            e[action]();
            edit(e);
        });
        await engine.play({ countIn: on === 'counting' });
        await advance(ctx, 0.5);

        expect(engine.getStatus()).toBe(action === 'destroy' ? 'idle' : 'paused');
        expectSilent(ctx);
    });
});

describe('tempo edit just after a metronome pulse', () => {
    const EDIT_AT = 0.585;
    const BEFORE: Click[] = [
        [0.08, true],
        [0.58, false],
    ];

    const start = async (score = silentScore(4), countIn = false) => {
        const made = makeEngine({ score });
        made.engine.setMetronome(true);
        await made.engine.play({ countIn });
        return made;
    };

    const clickAt = (ctx: MockContext, time: number): MockOscillator => {
        const found = ctx.oscillators.filter((osc) => Math.abs((osc.startedAt ?? 0) - time) < 0.001);
        expect(found).toHaveLength(1);
        return found[0]!;
    };

    const expectKept = (ctx: MockContext, time: number, edit: () => void) => {
        const click = clickAt(ctx, time);
        const envelope = [...(click.output?.gain.targets ?? [])];
        expect(envelope).toHaveLength(2);
        edit();
        expect(click.stopTimes).toEqual([expect.closeTo(time + 0.09, 6)]);
        expect(click.output?.gain.targets).toEqual(envelope);
        expect(click.output?.disconnected).toBe(false);
    };

    const expectCut = (click: MockOscillator, time: number) => {
        expect(click.stoppedAt).toBe(time);
        expect(click.output?.gain.targets.at(-1)).toEqual({ kind: 'set', target: 0, time });
        expect(click.output?.disconnected).toBe(true);
        expect(click.onended).toBeNull();
    };

    it.each<{ bpm: number; after: Click[] }>([
        {
            bpm: 60,
            after: [
                [1.575, false],
                [2.575, false],
            ],
        },
        {
            bpm: 240,
            after: [
                [0.8325, false],
                [1.0825, false],
                [1.3325, true],
            ],
        },
    ])('finishes the pulse and moves the next beats at $bpm BPM', async ({ bpm, after }) => {
        const { ctx, engine } = await start();
        await editBetweenTicks(ctx, EDIT_AT, () => expectKept(ctx, 0.58, () => engine.setBpm(bpm)));
        await advance(ctx, (after.at(-1)?.[0] ?? 0) + 0.005 - ctx.currentTime);
        expectHeard(ctx, [...BEFORE, ...after]);
    });

    it('finishes the pulse through a second edit during its decay', async () => {
        const { ctx, engine } = await start();
        await editBetweenTicks(ctx, EDIT_AT, () => expectKept(ctx, 0.58, () => engine.setBpm(60)));
        await editBetweenTicks(ctx, 0.63, () => expectKept(ctx, 0.58, () => engine.setBpm(180)));
        await advance(ctx, 1);
        expectHeard(ctx, [...BEFORE, ...grid(0.945, 1 / 3, 3).map(([time], i): Click => [time, i === 2])]);
    });

    it('moves a pulse that is still queued', async () => {
        const { ctx, engine } = await start();
        let queued: MockOscillator | undefined;
        await editBetweenTicks(ctx, 0.57, () => {
            queued = clickAt(ctx, 0.58);
            engine.setBpm(60);
            expectSilencedAt(queued, 0.57);
        });
        await advance(ctx, 1.1);
        expectHeard(ctx, [
            [0.08, true],
            [0.59, false],
            [1.59, false],
        ]);
    });

    it('finishes the entry pulse while the status still counts in', async () => {
        const { ctx, engine } = await start(silentScore(4, 3, 8), true);
        await editBetweenTicks(ctx, 0.835, () => {
            expect(engine.getStatus()).toBe('counting');
            expectKept(ctx, 0.83, () => engine.setBpm(80));
            expect(
                ctx.oscillators.map((osc) => [
                    osc.startedAt,
                    osc.stopTimes,
                    osc.frequency.value,
                    osc.output?.disconnected,
                ]),
            ).toEqual([
                [expect.closeTo(0.08, 6), [expect.closeTo(0.17, 6)], 1800, true],
                [expect.closeTo(0.33, 6), [expect.closeTo(0.42, 6)], 1300, true],
                [expect.closeTo(0.58, 6), [expect.closeTo(0.67, 6)], 1300, true],
                [expect.closeTo(0.83, 6), [expect.closeTo(0.92, 6)], 1800, false],
            ]);
        });
        await advance(ctx, 0.75);
        expectHeard(ctx, [...grid(0.08, 0.25, 3, 3), [0.83, true], [1.2025, false], [1.5775, false]]);
    });

    it('still cuts a count-in pulse', async () => {
        const { ctx, engine } = await start(silentScore(4, 3, 8), true);
        await editBetweenTicks(ctx, 0.335, () => {
            const counted = clickAt(ctx, 0.33);
            const queued = clickAt(ctx, 0.58);
            engine.setBpm(80);
            expectCut(counted, 0.335);
            expectSilencedAt(queued, 0.335);
        });
        await advance(ctx, 0.4);
        expectHeard(ctx, [
            [0.08, true],
            [0.33, false],
            [0.335, true],
            [0.71, false],
        ]);
    });

    it.each<[string, (engine: PlaybackEngine) => void, PlaybackStatus, Click[]]>([
        ['turning the metronome off', (engine) => engine.setMetronome(false), 'playing', []],
        ['pause', (engine) => engine.pause(), 'paused', []],
        ['stop', (engine) => engine.stop(), 'paused', []],
        [
            'seek',
            (engine) => engine.seek(960),
            'playing',
            [
                [0.66, false],
                [1.66, false],
            ],
        ],
        ['destroy', (engine) => engine.destroy(), 'idle', []],
    ])('%s silences the finishing pulse', async (_, act, status, after) => {
        const { ctx, engine } = await start();
        await editBetweenTicks(ctx, EDIT_AT, () => engine.setBpm(60));
        await editBetweenTicks(ctx, 0.61, () => {
            const click = clickAt(ctx, 0.58);
            expect(click.output?.disconnected).toBe(false);
            act(engine);
            expectCut(click, 0.61);
        });
        await advance(ctx, 1.1);
        expect(engine.getStatus()).toBe(status);
        expectHeard(ctx, [...BEFORE, ...after]);
    });

    it('leaves the piano, cursor, loop and status as they are without a click', async () => {
        const loop = { startTick: 0, endTick: 1920 };
        const notes = [0, 480, 960, 1440].map((t, i) => ({ t, d: 480, p: 60 + i, h: 0 as const }));
        const run = async (click: boolean) => {
            const { ctx, engine, statuses } = makeEngine({ score: { ...silentScore(4), notes } });
            engine.setLoop(loop);
            engine.setMetronome(click);
            await engine.play();
            const positions: number[] = [];
            await editBetweenTicks(ctx, EDIT_AT, () => {
                positions.push(engine.getPositionTicks());
                engine.setBpm(60);
                positions.push(engine.getPositionTicks());
            });
            for (let i = 0; i < 160; i++) {
                await advance(ctx, 0.025);
                positions.push(engine.getPositionTicks());
            }
            const piano = ctx.sources.map(({ buffer, startedAt, stopTimes, output }) => ({
                buffer,
                startedAt,
                stopTimes,
                envelope: output?.gain.events,
            }));
            return { piano, positions, statuses, loop: engine.getLoop() };
        };

        const clicked = await run(true);
        expect(clicked).toEqual(await run(false));
        expect(clicked.loop).toEqual(loop);
        expect(clicked.statuses.at(-1)).toBe('playing');
        expect(clicked.positions[1]).toBeCloseTo(clicked.positions[0] ?? NaN, 6);
        expect(clicked.piano.map((voice) => voice.startedAt)).toEqual(
            [0.08, 0.58, 1.575, 2.575, 3.575, 4.575].map((time) => expect.closeTo(time, 4)),
        );
    });
});

describe('tempo edit just before chord samples start', () => {
    const RISE: Record<number, number> = { 45: 0.025, 51: 0.006, 57: 0.018, 69: 0.004, 72: 0.008 };
    const LOW = { p: 45, t: 1920, d: 120, h: 1 as const };
    const HIGH = { p: 69, t: 1920, d: 120, h: 0 as const };
    const NEXT = { p: 51, t: 1932, d: 120, h: 1 as const };
    const LATER = { p: 72, t: 2400, d: 120, h: 0 as const };
    const WHOLE_SCORE = { startTick: 0, endTick: 7680 };

    const pitchOf = (source: MockSource) => (source.buffer as unknown as { midi: number }).midi;
    const startOf = (source: MockSource): [number, number] => [pitchOf(source), source.startedAt ?? NaN];
    const byTime = ([a, at]: [number, number], [b, bt]: [number, number]) =>
        Math.abs(at - bt) < 1e-6 ? a - b : at - bt;
    const sounded = <T extends MockSource | MockOscillator>(nodes: T[]) =>
        nodes.filter((node) => (node.startedAt ?? Infinity) < node.stoppedAt);
    const heardFrom = (ctx: MockContext, time: number) =>
        sounded(ctx.sources)
            .map(startOf)
            .map(([pitch, at]): [number, number] => [pitch, at + (RISE[pitch] ?? 0)])
            .filter(([, at]) => at >= time)
            .sort(byTime);
    const clicksFrom = (ctx: MockContext, time: number) =>
        sounded(ctx.oscillators)
            .filter((osc) => (osc.startedAt ?? 0) >= time)
            .map((osc) => [osc.startedAt, osc.frequency.value === 1800]);
    const near = <T>(...events: Array<[number, T]>) => events.map(([time, rest]) => [expect.closeTo(time, 5), rest]);
    const nearHeard = (...events: Array<[pitch: number, time: number]>) =>
        events.map(([pitch, time]) => [pitch, expect.closeTo(time, 5)]);

    const playTo = async (
        time: number,
        options: { bpm?: number; notes?: typeof tinyScore.notes; loop?: LoopRegion; click?: boolean } = {},
    ) => {
        const buffers = fakeBuffers();
        for (const [midi, rise] of Object.entries(RISE)) {
            buffers.get(Number(midi))!.attackLagSec = rise;
        }
        const score = { ...silentScore(4), notes: options.notes ?? [LOW, HIGH, NEXT, LATER] };
        const { ctx, engine } = makeEngine({ score, bpm: options.bpm ?? 120, buffers });
        engine.setMetronome(options.click ?? true);
        engine.setLoop(options.loop ?? null);
        await engine.play();
        await advance(ctx, time - 0.004);
        ctx.currentTime = time;
        return { ctx, engine };
    };

    it.each([
        { name: 'with the click on', click: true, loop: undefined },
        { name: 'with the click off', click: false, loop: undefined },
        { name: 'inside a longer loop', click: true, loop: WHOLE_SCORE },
    ])('keeps the chord at its reachable onset $name', async ({ click, loop }) => {
        const { ctx, engine } = await playTo(2.054, { click, loop });
        const queued = ctx.sources.filter((source) => source.stoppedAt > 2.054);
        expect(queued.map(startOf).sort(byTime)).toEqual(nearHeard([45, 2.055], [69, 2.076], [51, 2.0865]));
        const queuedClicks = ctx.oscillators.filter((osc) => (osc.startedAt ?? 0) > 2.054);
        expect(queuedClicks.map((osc) => osc.startedAt)).toEqual(click ? [expect.closeTo(2.08, 5)] : []);

        engine.setBpm(210);
        for (const node of [...queued, ...queuedClicks]) {
            expect(node.stoppedAt).toBe(2.054);
        }
        let previous = engine.getPositionTicks();
        for (const time of [2.06, 2.07, 2.079]) {
            ctx.currentTime = time;
            const tick = engine.getPositionTicks();
            expect(tick).toBeCloseTo(1920 - (2.08 - time) * 960, 5);
            expect(tick).toBeGreaterThan(previous);
            previous = tick;
        }
        ctx.currentTime = 2.08;
        expect(engine.getPositionTicks()).toBeCloseTo(1920, 5);
        ctx.currentTime = 2.09;
        expect(engine.getPositionTicks()).toBeCloseTo(1920 + 0.01 * 1680, 5);
        await advance(ctx, 0.3);

        expect(sounded(ctx.sources).map(startOf).sort(byTime)).toEqual(
            nearHeard([45, 2.055], [69, 2.076], [51, 2.081143], [72, 2.357714]),
        );
        expect(heardFrom(ctx, 2)).toEqual(nearHeard([45, 2.08], [69, 2.08], [51, 2.087143], [72, 2.365714]));
        expect(clicksFrom(ctx, 2).slice(0, 2)).toEqual(click ? near([2.08, true], [2.365714, false]) : []);
    });

    it.each([
        { name: 'after a loop has queued it', bpm: 40, chord: 6.08, ahead: 0.13, queued: 3 },
        { name: 'before a loop has queued it', bpm: 20, chord: 12.08, ahead: 0.25, queued: 0 },
    ])('keeps a chord together $name', async ({ bpm, chord, ahead, queued }) => {
        const { ctx, engine } = await playTo(chord - ahead, { bpm, loop: WHOLE_SCORE });
        expect(ctx.sources).toHaveLength(queued);
        engine.setBpm(240);
        await advance(ctx, 0.5);

        expect(heardFrom(ctx, 0)).toEqual(
            nearHeard([45, chord], [69, chord], [51, chord + 0.00625], [72, chord + 0.25]),
        );
        expect(clicksFrom(ctx, chord - ahead).slice(0, 2)).toEqual(near([chord, true], [chord + 0.25, false]));
    });

    it.each([
        { name: 'takes the new tempo right after the kept chord', first: LOW, chord: 2.08, slow: 2.087143 },
        { name: 'keeps its own onset when only it is out of reach', first: HIGH, chord: 2.08, slow: 2.0925 },
    ])('a slow note just after the downbeat $name', async ({ first, chord, slow }) => {
        const { ctx, engine } = await playTo(2.054, { notes: [first, { ...LOW, t: 1932 }, LATER] });
        engine.setBpm(210);
        await advance(ctx, 0.35);

        const later = slow + (2400 - 1932) / 1680;
        expect(heardFrom(ctx, 2)).toEqual(nearHeard([first.p, chord], [45, slow], [72, later]));
        expect(clicksFrom(ctx, 2).slice(0, 2)).toEqual(near([chord, true], [later, false]));
    });

    describe('from 40 BPM with the chord queued 140 ms ahead', () => {
        const HELD = { p: 57, t: 960, d: 1920, h: 1 as const };
        const SECOND_EDIT = 5.95;

        const speedUp = async (notes: typeof tinyScore.notes) => {
            const made = await playTo(5.94, { bpm: 40, notes });
            expect(made.ctx.sources.map(startOf).filter(([pitch]) => pitch !== HELD.p)).toEqual(
                nearHeard([45, 6.055], [69, 6.076]),
            );
            made.engine.setBpm(240);
            return made;
        };

        it.each([
            { name: 'one edit', second: undefined, chord: 6.08, final: 240 },
            { name: 'a second edit that still cannot reach it', second: 220, chord: 6.08, final: 220 },
            { name: 'a second edit that can reach it', second: 60, chord: SECOND_EDIT + 0.13 * (40 / 60), final: 60 },
        ])('strikes one chord and goes on at the final tempo after $name', async ({ second, chord, final }) => {
            const { ctx, engine } = await speedUp([HELD, LOW, HIGH, LATER]);
            if (second) {
                ctx.currentTime = SECOND_EDIT;
                engine.setBpm(second);
            }
            const held = ctx.sources.find((source) => pitchOf(source) === HELD.p);
            const ticksPerSec = final * 8;
            const next = chord + 480 / ticksPerSec;
            await advance(ctx, next + 0.01 - ctx.currentTime);

            expect(heardFrom(ctx, 5.94)).toEqual(nearHeard([45, chord], [69, chord], [72, next]));
            expect(clicksFrom(ctx, 5.94).slice(0, 2)).toEqual(near([chord, true], [next, false]));
            expect(engine.getPositionTicks()).toBeCloseTo(2400 + 0.01 * ticksPerSec, 5);
            const release = chord + 960 / ticksPerSec - 0.018;
            expect(held?.output?.gain.targets.at(-1)?.time).toBeCloseTo(release, 5);
            expect(held?.stoppedAt).toBeCloseTo(release + 0.35, 5);
        });

        it.each([
            { name: 'pausing', halt: (engine: PlaybackEngine) => engine.pause(), entry: 1894.4, delay: 0.08 },
            { name: 'seeking', halt: (engine: PlaybackEngine) => engine.seek(960), entry: 960, delay: 0.05 },
        ])('retires the kept chord on $name and strikes it once afterwards', async ({ halt, entry, delay }) => {
            const { ctx, engine } = await speedUp([LOW, HIGH]);
            ctx.currentTime = 6;
            const queued = [...ctx.sources, ...ctx.oscillators].filter(
                (node) => (node.startedAt ?? 0) > 6 && node.stoppedAt > 6,
            );
            halt(engine);
            expect(queued).toHaveLength(3);
            for (const node of queued) {
                expect(node.stoppedAt).toBe(6);
            }
            expect(engine.getPositionTicks()).toBeCloseTo(entry, 5);
            await engine.play();
            const chord = 6 + delay + (1920 - entry) / 1920;
            await advance(ctx, chord + 0.1 - 6);

            expect(engine.getPositionTicks()).toBeCloseTo(1920 + 0.1 * 1920, 5);
            expect(heardFrom(ctx, 0)).toEqual(nearHeard([45, chord], [69, chord]));
            expect(clicksFrom(ctx, chord - 0.001)[0]).toEqual([expect.closeTo(chord, 5), true]);
        });
    });

    it.each([
        {
            name: 'speeds up at once while the chord can still be reached',
            edit: 2.004,
            bpm: 210,
            heard: [2.047429, 2.047429, 2.054571, 2.333143],
        },
        { name: 'slows down at once', edit: 2.054, bpm: 60, heard: [2.106, 2.106, 2.131, 3.106] },
        {
            name: 'still waits for a chord that has started',
            edit: 2.056,
            bpm: 210,
            heard: [2.08, 2.08, 2.087143, 2.365714],
        },
    ])('$name', async ({ edit, bpm, heard }) => {
        const { ctx, engine } = await playTo(edit);
        engine.setBpm(bpm);
        const [low = NaN, high = NaN, next = NaN, later = NaN] = heard;
        await advance(ctx, later + 0.01 - edit);

        expect(heardFrom(ctx, 2)).toEqual(nearHeard([45, low], [69, high], [51, next], [72, later]));
        expect(clicksFrom(ctx, 2).slice(0, 2)).toEqual(near([low, true], [later, false]));
    });
});
