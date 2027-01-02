import { loadPianoBuffers, MAX_ATTACK_LAG_S, nearestAnchor, playbackRateFor } from '@/features/playback/pianoSampler';
import type { PianoBuffers } from '@/features/playback/pianoSampler';
import {
    beatsForMeasure,
    buildTempoMap,
    countInClicks,
    firstNoteIndexAtOrAfter,
    measureIndexAtTick,
    secondsAtTick,
    tickAtSeconds,
} from '@/features/playback/scoreTime';
import type { BeatTick, TempoMap } from '@/features/playback/scoreTime';
import { getSharedAudioContext } from '@/features/playback/sharedAudioContext';
import type { PlaybackStatus } from '@/state/store';
import { DEFAULT_VELOCITY, HAND_LH, HAND_RH } from '@/types/scoreData';
import type { ScoreData, ScoreNote } from '@/types/scoreData';

/**
 * Web Audio playback of a ScoreData: classic lookahead scheduler (25 ms tick,
 * 120 ms horizon, 240 ms for notes and metronome clicks within the current pass,
 * with notes capped 120 ms before a loop return) feeding sampled piano notes into
 * per-hand gain buses, plus a synthesized click bus for metronome and count-in,
 * and an anchor-swap mechanism that makes BPM changes, seeks, count-in, and
 * seamless A-B loop wraps all the same operation.
 * DOM/React-free; the caller owns AudioContext creation timing (iOS requires
 * it inside the user's tap).
 */

const SCHEDULER_INTERVAL_MS = 25;
const HORIZON_S = 0.12;
const CLICK_HORIZON_S = 0.24;
const LINEAR_NOTE_HORIZON_S = 0.24;
const START_DELAY_S = 0.08;
const CLICK_STOP_S = 0.09;
const MIN_NOTE_S = 0.05;
const END_ROUNDING_S = 1e-9;
const TICK_ROUNDING = 1e-7;
const RELEASE_TAU_S = 0.06;
const RELEASE_STOP_S = 0.35;
const FADE_STOP_S = 0.08;
const RENDER_BLOCK_FRAMES = 128;
const MAX_ACTIVE_SOURCES = 64;

/** Structural subset of AudioContext used by the engine — mockable in tests. */
export interface AudioContextLike {
    readonly currentTime: number;
    readonly sampleRate: number;
    readonly state: string;
    readonly destination: unknown;
    createGain(): GainNodeLike;
    createBufferSource(): AudioBufferSourceLike;
    createOscillator(): OscillatorLike;
    decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
    resume(): Promise<void>;
    close(): Promise<void>;
    onstatechange?: (() => void) | null;
}

export interface AudioParamLike {
    value: number;
    cancelScheduledValues?(cancelTime: number): unknown;
    setValueAtTime(value: number, time: number): unknown;
    setTargetAtTime(target: number, time: number, timeConstant: number): unknown;
}

export interface GainNodeLike {
    gain: AudioParamLike;
    connect(target: unknown): unknown;
    disconnect(): void;
}

export interface AudioBufferSourceLike {
    buffer: AudioBuffer | null;
    playbackRate: AudioParamLike;
    connect(target: unknown): unknown;
    start(when?: number, offset?: number): void;
    stop(when?: number): void;
    onended: (() => void) | null;
}

export interface OscillatorLike {
    frequency: AudioParamLike;
    connect(target: unknown): unknown;
    start(when?: number): void;
    stop(when?: number): void;
    onended: (() => void) | null;
}

export interface LoopRegion {
    startTick: number;
    endTick: number;
}

/** All three values describe the same instant. */
export interface PlaybackPosition {
    tick: number;
    /** Elapsed score time at the practice tempo. Keeps counting through a fermata, where `tick` stands still. */
    seconds: number;
    /** Practice BPM that `seconds` is measured at, not the local tempo at `tick`. */
    bpm: number;
}

export interface PlaybackEngineOptions {
    score: ScoreData;
    bpm: number;
    onStatus: (status: PlaybackStatus) => void;
    /** Fired after seeks/stops so the playhead can redraw while paused. */
    onPositionJump?: () => void;
    onWarning?: (code: string) => void;
    /** Test seams. */
    createContext?: () => AudioContextLike;
    loadBuffers?: (ctx: AudioContextLike) => Promise<PianoBuffers>;
}

interface Anchor {
    tick: number;
    ctxTime: number;
    /** Position on the score's own clock, so tempo changes stay continuous. */
    baseSeconds: number;
    map: TempoMap;
    bpm: number;
    /** A loop return counts as entered once promoted, even if `ctxTime` rounds just past the clock. */
    isReturn?: boolean;
    /** Timing in force until `ctxTime`, kept when a tempo change lands on attacks already under way. */
    bridge?: {
        from: Anchor;
        attacks: StartedAttack[];
        startedReturn?: Anchor;
    };
}

interface StartedAttack {
    tick: number;
    /** When its slowest voice is heard, which is after the beat if that voice started late. */
    at: number;
}

interface UnscheduledEntry {
    readonly startAt: number;
    startTick: number;
    countInTicks: number;
    holdFraction: number;
}

const entryOf = (anchor: Anchor): Anchor => (anchor.bridge ? entryOf(anchor.bridge.from) : anchor);

const earlyKey = (loopPass: number, noteIndex: number): string => `${loopPass}:${noteIndex}`;

const latestOf = (attacks: StartedAttack[]): number => Math.max(...attacks.map(({ at }) => at));

const earliestOf = (attacks: StartedAttack[]): number => Math.min(...attacks.map(({ at }) => at));

interface ActiveNote {
    source: AudioBufferSourceLike;
    gain: GainNodeLike;
    hand: 0 | 1;
    noteIndex: number;
    loopPass: number;
    soundAt: number;
    beatAt: number;
    heardAt: number;
    endTick: number;
    leadSec: number;
    gainValue: number;
    endAt: number;
    stopAt: number;
}

type ClickKind = 'metronome' | 'count-in';

interface ActiveClick {
    osc: OscillatorLike;
    gain: GainNodeLike;
    kind: ClickKind;
    at: number;
    endAt: number;
}

export class PlaybackEngine {
    private readonly score: ScoreData;
    private readonly onStatus: (status: PlaybackStatus) => void;
    private readonly onPositionJump: (() => void) | undefined;
    private readonly onWarning: ((code: string) => void) | undefined;
    private readonly createContext: () => AudioContextLike;
    private readonly loadBuffers: (ctx: AudioContextLike) => Promise<PianoBuffers>;

    private ctx: AudioContextLike | null = null;
    private buffers: PianoBuffers | null = null;
    private pendingPlay: { restore: PlaybackStatus } | null = null;
    private unscheduledEntry: UnscheduledEntry | null = null;
    private bufferLoad: Promise<PianoBuffers> | null = null;
    private master: GainNodeLike | null = null;
    private handBuses: [GainNodeLike, GainNodeLike] | null = null;
    private clickBus: GainNodeLike | null = null;
    private readonly handRamping: [boolean, boolean] = [false, false];
    private readonly handFadingUntil: [number, number] = [0, 0];

    private status: PlaybackStatus = 'idle';
    /** The score's tempo map, scaled to the practice tempo. */
    private map: TempoMap;
    private bpmValue: number;
    private anchor: Anchor;
    private pendingAnchor: Anchor | null = null;
    private loopPass = 0;
    private pausedTick = 0;
    private pausedHoldFraction = 0;
    private audibleFromTick = 0;
    private nextNoteIndex = 0;
    private nextBeat: BeatTick | null = null;
    private loop: LoopRegion | null = null;
    private muted: [boolean, boolean] = [false, false];
    private volumes: [number, number] = [1, 1];
    private metronome = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private readonly active = new Set<ActiveNote>();
    private readonly soundingEarly = new Map<string, ActiveNote>();
    private readonly activeClicks = new Set<ActiveClick>();
    private warnedSourceCap = false;
    private destroyed = false;

    constructor(options: PlaybackEngineOptions) {
        this.score = options.score;
        this.bpmValue = options.bpm;
        this.map = buildTempoMap(options.score, this.scaleFor(options.bpm), options.bpm);
        this.anchor = this.anchorAt(0, 0);
        this.onStatus = options.onStatus;
        this.onPositionJump = options.onPositionJump;
        this.onWarning = options.onWarning;
        this.createContext = options.createContext ?? (() => getSharedAudioContext() as unknown as AudioContextLike);
        this.loadBuffers = options.loadBuffers ?? ((ctx) => loadPianoBuffers(ctx));
    }

    getStatus(): PlaybackStatus {
        return this.status;
    }

    getBpm(): number {
        return this.bpmValue;
    }

    /** Current musical position in ticks (drives the playhead each frame). */
    getPositionTicks(): number {
        return this.getPosition().tick;
    }

    getPosition(): PlaybackPosition {
        if (
            !this.ctx ||
            this.status === 'idle' ||
            this.status === 'paused' ||
            this.status === 'ended' ||
            this.status === 'loading'
        ) {
            const { tick, baseSeconds } = this.anchorAt(this.pausedTick, 0, this.pausedHoldFraction);
            return { tick, seconds: baseSeconds, bpm: this.bpmValue };
        }
        const now = this.ctx.currentTime;
        this.advanceAnchor(now);
        const { tick, ctxTime, baseSeconds, map, bpm } = this.anchorInForce(now);
        const clock = baseSeconds + (now - ctxTime);
        // Never regress below the anchor (count-in and the 50 ms seek ramp sit
        // "before" it) and never overshoot the final barline or a late attack.
        return {
            tick: Math.max(tick, Math.min(this.tickLimit(now), tickAtSeconds(map, clock))),
            seconds: this.secondsAt(now),
            bpm,
        };
    }

    async play(options?: { countIn?: boolean }): Promise<void> {
        if (this.destroyed || this.pendingPlay || this.status === 'playing' || this.status === 'counting') {
            return;
        }
        const request = { restore: this.status };
        this.pendingPlay = request;
        if (!this.ctx) {
            let ctx: AudioContextLike;
            try {
                ctx = this.createContext();
            } catch {
                if (this.pendingPlay === request) {
                    this.pendingPlay = null;
                    this.onWarning?.('audio_context_unavailable');
                }
                return;
            }
            if (this.pendingPlay !== request) {
                return;
            }
            this.ctx = ctx;
            this.buildGraph(ctx);
            this.watchStateChanges(ctx);
        }
        const ctx = this.ctx;
        try {
            await ctx.resume();
        } catch {
            // ctx.state decides: a redundant resume can reject while the clock runs.
        }
        if (this.pendingPlay !== request) {
            return;
        }
        if (ctx.state !== 'running') {
            this.pendingPlay = null;
            this.onWarning?.('audio_context_unavailable');
            return;
        }
        if (!this.buffers) {
            this.setStatus('loading');
            if (this.pendingPlay !== request) {
                return;
            }
            try {
                this.bufferLoad ??= this.loadBuffers(ctx).then(
                    (buffers) => {
                        if (!this.destroyed) {
                            this.buffers = buffers;
                        }
                        this.bufferLoad = null;
                        return buffers;
                    },
                    (error: unknown) => {
                        this.bufferLoad = null;
                        throw error;
                    },
                );
                await this.bufferLoad;
            } catch {
                if (this.pendingPlay === request) {
                    this.pendingPlay = null;
                    this.setStatus('idle');
                    this.onWarning?.('samples_unavailable');
                }
                return;
            }
            if (this.pendingPlay !== request) {
                return;
            }
        }
        this.pendingPlay = null;

        const startTick = request.restore === 'ended' ? (this.loop ? this.loop.startTick : 0) : this.pausedTick;
        const held = request.restore === 'ended' ? 0 : this.pausedHoldFraction;
        this.pausedHoldFraction = 0;
        const now = ctx.currentTime;
        const startAt = now + START_DELAY_S;

        // One full bar plus the entry bar's lead-in beats, so pickups and
        // mid-bar entries land on the right count (see countInClicks).
        let clicks = options?.countIn ? countInClicks(this.score, startTick) : [];
        const entry: UnscheduledEntry = {
            startAt,
            startTick,
            countInTicks: clicks[0]?.offsetTicks ?? 0,
            holdFraction: held,
        };
        this.anchor = this.anchorAt(startTick, startAt + this.countInSeconds(entry), held);
        this.pendingAnchor = null;
        this.audibleFromTick = this.audibleFrom(startTick);
        this.unscheduledEntry = entry;
        try {
            this.setStatus(entry.countInTicks > 0 ? 'counting' : 'playing');
        } finally {
            this.unscheduledEntry = null;
        }
        if (!this.isRunning) {
            return;
        }
        if (entry.countInTicks > 0) {
            if (this.loop && entry.startTick >= this.loop.endTick) {
                // The loop would return during this count-in, so count in to its start instead.
                entry.startTick = this.loop.startTick;
                clicks = countInClicks(this.score, entry.startTick);
                entry.countInTicks = clicks[0]?.offsetTicks ?? 0;
                this.anchor = this.anchorAt(entry.startTick, startAt + this.countInSeconds(entry));
            }
            const leadStart = secondsAtTick(this.map, entry.startTick - entry.countInTicks);
            for (const click of clicks) {
                const before = secondsAtTick(this.map, entry.startTick - click.offsetTicks);
                this.scheduleClick(startAt + (before - leadStart), click.accent, 'count-in');
            }
        }
        this.resetCursors(this.anchor);
        this.scheduleSustainingNotesAt(this.anchor);
        this.startScheduler();
    }

    pause(): void {
        if (this.cancelPendingPlay()) {
            return;
        }
        if (!this.ctx || (this.status !== 'playing' && this.status !== 'counting')) {
            return;
        }
        const position = this.getPositionTicks();
        const wholeTick = Math.round(position);
        // Clock rounding can land a hair past a beat, and resuming there would drop its click.
        this.pausedTick = Math.abs(position - wholeTick) < TICK_ROUNDING ? wholeTick : position;
        this.pausedHoldFraction = this.holdFraction(this.pausedTick, this.ctx.currentTime);
        this.halt();
    }

    /** Stop = rewind to the start (of the loop when one is active) and hold. */
    stop(): void {
        if (this.pendingPlay) {
            this.cancelPendingPlay(this.pendingPlay.restore === 'idle' ? 'idle' : 'paused');
        }
        const target = this.loop ? this.loop.startTick : 0;
        if (this.isRunning) {
            this.pausedTick = target;
            this.pausedHoldFraction = 0;
            this.audibleFromTick = this.audibleFrom(target);
            this.halt();
        } else {
            this.seek(target);
            this.setStatus(this.status === 'idle' ? 'idle' : 'paused');
        }
        this.onPositionJump?.();
    }

    seek(tick: number): void {
        const clamped = Math.max(0, Math.min(this.score.totalTicks, Math.round(tick)));
        const live = Boolean(this.ctx && (this.status === 'playing' || this.status === 'counting'));
        if (live && this.ctx) {
            this.cancelActiveNotes();
            this.cancelClicks();
            this.anchor = this.anchorAt(clamped, this.ctx.currentTime + 0.05);
            this.pendingAnchor = null;
            if (this.unscheduledEntry) {
                this.unscheduledEntry.countInTicks = 0;
                this.unscheduledEntry.holdFraction = 0;
                this.audibleFromTick = this.audibleFrom(clamped);
            } else {
                this.resetCursors(this.anchor);
                this.scheduleSustainingNotesAt(this.anchor);
            }
            if (this.status === 'counting') {
                this.setStatus('playing');
            }
        } else {
            this.pausedTick = clamped;
            this.pausedHoldFraction = 0;
            this.audibleFromTick = this.audibleFrom(clamped);
            if (this.status === 'ended') {
                this.setStatus('paused');
            }
            if (this.pendingPlay?.restore === 'ended') {
                this.pendingPlay.restore = 'paused';
            }
        }
        this.onPositionJump?.();
        if (live && !this.unscheduledEntry) {
            this.schedulerTick(this.ctx?.currentTime);
        }
    }

    setBpm(bpm: number): void {
        this.bpmValue = bpm;
        if (this.unscheduledEntry) {
            const { startAt, countInTicks, holdFraction } = this.unscheduledEntry;
            this.map = buildTempoMap(this.score, this.scaleFor(bpm), bpm);
            const entryAt =
                countInTicks > 0 ? startAt + this.countInSeconds(this.unscheduledEntry) : this.anchor.ctxTime;
            this.anchor = this.anchorAt(this.anchor.tick, entryAt, holdFraction);
            return;
        }
        const wasPlaying = this.ctx && (this.status === 'playing' || this.status === 'counting');
        if (wasPlaying && this.ctx) {
            // Read the position on the OLD map before rebuilding, then re-anchor
            // on the new one, or the playhead jumps when the tempo changes.
            const now = this.ctx.currentTime;
            const positionNow = this.getPositionTicks();
            this.strikeOverdueNotes(now);
            this.cancelClicks('count-in');
            this.cancelClicks('metronome', now);
            const pending = this.pendingAnchor;
            this.pendingAnchor = null;
            // A fermata holds the playhead on a beat that already sounded on the old map.
            const beatFrom = this.timeOfTick(positionNow) < now ? Math.floor(positionNow) + 1 : positionNow;
            const beforeEntry = this.isBeforeEntry(now);
            this.withdrawUpcomingNotes(now, positionNow);
            const held = this.holdFraction(positionNow, now);
            const attacks = this.startedAttacks(this.loopPass, this.anchorInForce(now).tick);
            const last = attacks.at(-1);
            // The last tick is not always the last one heard: an earlier tick's voices may have started late.
            const heardBy = latestOf(attacks);
            this.map = buildTempoMap(this.score, this.scaleFor(bpm), bpm);
            const retimed = this.anchorAt(positionNow, now, held);
            // An attack already under way cannot move, so the new tempo waits for it to be heard.
            const entered =
                last && (beforeEntry || !this.standsAlone(last.tick, heardBy, retimed, now))
                    ? {
                          ...this.anchorAt(last.tick, heardBy, last.tick === positionNow ? held : 0),
                          bridge: { from: this.anchor, attacks },
                      }
                    : retimed;
            this.anchor =
                (pending && this.bridgeToReturn(pending, attacks)) ??
                (pending || beforeEntry ? entered : this.holdOnsetsTooSoonForSampleRise(entered, attacks, now));
            for (const entry of this.active) {
                if (entry.beatAt <= now) {
                    this.retimeRelease(entry, now);
                }
            }
            this.requeueUpcomingNotes(now, beforeEntry, this.metronome ? beatFrom : undefined);
        } else {
            this.map = buildTempoMap(this.score, this.scaleFor(bpm), bpm);
        }
    }

    /**
     * Quarter-BPM actually sounding at a tick. The transport field shows the
     * opening tempo; mid-score this can differ, and saying so is the honest
     * alternative to a number that quietly stops being true.
     */
    getBpmAt(tick: number): number {
        return Math.round(this.bpmValue * this.tempoRatioAt(tick));
    }

    private tempoRatioAt(tick: number): number {
        const nominal = this.score.tempos?.[0]?.bpm ?? this.score.defaultBpm ?? this.bpmValue;
        let bpm = nominal;
        for (const tempo of this.score.tempos ?? []) {
            if (tempo.tick > tick) {
                break;
            }
            bpm = tempo.bpm;
        }
        return nominal > 0 ? bpm / nominal : 1;
    }

    setHandMuted(hand: 0 | 1, muted: boolean): void {
        this.muted[hand] = muted;
        this.applyBusGain(hand);
    }

    setHandVolume(hand: 0 | 1, volume: number): void {
        this.volumes[hand] = Math.min(1, Math.max(0, volume));
        this.applyBusGain(hand);
    }

    setMetronome(on: boolean): void {
        if (this.metronome === on) {
            return;
        }
        this.metronome = on;
        if (!on) {
            this.cancelClicks('metronome');
            this.nextBeat = null;
        } else if (this.ctx && this.isRunning && !this.unscheduledEntry) {
            this.rescheduleBeats(this.ctx.currentTime);
        }
    }

    setLoop(loop: LoopRegion | null): void {
        const previous = this.loop;
        const next = loop && loop.endTick > loop.startTick ? loop : null;
        if (this.unscheduledEntry) {
            this.loop = next;
            this.audibleFromTick = this.audibleFrom(this.anchor.tick);
        } else if (this.ctx && (this.status === 'playing' || this.status === 'counting')) {
            const now = this.ctx.currentTime;
            const positionNow = this.getPositionTicks();
            // Overdue notes belong to the edited loop, so a removed bar stays silent.
            this.loop = next;
            if (next && next.endTick <= positionNow && this.anchor.bridge) {
                // The attack being waited for is outside the new loop.
                const entersAt = Math.max(now, this.anchorInForce(now).ctxTime);
                this.anchor = this.anchorAt(positionNow, entersAt, this.holdFraction(positionNow, now));
            }
            this.strikeOverdueNotes(now);
            const wrapInHorizon =
                this.pendingAnchor || (this.loop && this.timeOfTick(this.loop.endTick) < now + HORIZON_S);
            this.pendingAnchor = null;
            const replaceBeats = this.metronome && (wrapInHorizon || this.hasMetronomeClickFrom(now + HORIZON_S));
            if (replaceBeats) {
                this.cancelClicks('metronome', now);
            }
            this.withdrawUpcomingNotes(now, positionNow);
            if (previous && previous.endTick !== next?.endTick) {
                this.bridgePastReturn(previous.endTick, now);
            }
            if (previous && this.loop && this.loop.endTick > positionNow) {
                this.releaseAtEarlierReturn(previous.endTick, this.loop.endTick, now);
            }
            this.requeueUpcomingNotes(now, this.isBeforeEntry(now), replaceBeats ? positionNow : undefined);
        } else {
            this.loop = next;
            // Snap a paused transport into the loop so Play starts inside it.
            if (this.loop && (this.pausedTick < this.loop.startTick || this.pausedTick >= this.loop.endTick)) {
                this.seek(this.loop.startTick);
            }
            this.audibleFromTick = this.audibleFrom(this.pausedTick);
        }
    }

    getLoop(): LoopRegion | null {
        return this.loop;
    }

    /** Notes that began before this tick are silent, even while still held. */
    getAudibleFromTick(): number {
        return this.audibleFromTick;
    }

    destroy(): void {
        this.destroyed = true;
        this.pendingPlay = null;
        this.unscheduledEntry = null;
        this.stopScheduler();
        this.cancelActiveNotes();
        this.cancelClicks();
        this.teardownGraph();
        // Do not close the shared AudioContext — Hear / next PlaybackEngine reuse it.
        this.ctx = null;
        this.setStatus('idle');
    }

    // ----- internals -------------------------------------------------------

    private get isRunning(): boolean {
        return this.status === 'playing' || this.status === 'counting';
    }

    private countInSeconds({ startTick, countInTicks }: UnscheduledEntry): number {
        // Count-in ticks run BEFORE the entry point, so the map extrapolates
        // back past zero; counting into a slow coda then counts slowly.
        return secondsAtTick(this.map, startTick) - secondsAtTick(this.map, startTick - countInTicks);
    }

    private halt(): void {
        this.unscheduledEntry = null;
        this.stopScheduler();
        this.cancelActiveNotes();
        this.cancelClicks();
        this.setStatus('paused');
    }

    private cancelPendingPlay(status?: PlaybackStatus): boolean {
        const pending = this.pendingPlay;
        if (!pending) {
            return false;
        }
        this.pendingPlay = null;
        this.setStatus(status ?? pending.restore);
        return true;
    }

    private setStatus(status: PlaybackStatus): void {
        if (this.status !== status) {
            this.status = status;
            this.onStatus(status);
        }
    }

    private teardownGraph(): void {
        for (const bus of this.handBuses ?? []) {
            try {
                bus.disconnect();
            } catch {
                // already disconnected
            }
        }
        try {
            this.clickBus?.disconnect();
        } catch {
            // already disconnected
        }
        try {
            this.master?.disconnect();
        } catch {
            // already disconnected
        }
        this.handBuses = null;
        this.clickBus = null;
        this.master = null;
    }

    private buildGraph(ctx: AudioContextLike): void {
        this.master = ctx.createGain();
        this.master.gain.value = 0.9;
        this.master.connect(ctx.destination);
        const rh = ctx.createGain();
        const lh = ctx.createGain();
        rh.gain.value = this.busLevel(HAND_RH);
        lh.gain.value = this.busLevel(HAND_LH);
        rh.connect(this.master);
        lh.connect(this.master);
        this.handBuses = [rh, lh];
        this.clickBus = ctx.createGain();
        this.clickBus.gain.value = 0.5;
        this.clickBus.connect(this.master);
    }

    private watchStateChanges(ctx: AudioContextLike): void {
        if ('onstatechange' in ctx) {
            ctx.onstatechange = () => {
                // iOS suspends the context on interruptions (calls, Siri,
                // backgrounding) — degrade to a clean pause, never a hang.
                if (ctx.state !== 'running' && (this.status === 'playing' || this.status === 'counting')) {
                    this.pause();
                }
            };
        }
    }

    private busLevel(hand: 0 | 1): number {
        return this.muted[hand] ? 0 : this.volumes[hand];
    }

    private applyBusGain(hand: 0 | 1): void {
        const bus = this.handBuses?.[hand];
        if (!bus || !this.ctx) {
            return;
        }
        const now = this.ctx.currentTime;
        const sounding = this.isHandSounding(hand, now);
        this.handRamping[hand] = sounding;
        if (sounding) {
            bus.gain.setTargetAtTime(this.busLevel(hand), now, 0.02);
        } else {
            // Chromium suspends a ramp while no source feeds the bus, then resumes it under the next attack.
            bus.gain.cancelScheduledValues?.(now);
            bus.gain.setValueAtTime(this.busLevel(hand), now);
        }
    }

    private settleIdleRamp(hand: 0 | 1, now: number): void {
        if (this.handRamping[hand] && !this.isHandSounding(hand, now)) {
            this.applyBusGain(hand);
        }
    }

    private isHandSounding(hand: 0 | 1, now: number): boolean {
        return (
            now < this.handFadingUntil[hand] ||
            [...this.active].some((entry) => entry.hand === hand && entry.soundAt <= now && now < entry.stopAt)
        );
    }

    private startScheduler(): void {
        this.stopScheduler();
        if (!this.isRunning) {
            return;
        }
        this.timer = setInterval(() => this.schedulerTick(), SCHEDULER_INTERVAL_MS);
        this.schedulerTick();
    }

    private stopScheduler(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private advanceAnchor(now: number): void {
        const reached = now + END_ROUNDING_S;
        if (this.pendingAnchor) {
            const { tick } = entryOf(this.pendingAnchor);
            if (reached >= this.timeOfTick(tick, this.pendingAnchor)) {
                this.anchor = this.pendingAnchor;
                this.pendingAnchor = null;
                this.audibleFromTick = tick;
                this.loopPass += 1;
            }
        }
        if (this.anchor.bridge && now >= this.anchor.ctxTime) {
            this.anchor = { ...this.anchor, bridge: undefined };
        }
        if (!this.loop || this.pendingAnchor) {
            return;
        }
        const { startTick, endTick } = this.loop;
        const nextReturn = this.timeOfTick(endTick);
        if (reached < nextReturn) {
            return;
        }
        const passSeconds = secondsAtTick(this.map, endTick) - secondsAtTick(this.map, startTick);
        const missedPasses = Math.floor((reached - nextReturn) / passSeconds);
        this.anchor = this.returnAnchorAt(startTick, nextReturn + missedPasses * passSeconds);
        this.audibleFromTick = startTick;
        this.loopPass += missedPasses + 1;
        this.resetCursors(this.anchor);
    }

    private strikeOverdueNotes(now: number): void {
        this.scheduleNotesUpTo(this.loop?.endTick ?? this.score.totalTicks, now + END_ROUNDING_S, now);
    }

    private get schedulingPass(): number {
        return this.pendingAnchor ? this.loopPass + 1 : this.loopPass;
    }

    private timeOfTick(tick: number, anchor = this.pendingAnchor ?? this.anchor): number {
        if (anchor.bridge && tick <= anchor.tick) {
            const { from, attacks } = anchor.bridge;
            const reached = attacks.filter((attack) => attack.tick <= tick);
            const own = reached.at(-1);
            // A started tick keeps its own time, so its other voices and click join what is already sounding.
            if (own?.tick === tick) {
                return own.at;
            }
            const later = attacks.filter((attack) => attack.tick > tick);
            return Math.max(Math.min(this.timeOfTick(tick, from), earliestOf(later)), latestOf(reached));
        }
        return anchor.ctxTime + (secondsAtTick(anchor.map, tick) - anchor.baseSeconds);
    }

    private anchorInForce(now: number): Anchor {
        let anchor = this.anchor;
        while (anchor.bridge && now < anchor.ctxTime) {
            anchor = anchor.bridge.from;
        }
        return anchor;
    }

    /** The cursor waits at an attack that is under way but not heard yet. */
    private tickLimit(now: number): number {
        let limit = this.score.totalTicks;
        let anchor = this.anchor;
        while (anchor.bridge && now < anchor.ctxTime) {
            const waiting = anchor.bridge.attacks.find(({ at }) => now < at);
            limit = Math.min(limit, waiting?.tick ?? limit);
            anchor = anchor.bridge.from;
        }
        return limit;
    }

    private secondsAt(now: number): number {
        const { baseSeconds, ctxTime, map } = this.anchorInForce(now);
        return Math.max(baseSeconds, Math.min(secondsAtTick(map, this.tickLimit(now)), baseSeconds + (now - ctxTime)));
    }

    private startedAttacks(pass: number, entryTick: number): StartedAttack[] {
        // A note held into a seek or resume strikes at the entry, not at its own tick.
        const heard = new Map<number, number>();
        for (const { noteIndex, loopPass, beatAt, heardAt } of this.soundingEarly.values()) {
            if (loopPass === pass) {
                const tick = Math.max(this.score.notes[noteIndex]?.t ?? 0, entryTick);
                heard.set(tick, Math.max(heard.get(tick) ?? 0, beatAt, heardAt));
            }
        }
        return [...heard].map(([tick, at]) => ({ tick, at })).sort((a, b) => a.tick - b.tick);
    }

    /** Whether a started attack can take the new tempo at once, with nothing splitting from it, passing it or striking it again. */
    private standsAlone(tick: number, at: number, retimed: Anchor, now: number): boolean {
        const heardTick = Math.max(tick, tickAtSeconds(retimed.map, retimed.baseSeconds + (at - now)));
        const neighbour = this.score.notes[this.nextNoteIndex + 1];
        return (
            !this.metronome &&
            !(neighbour && neighbour.t <= heardTick) &&
            !(this.loop && this.loop.endTick <= heardTick) &&
            this.timeOfTick(tick, retimed) < now + this.noteLookahead
        );
    }

    private holdOnsetsTooSoonForSampleRise(retimed: Anchor, started: StartedAttack[], now: number): Anchor {
        const { notes, totalTicks } = this.score;
        const regionEnd = this.loop?.endTick ?? totalTicks;
        let anchor = retimed;
        let attacks = started;
        for (let i = this.nextNoteIndex; i < notes.length; i++) {
            const note = notes[i];
            if (!note || note.t >= regionEnd || this.timeOfTick(note.t, anchor) >= now + MAX_ATTACK_LAG_S) {
                break;
            }
            const last = attacks.at(-1);
            if (last && note.t <= last.tick) {
                continue;
            }
            const startBy = now + (this.buffers?.get(nearestAnchor(note.p))?.attackLagSec ?? 0);
            const at = this.timeOfTick(note.t, this.anchor);
            if (this.timeOfTick(note.t, anchor) < startBy && at >= startBy) {
                attacks = [...attacks, { tick: note.t, at }];
                anchor = { ...this.anchorAt(note.t, at), bridge: { from: this.anchor, attacks } };
            }
        }
        return anchor;
    }

    private get noteLookahead(): number {
        return this.loop ? HORIZON_S : LINEAR_NOTE_HORIZON_S;
    }

    /** Notes queued right up to a return could still sound after a tempo edit and then a loop cut. */
    private earlyNoteHorizon(now: number): number {
        const inPass = now + LINEAR_NOTE_HORIZON_S;
        if (!this.loop) {
            return inPass;
        }
        const required = now + HORIZON_S;
        if (this.pendingAnchor) {
            return required;
        }
        return Math.max(required, Math.min(inPass, this.timeOfTick(this.loop.endTick) - HORIZON_S));
    }

    private holdFraction(tick: number, now: number): number {
        // Playback ends on reaching the final barline, so a hold there never starts.
        if (tick >= this.score.totalTicks) {
            return 0;
        }
        const { map } = this.anchorInForce(now);
        const i = map.ticks.indexOf(tick);
        const duration = map.hold[i] ?? 0;
        if (!duration) {
            return 0;
        }
        return Math.min(1, Math.max(0, (this.secondsAt(now) - (map.at[i] ?? 0)) / duration));
    }

    private anchorAt(tick: number, ctxTime: number, held = 0): Anchor {
        const duration = held ? (this.map.hold[this.map.ticks.indexOf(tick)] ?? 0) : 0;
        const baseSeconds = secondsAtTick(this.map, tick) + held * duration;
        return { tick, ctxTime, baseSeconds, map: this.map, bpm: this.bpmValue };
    }

    private returnAnchorAt(tick: number, ctxTime: number): Anchor {
        return { ...this.anchorAt(tick, ctxTime), isReturn: true };
    }

    private isBeforeEntry(now: number): boolean {
        const { isReturn, ctxTime } = this.anchorInForce(now);
        return !isReturn && now < ctxTime;
    }

    private firstUnplayedTick(anchor: Anchor): number {
        return anchor.baseSeconds > secondsAtTick(anchor.map, anchor.tick) ? anchor.tick + 1 : anchor.tick;
    }

    /**
     * The transport shows an absolute BPM, but with a tempo map it means "the
     * printed opening tempo, rescaled" — the whole map moves by one factor.
     */
    private scaleFor(bpm: number): number {
        const nominal = this.score.tempos?.[0]?.bpm ?? this.score.defaultBpm ?? bpm;
        return nominal > 0 ? bpm / nominal : 1;
    }

    /** Entering at a tick revives held notes, except those from before the loop. */
    private audibleFrom(tick: number): number {
        return Math.min(tick, this.loop?.startTick ?? 0);
    }

    private bridgeToReturn(pending: Anchor, attacks: StartedAttack[]): Anchor | null {
        const startTick = entryOf(pending).tick;
        const returning = this.startedAttacks(this.loopPass + 1, startTick);
        const last = returning.at(-1);
        if (!this.loop || !last) {
            return null;
        }
        const { endTick } = this.loop;
        const returnAt = returning.find(({ tick }) => tick === startTick)?.at ?? this.timeOfTick(startTick, pending);
        // The return separates the passes: nothing still waiting on either side may cross it.
        const closing = attacks.map(({ tick, at }) => ({ tick, at: Math.min(at, returnAt) }));
        const entry = pending.bridge ? pending : { ...pending, ctxTime: returnAt };
        const opening = returning.reduceRight<StartedAttack[]>((later, { tick, at }) => {
            const due = Math.min(this.timeOfTick(tick, entry), earliestOf(later));
            return [{ tick, at: at > returnAt ? at : due }, ...later];
        }, []);
        const startedReturn =
            last.tick > startTick
                ? {
                      ...this.returnAnchorAt(last.tick, latestOf(opening)),
                      bridge: { from: entry, attacks: opening },
                  }
                : undefined;
        return {
            ...this.anchorAt(endTick, returnAt),
            bridge: { from: this.anchor, attacks: [...closing, { tick: endTick, at: returnAt }], startedReturn },
        };
    }

    /** Without a return at `endTick`, the music there follows the attacks still to be heard before it. */
    private bridgePastReturn(endTick: number, now: number): void {
        const { bridge, tick, ctxTime } = this.anchor;
        if (!bridge || tick !== endTick) {
            return;
        }
        const attacks = this.startedAttacks(this.loopPass, this.anchorInForce(now).tick);
        const at = Math.max(ctxTime, latestOf(attacks));
        this.anchor = {
            ...this.anchor,
            ctxTime: at,
            bridge: { from: bridge.from, attacks: [...attacks, { tick, at }] },
        };
    }

    private nextReturn({ startTick, endTick }: LoopRegion): Anchor {
        const started = this.anchor.bridge?.startedReturn;
        const isSameLoop = started && this.anchor.tick === endTick && entryOf(started).tick === startTick;
        return isSameLoop ? started : this.returnAnchorAt(startTick, this.timeOfTick(endTick));
    }

    private resetCursors(anchor: Anchor): void {
        const tick = this.firstUnplayedTick(anchor);
        this.nextNoteIndex = firstNoteIndexAtOrAfter(this.score.notes, tick);
        this.nextBeat = this.metronome ? this.firstBeatAtOrAfter(tick) : null;
    }

    private rescheduleBeats(now: number, position = this.getPositionTicks()): void {
        this.nextBeat = this.firstBeatAtOrAfter(
            Math.max(this.firstUnplayedTick(this.anchorInForce(now)), Math.floor(position)),
        );
        if (this.pendingAnchor && this.loop) {
            this.scheduleBeatsUpTo(this.loop.endTick, this.pendingAnchor.ctxTime, now, this.anchor);
            this.nextBeat = this.firstBeatAtOrAfter(this.loop.startTick);
        }
        // A beat due before the next timer tick would be skipped as past.
        this.schedulerTick(now);
    }

    private schedulerTick(now = this.ctx?.currentTime): void {
        if (now === undefined || (this.status !== 'playing' && this.status !== 'counting')) {
            return;
        }
        this.advanceAnchor(now);
        if (this.status === 'counting' && !this.isBeforeEntry(now)) {
            this.setStatus('playing');
            if (!this.isRunning) {
                return;
            }
        }
        const horizon = now + HORIZON_S;

        for (let wraps = 0; wraps < 4; wraps++) {
            const regionEnd = this.loop ? this.loop.endTick : this.score.totalTicks;

            this.scheduleNotesUpTo(regionEnd, horizon, now, this.earlyNoteHorizon(now));
            if (this.metronome) {
                this.scheduleBeatsUpTo(regionEnd, this.pendingAnchor ? horizon : now + CLICK_HORIZON_S, now);
            }

            if (this.loop && this.timeOfTick(this.loop.endTick) < horizon && !this.pendingAnchor) {
                // Seamless wrap: future content re-anchors at the loop start.
                this.pendingAnchor = this.nextReturn(this.loop);
                this.resetCursors(entryOf(this.pendingAnchor));
                // Do not scheduleSustainingNotesAt here — notes that began before the
                // loop start would ghost-retrigger on every wrap.
                continue;
            }
            break;
        }

        // The final barline is the end — the last notes' release tails keep
        // ringing on their own after the scheduler stops.
        if (!this.loop && this.getPositionTicks() >= this.score.totalTicks) {
            this.stopScheduler();
            this.pausedTick = this.score.totalTicks;
            this.setStatus('ended');
        }
    }

    private withdrawUpcomingNotes(now: number, position: number): void {
        const notes = this.score.notes;
        let next = firstNoteIndexAtOrAfter(
            notes,
            Math.max(this.firstUnplayedTick(this.anchorInForce(now)), Math.floor(position)),
        );
        for (let note = notes[next]; note && this.timeOfTick(note.t) <= now; note = notes[next]) {
            next += 1;
        }
        this.nextNoteIndex = next;

        for (const entry of this.active) {
            // While the cursor waits for a late attack, a later tick may already have been heard.
            const queuedAgain = entry.loopPass === this.loopPass && entry.noteIndex >= next;
            const passEnded = entry.loopPass < this.loopPass;
            if (passEnded || (entry.beatAt <= now && !queuedAgain)) {
                continue;
            }
            if (entry.soundAt <= now) {
                this.soundingEarly.set(earlyKey(entry.loopPass, entry.noteIndex), entry);
            } else {
                this.releaseNote(entry);
                entry.source.stop(now);
            }
        }
    }

    private requeueUpcomingNotes(now: number, beforeEntry: boolean, beatFrom?: number): void {
        if (beforeEntry) {
            this.scheduleSustainingNotesAt(this.anchorInForce(now));
        }
        if (beatFrom === undefined) {
            this.schedulerTick(now);
        } else {
            this.rescheduleBeats(now, beatFrom);
        }
        for (const entry of this.soundingEarly.values()) {
            this.fadeNote(entry, now);
        }
        this.soundingEarly.clear();
    }

    private scheduleNotesUpTo(regionEnd: number, horizon: number, now: number, earlyHorizon = horizon): void {
        const notes = this.score.notes;
        while (this.nextNoteIndex < notes.length) {
            const note = notes[this.nextNoteIndex];
            if (!note || note.t >= regionEnd) {
                break;
            }
            const startAt = this.timeOfTick(note.t);
            if (startAt >= earlyHorizon) {
                break;
            }
            const isOptionalPrefetch = startAt >= horizon;
            const alreadySounding = this.soundingEarly.has(earlyKey(this.schedulingPass, this.nextNoteIndex));
            if (isOptionalPrefetch && !alreadySounding && this.isVoicePoolFull(now)) {
                break;
            }
            const noteIndex = this.nextNoteIndex;
            this.nextNoteIndex += 1;
            // Durations convert through the map, so a note sounding across a
            // fermata rings through the hold instead of being cut at it.
            const endTick = Math.min(note.t + note.d, regionEnd);
            this.scheduleNote(noteIndex, note, startAt, endTick);
        }
    }

    /**
     * After seek/play into the middle of a sustained note, schedule the
     * remaining ring so chords don't go silent until the next attack.
     * When a loop is active, ignore notes that began before the loop start
     * so play/seek at A does not revive pre-loop tails.
     */
    private scheduleSustainingNotesAt(anchor: Anchor): void {
        this.audibleFromTick = this.audibleFrom(anchor.tick);
        const regionEnd = this.loop ? this.loop.endTick : this.score.totalTicks;
        const firstUnplayed = this.firstUnplayedTick(anchor);
        for (const [noteIndex, note] of this.score.notes.entries()) {
            if (note.t >= firstUnplayed) {
                break;
            }
            if (note.t < this.audibleFromTick) {
                continue;
            }
            const noteEnd = Math.min(note.t + note.d, regionEnd);
            if (noteEnd <= anchor.tick) {
                continue;
            }
            this.scheduleNote(noteIndex, note, anchor.ctxTime, noteEnd);
        }
    }

    private scheduleBeatsUpTo(regionEnd: number, horizon: number, now: number, anchor?: Anchor): void {
        while (this.nextBeat && this.nextBeat.tick < regionEnd) {
            const at = this.timeOfTick(this.nextBeat.tick, anchor);
            if (at >= horizon) {
                return;
            }
            if (at >= now) {
                this.scheduleClick(at, this.nextBeat.accent, 'metronome');
            }
            this.nextBeat = this.firstBeatAtOrAfter(this.nextBeat.tick + 1);
        }
    }

    private firstBeatAtOrAfter(tick: number): BeatTick | null {
        const index = measureIndexAtTick(this.score.measures, tick);
        if (index < 0) {
            return null;
        }
        for (let i = index; i < this.score.measures.length; i++) {
            const measure = this.score.measures[i];
            if (!measure) {
                return null;
            }
            for (const beat of beatsForMeasure(measure, this.score.timeSignatures)) {
                if (beat.tick >= tick) {
                    return beat;
                }
            }
        }
        return null;
    }

    private scheduleNote(noteIndex: number, note: ScoreNote, beatAt: number, endTick: number): void {
        const ctx = this.ctx;
        const buffers = this.buffers;
        const bus = this.handBuses?.[note.h];
        if (!ctx || !buffers || !bus) {
            return;
        }
        const key = earlyKey(this.schedulingPass, noteIndex);
        const early = this.soundingEarly.get(key);
        if (early) {
            early.beatAt = beatAt;
            if (early.endTick === endTick) {
                this.retimeRelease(early, ctx.currentTime);
            }
            this.soundingEarly.delete(key);
            return;
        }
        const noteEnd = this.timeOfTick(endTick);
        if (noteEnd <= ctx.currentTime + END_ROUNDING_S) {
            return;
        }
        if (this.isVoicePoolFull(ctx.currentTime)) {
            if (!this.warnedSourceCap) {
                this.warnedSourceCap = true;
                this.onWarning?.('too_many_voices');
            }
            return;
        }
        const anchor = nearestAnchor(note.p);
        const voice = buffers.get(anchor);
        if (!voice) {
            return;
        }
        // Start early by the sample's own rise time so the note is *heard* on
        // the beat rather than just beginning there — otherwise every attack
        // trails the click, which reads as the click rushing (pianoSampler:
        // detectAttackLagSec). Never schedule into the past.
        const at = Math.max(ctx.currentTime, beatAt - voice.attackLagSec);
        this.settleIdleRamp(note.h, ctx.currentTime);
        const source = ctx.createBufferSource();
        source.buffer = voice.buffer;
        source.playbackRate.value = playbackRateFor(note.p, anchor);
        const gain = ctx.createGain();
        // Perceptual curve: linear gain flattens dynamics — squaring-ish the
        // velocity makes pp genuinely whisper and ff genuinely ring.
        const gainValue = Math.pow(note.v ?? DEFAULT_VELOCITY, 1.6);
        gain.gain.value = gainValue;
        source.connect(gain);
        gain.connect(bus);

        // An early attack shifts the whole envelope, so note lengths stay exact.
        const leadSec = Math.max(0, beatAt - at);
        const endAt = Math.max(at + MIN_NOTE_S, noteEnd - leadSec);
        gain.gain.setValueAtTime(gainValue, endAt);
        gain.gain.setTargetAtTime(0, endAt, RELEASE_TAU_S);
        // Start from the measured onset so no codec padding is heard —
        // decoded mp3s carry ~50 ms of it at the front.
        source.start(at, voice.onsetSec);
        const stopAt = endAt + RELEASE_STOP_S;
        source.stop(stopAt);

        const entry: ActiveNote = {
            source,
            gain,
            hand: note.h,
            noteIndex,
            loopPass: this.schedulingPass,
            soundAt: at,
            beatAt,
            heardAt: at + voice.attackLagSec,
            endTick,
            leadSec,
            gainValue,
            endAt,
            stopAt,
        };
        this.active.add(entry);
        source.onended = () => this.releaseNote(entry);
    }

    private retimeRelease(entry: ActiveNote, now: number): void {
        const ctx = this.ctx;
        if (!ctx || entry.loopPass !== this.schedulingPass || entry.endAt <= now) {
            return;
        }
        const endAt = Math.max(now, entry.soundAt + MIN_NOTE_S, this.timeOfTick(entry.endTick) - entry.leadSec);
        if (Math.abs(endAt - entry.endAt) < 1e-6) {
            return;
        }
        const param = entry.gain.gain;
        param.cancelScheduledValues?.(now);
        param.setValueAtTime(entry.gainValue, endAt);
        param.setTargetAtTime(0, endAt, RELEASE_TAU_S);
        entry.endAt = endAt;
        const stopAt = endAt + RELEASE_STOP_S;
        const driftFromCommittedStop = Math.abs(stopAt - entry.stopAt);
        if (driftFromCommittedStop >= RENDER_BLOCK_FRAMES / ctx.sampleRate) {
            entry.stopAt = stopAt;
            this.replaceStop(entry.source, stopAt);
        }
    }

    private releaseAtEarlierReturn(previousReturn: number, returnTick: number, now: number): void {
        for (const entry of this.active) {
            const endedByPreviousReturn = entry.endTick <= previousReturn;
            if (entry.loopPass === this.schedulingPass && endedByPreviousReturn && entry.endTick > returnTick) {
                entry.endTick = returnTick;
                this.retimeRelease(entry, now);
            }
        }
    }

    private isVoicePoolFull(now: number): boolean {
        if (this.active.size < MAX_ACTIVE_SOURCES) {
            return false;
        }
        for (const entry of this.active) {
            if (entry.stopAt <= now + END_ROUNDING_S) {
                this.releaseNote(entry);
            }
        }
        return this.active.size >= MAX_ACTIVE_SOURCES;
    }

    private releaseNote(entry: ActiveNote): void {
        this.active.delete(entry);
        entry.source.onended = null;
        entry.gain.disconnect();
    }

    private scheduleClick(at: number, accent: boolean, kind: ClickKind): void {
        const ctx = this.ctx;
        const clickBus = this.clickBus;
        if (!ctx || !clickBus) {
            return;
        }
        const osc = ctx.createOscillator();
        osc.frequency.value = accent ? 1800 : 1300;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        gain.gain.setValueAtTime(accent ? 0.9 : 0.6, at);
        gain.gain.setTargetAtTime(0, at + 0.012, 0.015);
        osc.connect(gain);
        gain.connect(clickBus);
        const entry = { osc, gain, kind, at, endAt: at + CLICK_STOP_S };
        this.activeClicks.add(entry);
        osc.onended = () => this.releaseClick(entry);
        osc.start(at);
        osc.stop(entry.endAt);
    }

    private releaseClick(entry: ActiveClick): void {
        this.activeClicks.delete(entry);
        entry.osc.onended = null;
        entry.gain.disconnect();
    }

    private hasMetronomeClickFrom(time: number): boolean {
        return [...this.activeClicks].some(({ kind, at }) => kind === 'metronome' && at >= time);
    }

    private cancelClicks(kind?: ClickKind, startingFrom = -Infinity): void {
        const now = this.ctx?.currentTime ?? 0;
        for (const entry of this.activeClicks) {
            if ((kind && entry.kind !== kind) || entry.at < startingFrom) {
                continue;
            }
            this.releaseClick(entry);
            if (entry.endAt <= now) {
                continue;
            }
            entry.gain.gain.cancelScheduledValues?.(now);
            entry.gain.gain.setValueAtTime(0, now);
            try {
                entry.osc.stop(now);
            } catch {
                continue;
            }
        }
    }

    private cancelActiveNotes(): void {
        const now = this.ctx?.currentTime ?? 0;
        for (const entry of this.active) {
            if (entry.soundAt > now) {
                this.releaseNote(entry);
                this.replaceStop(entry.source, now);
            } else {
                this.fadeNote(entry, now);
            }
        }
    }

    private fadeNote(entry: ActiveNote, now: number): void {
        this.active.delete(entry);
        entry.gain.gain.cancelScheduledValues?.(now);
        entry.gain.gain.setTargetAtTime(0, now, 0.02); // declick
        if (now < entry.stopAt) {
            this.handFadingUntil[entry.hand] = now + FADE_STOP_S;
        }
        this.replaceStop(entry.source, now + FADE_STOP_S);
    }

    private replaceStop(source: AudioBufferSourceLike, at: number): void {
        try {
            source.stop(at);
        } catch {
            // never started / already stopped
        }
    }
}
