// Drives one capture from the walk-away to the end of the burst: timers, checks, voice.
// Views only draw what `snapshot` says, so all of this runs in a test without a browser.
import type { TranslationKey } from '../i18n/en';
import { VisionClient } from '../vision/client';
import type { Landmark, View } from '../vision/types';
import type { AudioPort } from './audio';
import { CombinedView, combineBurst } from './burst';
import { CAPTURE_CONFIG } from './config';
import { CheckId, CheckOutcome, CheckResults, evaluateChecks, firstFailing, maskBounds, toViewChecks } from './checks';
import { CheckFilter, GuidancePacer, InstructionHold } from './guidance';
import { CORRECTION_CLIPS, MessageKey } from './messages';
import type { CaptureSession } from './session';
import type { SessionLog } from './sessionLog';
import type { TorchPort } from './torch';

export type Border = 'ok' | 'wait' | 'stop';

export interface RunnerSnapshot {
  results: CheckResults | null;
  instruction: TranslationKey | null;
  border: Border;
  walkLeft: number | null;
  countdown: number | null;
  transitionLeft: number | null;
  shutterReady: boolean;
  tilt: { beta: number; gamma: number };
  /** Why the last burst was refused, as a short technical code the screen shows small (D56). */
  burstNote: string | null;
}

const EMPTY: RunnerSnapshot = {
  results: null,
  instruction: null,
  border: 'stop',
  walkLeft: null,
  countdown: null,
  transitionLeft: null,
  shutterReady: false,
  tilt: { beta: 90, gamma: 0 },
  burstNote: null,
};

export interface RunnerDeps {
  session: CaptureSession;
  vision: VisionClient;
  audio: AudioPort;
  /** Below 1 runs all waits faster, for tests. Fake vision only. */
  speed?: number;
  now?: () => number;
  /** Tilt from the phone's sensors; when absent the sample's own value is used. */
  sensorTilt?: () => { beta: number; gamma: number } | null;
  /** The vision worker spaces its own burst frames, so the runner must not wait first. */
  selfTimedBurst?: boolean;
  /** The torch cue experiment (A3 item 5), only behind its flag with the rear camera in self mode. */
  torch?: TorchPort;
  /** Pilot instrumentation: check values per sample, numbers only (M15). */
  log?: SessionLog;
  /** The real pipeline: a burst that found no person mask measured nothing, so it is rejected (D52). */
  requireMask?: boolean;
}

export class CaptureRunner {
  snapshot: RunnerSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private filter = new CheckFilter();
  private pacer = new GuidancePacer();
  private hold = new InstructionHold<TranslationKey>();
  private history: Landmark[][] = [];
  private greenSince: number | null = null;
  private lastOutcome: CheckOutcome | null = null;
  private lastSample: { luminance: number; sharpness: number } | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private epoch = 0;
  private stopped = false;
  /** True while the camera is being swapped (D54): no frame can be read, and that is not a failure. */
  private held = false;
  private failures = 0;
  private unsubscribe: () => void;
  private lastState = '';
  private startedSampling = false;
  private readonly speed: number;
  private readonly clock: () => number;

  constructor(private readonly deps: RunnerDeps) {
    this.speed = deps.speed ?? 1;
    const base = deps.now ?? (() => Date.now());
    // Thresholds stay as written, and the clock runs faster under a test speed.
    this.clock = () => base() / this.speed;
    this.unsubscribe = deps.session.subscribe(() => this.onState());
    this.onState();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  /** Pauses the live checks while the camera changes. Resuming forgets what the old camera saw. */
  holdSampling(on: boolean): void {
    this.held = on;
    if (on) return;
    this.history = [];
    this.filter.reset();
    this.pacer.reset();
    this.greenSince = null;
  }

  stop(): void {
    this.stopped = true;
    this.epoch += 1;
    this.clearTimers();
    this.unsubscribe();
    this.deps.vision.terminate();
    this.deps.audio.stop();
    void this.deps.torch?.off();
  }

  private note(event: string, view: View | null): void {
    this.deps.log?.event(event, view, this.deps.session.machine.context.retakeCount);
  }

  private patch(changes: Partial<RunnerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...changes };
    this.listeners.forEach((listener) => listener());
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) run();
    }, ms * this.speed);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }

  private say(key: MessageKey, interrupt = false): void {
    this.deps.audio.say(key, { interrupt });
  }

  private onState(): void {
    const { state } = this.deps.session.machine;
    const stamp = JSON.stringify(state);
    if (stamp === this.lastState) return;
    const previous = this.lastState;
    this.lastState = stamp;
    this.epoch += 1;
    this.clearTimers();
    switch (state.name) {
      case 'walkAway':
        this.enterWalkAway();
        break;
      case 'checking':
        this.enterChecking(state.view, previous);
        break;
      case 'countdown':
        this.enterCountdown();
        break;
      case 'burst':
        void this.enterBurst(state.view);
        break;
      case 'viewDone':
        this.enterViewDone(state.view);
        break;
      default:
        break;
    }
  }

  private enterWalkAway(): void {
    this.patch({ ...EMPTY, walkLeft: CAPTURE_CONFIG.timing.walkAwaySec });
    this.deps.torch?.phase('off');
    this.note('walk_away', null);
    this.say('walk_away', true);
    const tick = (left: number) => {
      if (left <= 0) {
        this.patch({ walkLeft: null });
        this.deps.session.send({ type: 'WALK_DONE' });
        return;
      }
      this.patch({ walkLeft: left });
      this.deps.audio.tone('pass');
      if (left <= 5) this.say(`n${left}` as MessageKey);
      this.after(1000, () => tick(left - 1));
    };
    this.after(1000, () => tick(CAPTURE_CONFIG.timing.walkAwaySec - 1));
  }

  private enterChecking(view: View, previous: string): void {
    const fromCountdown = previous.includes('countdown');
    this.patch({ countdown: null, walkLeft: null, transitionLeft: null, shutterReady: false });
    this.note(fromCountdown ? 'countdown_cancelled' : 'checking', view);
    if (!fromCountdown) {
      this.filter.reset();
      this.pacer.reset();
      this.history = [];
      void this.deps.vision.reset(view).catch(() => {});
    }
    this.greenSince = null;
    this.stabilityOnlySince = null;
    this.startSampling(view);
  }

  private startSampling(view: View): void {
    const epoch = this.epoch;
    const loop = async () => {
      if (epoch !== this.epoch || this.stopped) return;
      if (this.held) {
        this.after(CAPTURE_CONFIG.timing.sampleMs, () => void loop());
        return;
      }
      const started = this.clock();
      try {
        const sample = await this.deps.vision.live();
        this.failures = 0;
        if (epoch !== this.epoch || this.stopped) return;
        this.onSample(view, sample);
      } catch {
        this.failures += 1;
        if (this.failures >= 3) {
          this.deps.session.send({ type: 'VISION_UNAVAILABLE' });
          return;
        }
      }
      // One sample every sampleMs, counted from the start of this one: a slow phone is not made slower (D57).
      const rest = Math.max(0, CAPTURE_CONFIG.timing.sampleMs - (this.clock() - started));
      if (epoch === this.epoch) this.after(rest, () => void loop());
    };
    void loop();
  }

  private stabilityOnlySince: number | null = null;
  private countdownFailSince: number | null = null;

  /**
   * D56: "hold still" is advisory. It can never hold the capture up for ever: during the countdown it is
   * ignored (the burst's own checks refuse a view that moved), and when it is the only check left it
   * passes after `stability.graceMs`. Real pose landmarks are noisy enough that a strict limit can fail
   * for a person who is standing still.
   */
  private relaxStability(results: CheckResults, now: number, counting: boolean): CheckResults {
    // The grace runs from when stability first failed, and only a real pass restarts it: another check
    // flickering (common on the side view) must not restart the 3 s and bring "hold still" back.
    if (results.stability) {
      this.stabilityOnlySince = null;
      return results;
    }
    this.stabilityOnlySince ??= now;
    const othersOk = (Object.keys(results) as CheckId[]).every((id) => id === 'stability' || results[id]);
    if (!othersOk) return results;
    if (counting || now - this.stabilityOnlySince >= CAPTURE_CONFIG.stability.graceMs) {
      return { ...results, stability: true };
    }
    return results;
  }

  private onSample(view: View, sample: Awaited<ReturnType<VisionClient['live']>>): void {
    const { machine } = this.deps.session;
    const levelUnchecked = machine.context.levelUnchecked;
    const orientation = this.deps.sensorTilt?.() ?? null;
    const levelHeld = this.lastOutcome?.results.level ?? false;
    const outcome = evaluateChecks({ view, sample, orientation, levelUnchecked, levelHeld, history: this.history });
    if (sample.landmarks) {
      this.history = [...this.history, sample.landmarks].slice(-CAPTURE_CONFIG.stability.window);
    }
    this.lastOutcome = outcome;
    this.lastSample = { luminance: sample.luminance, sharpness: sample.sharpness };
    const now = this.clock();
    const stable = this.relaxStability(this.filter.update(now, outcome.results), now, machine.state.name === 'countdown');
    const failing: CheckId | null = firstFailing(stable);
    const key = failing ? (outcome.corrections[failing] ?? null) : null;
    // Stability failing alone is inside its grace time and passes by itself (D56), so it is not spoken (D57).
    const clip = key && failing !== 'stability' ? (CORRECTION_CLIPS[key] ?? null) : null;

    for (const action of this.pacer.update(now, stable, clip)) {
      if ('tone' in action) this.deps.audio.tone(action.tone);
      else this.say(action.speak as MessageKey);
    }

    const failed = Object.values(stable).filter((ok) => !ok).length;
    const border: Border = failed === 0 ? 'ok' : failed === 1 ? 'wait' : 'stop';
    const tilt = orientation ?? sample.orientation ?? this.snapshot.tilt;
    const instruction = this.hold.update(now, key);
    if (this.deps.log) {
      const bounds = sample.mask ? maskBounds(sample.mask) : null;
      this.deps.log.sample({
        view,
        state: machine.state.name,
        checks: stable,
        person_height: bounds ? bounds.bottom - bounds.top : null,
        marker_px: sample.marker?.side_px ?? null,
        luminance: sample.luminance,
        sharpness: sample.sharpness,
        beta: tilt.beta,
        gamma: tilt.gamma,
      });
    }

    if (machine.state.name === 'countdown') {
      this.patch({ results: stable, instruction, border, tilt });
      // D57: only a failure that lasts cancels the countdown; a flicker does not restart it.
      const failSince = failing ? (this.countdownFailSince ??= now) : (this.countdownFailSince = null);
      if (failSince !== null && now - failSince >= CAPTURE_CONFIG.timing.countdownCancelMs) {
        this.deps.audio.tone('stop');
        this.deps.session.send({ type: 'CHECK_FAILED' });
      }
      return;
    }

    if (failing) this.greenSince = null;
    else this.greenSince ??= now;
    const green = this.greenSince !== null && now - this.greenSince >= CAPTURE_CONFIG.timing.allGreenMs;
    this.patch({ results: stable, instruction, border, tilt, shutterReady: green });
    // Almost ready: at most one check left (A3 item 5).
    this.deps.torch?.phase(failed <= 1 ? 'almost' : 'off');
    if (green && machine.context.mode === 'self') this.deps.session.send({ type: 'ALL_GREEN' });
  }

  private enterCountdown(): void {
    this.countdownFailSince = null;
    this.deps.audio.tone('chime');
    const view = (this.deps.session.machine.state as { view: View }).view;
    this.note('countdown', view);
    this.deps.torch?.phase('countdown');
    this.startSampling(view);
    const tick = (left: number) => {
      if (left <= 0) {
        this.deps.audio.tone('beepLong');
        this.patch({ countdown: null });
        this.deps.session.send({ type: 'COUNTDOWN_ZERO' });
        return;
      }
      this.patch({ countdown: left });
      this.deps.audio.tone('beep');
      this.say(`n${left}` as MessageKey, true);
      // The LED is out before the burst so it cannot change the exposure (A3 item 5).
      if (left === 1 && this.deps.torch) {
        const { torch } = this.deps;
        this.after(1000 - CAPTURE_CONFIG.torch.offBeforeBurstMs, () => void torch.off());
      }
      this.after(1000, () => tick(left - 1));
    };
    tick(CAPTURE_CONFIG.timing.countdownSec);
  }

  private async enterBurst(view: View): Promise<void> {
    const epoch = this.epoch;
    this.patch({ countdown: null, shutterReady: false });
    this.note('burst', view);
    void this.deps.torch?.off();
    this.say('hold_still', true);
    const { session, vision } = this.deps;
    let combined = null;
    let why: string | null = null;
    try {
      // About a second for the five frames (10.4).
      if (!this.deps.selfTimedBurst) {
        await new Promise<void>((resolve) =>
          this.after(CAPTURE_CONFIG.burst.frames * CAPTURE_CONFIG.burst.spacingMs, resolve),
        );
      }
      const burst = await vision.burst(view);
      combined = combineBurst(burst);
      if (!combined) {
        const seen = burst.frames.filter((frame) => frame.landmarks).length;
        why = `frames ${seen}/${burst.frames.length} with a person`;
      }
    } catch (error) {
      combined = null;
      why = `burst error: ${String(error).slice(0, 60)}`;
    }
    if (epoch !== this.epoch || this.stopped) return;
    if (combined && !why) why = this.burstRefusal(view, combined);
    if (!combined || !this.lastOutcome || why) {
      this.note('burst_bad', view);
      this.patch({ burstNote: why ?? 'no live result' });
      this.say('try_again', true);
      session.send({ type: 'BURST_BAD' });
      return;
    }
    this.patch({ burstNote: null });
    const { mask, ...numbers } = combined;
    session.holdMask(view, mask);
    session.views[view] = {
      ...numbers,
      checks: toViewChecks(this.lastOutcome, session.machine.context.levelUnchecked),
      free_arm: view === 'front' ? this.freeArmOf(numbers) : null,
    };
    session.send({ type: 'BURST_OK' });
  }

  /**
   * The burst's own numbers must still show the whole person (and the sheet, where it is used) (D52). The live checks
   * passed before the countdown; this refuses a view whose frames lost the person during the burst,
   * or came back without a mask, instead of keeping it and measuring nothing from it.
   */
  private burstRefusal(view: View, combined: CombinedView): string | null {
    if (!combined.mask && this.deps.requireMask) return 'no body mask';
    const { results } = evaluateChecks({
      view,
      sample: {
        image_w: combined.image_w,
        image_h: combined.image_h,
        landmarks: combined.landmarks,
        mask: combined.mask,
        marker: combined.marker,
        luminance: this.lastSample?.luminance ?? 0,
        sharpness: this.lastSample?.sharpness ?? 0,
      },
      levelUnchecked: true,
    });
    const failed = (['person', 'frame', 'distance', 'sheet'] as const).filter((id) => {
      if (!combined.mask && (id === 'frame' || id === 'distance')) return false;
      return !results[id];
    });
    return failed.length ? `burst check failed: ${failed.join(', ')}` : null;
  }

  private freeArmOf(combined: Pick<CombinedView, 'marker' | 'landmarks' | 'image_w' | 'image_h'>) {
    return evaluateChecks({
      view: 'front',
      sample: {
        image_w: combined.image_w,
        image_h: combined.image_h,
        landmarks: combined.landmarks,
        mask: null,
        marker: combined.marker,
        luminance: 130,
        sharpness: 300,
      },
    }).freeArm;
  }

  private enterViewDone(view: View): void {
    const { audio, session } = this.deps;
    this.note('view_done', view);
    this.deps.torch?.phase('off');
    audio.tone('done');
    this.say('done', true);
    const { doneMs, sideTransitionSec } = CAPTURE_CONFIG.timing;
    const last = view === 'side' || session.machine.context.retakeOf !== null;
    if (last) {
      this.say('finished');
      this.after(doneMs, () => session.send({ type: 'ADVANCE' }));
      return;
    }
    this.after(doneMs, () => {
      this.say('turn_right');
      const tick = (left: number) => {
        if (left <= 0) {
          this.patch({ transitionLeft: null });
          session.send({ type: 'ADVANCE' });
          return;
        }
        this.patch({ transitionLeft: left });
        this.after(1000, () => tick(left - 1));
      };
      tick(sideTransitionSec);
    });
  }
}
