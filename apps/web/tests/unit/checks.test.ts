// Capture checks against synthetic fixtures, including each check state (frontend-spec 21.1).
import { describe, expect, it } from 'vitest';
import {
  CHECK_ORDER,
  CheckId,
  armMergedAtWaist,
  evaluateChecks,
  findFreeArm,
  firstFailing,
  landmarkJitter,
  maskBounds,
  toViewChecks,
} from '../../src/capture/checks';
import { CAPTURE_CONFIG, configHash } from '../../src/capture/config';
import { CORRECTION_CLIPS, MESSAGE_KEYS } from '../../src/capture/messages';
import { FakeVisionWorker, Scenario } from '../../src/vision/fakeVision';
import type { View, VisionSample } from '../../src/vision/types';
import { withSheet } from './sheetMode';

const sample = (scenario: Scenario, view: View = 'front', height = 1700): VisionSample => {
  const worker = new FakeVisionWorker();
  worker.postMessage({ id: 1, cmd: 'init', heightMm: height });
  return worker.live(scenario, view);
};
const judge = (scenario: Scenario, view: View = 'front') =>
  evaluateChecks({ view, sample: sample(scenario, view) });

describe('each check state', () => {
  it.each(['front', 'side'] as const)('the good case passes every check, %s', (view) => {
    const { results } = judge('good', view);
    expect(CHECK_ORDER.filter((id) => !results[id])).toEqual([]);
  });

  it.each([1200, 1500, 1700, 2000, 2200])('height %i passes', (height) => {
    const { results } = evaluateChecks({ view: 'front', sample: sample('good', 'front', height) });
    expect(firstFailing(results)).toBeNull();
  });

  const cases: [Scenario, View, CheckId, string][] = [
    ['level_fail', 'front', 'level', 'corrTilt'],
    ['no_person', 'front', 'person', 'corrStepIn'],
    ['no_person', 'side', 'person', 'corrStepIn'],
    ['cut_off', 'front', 'frame', 'corrHeadCut'],
    ['too_far', 'front', 'distance', 'corrTooFar'],
    ['too_close', 'front', 'distance', 'corrTooClose'],
    ['too_close', 'side', 'distance', 'corrTooClose'],
    ['not_facing', 'front', 'facing', 'corrTurnFace'],
    ['not_facing', 'side', 'facing', 'corrTurnRight'],
    ['arms_tucked', 'front', 'arms', 'corrArmsAway'],
    ['arms_tucked', 'side', 'arms', 'corrArmsForward'],
    ['sheet_missing', 'front', 'sheet', 'corrHoldSheetFlat'],
    ['sheet_fingers', 'front', 'sheet', 'corrMoveFingers'],
    ['sheet_tilted', 'front', 'sheet', 'corrHoldSheetFlat'],
    ['sheet_small', 'front', 'sheet', 'corrStepCloserSheet'],
    ['too_dark', 'front', 'light', 'corrTooDark'],
    ['too_bright', 'front', 'light', 'corrTooBright'],
    ['blurry', 'side', 'light', 'corrHoldStill'],
  ];
  it.each(cases)('%s in %s fails %s first, with %s', (scenario, view, check, correction) => {
    // The sheet scenarios only mean something where the sheet is used (D56).
    const config = CAPTURE_CONFIG as { useSheet: boolean };
    const before = config.useSheet;
    config.useSheet = scenario.startsWith('sheet_');
    let outcome: ReturnType<typeof judge>;
    try {
      outcome = judge(scenario, view);
    } finally {
      config.useSheet = before;
    }
    expect(firstFailing(outcome.results)).toBe(check);
    expect(outcome.corrections[check]).toBe(correction);
  });

  it('an unsteady person fails only stability', () => {
    const worker = new FakeVisionWorker();
    const history = Array.from({ length: 9 }, () => worker.live('unsteady', 'front').landmarks!);
    const outcome = evaluateChecks({
      view: 'front',
      sample: worker.live('unsteady', 'front'),
      history,
    });
    expect(firstFailing(outcome.results)).toBe('stability');
    expect(outcome.corrections.stability).toBe('corrHoldStill');
  });
});

describe('thresholds', () => {
  const tilt = (beta: number, gamma: number) =>
    evaluateChecks({ view: 'front', sample: sample('good'), orientation: { beta, gamma } }).results
      .level;
  it('level uses beta 85 to 95 and gamma up to 5 (widened from C1 in D59)', () => {
    expect(tilt(85, 0)).toBe(true);
    expect(tilt(95, -5)).toBe(true);
    expect(tilt(84.9, 0)).toBe(false);
    expect(tilt(90, 5.5)).toBe(false);
  });
  it('once level was held, the capture check allows the release margin (D53)', () => {
    const held = (beta: number, gamma: number, levelHeld: boolean) =>
      evaluateChecks({
        view: 'front',
        sample: sample('good'),
        orientation: { beta, gamma },
        levelHeld,
      }).results.level;
    const margin = CAPTURE_CONFIG.level.releaseMarginDeg;
    expect(held(95 + margin - 0.1, 0, true)).toBe(true);
    expect(held(85 - margin + 0.1, 0, true)).toBe(true);
    expect(held(0, CAPTURE_CONFIG.level.gammaMax + margin - 0.1, true)).toBe(false); // beta 0 is far off
    expect(held(90, CAPTURE_CONFIG.level.gammaMax + margin - 0.1, true)).toBe(true);
    // Beyond the margin it still fails, and a phone that was not level keeps the strict band.
    expect(held(95 + margin + 0.1, 0, true)).toBe(false);
    expect(held(90, CAPTURE_CONFIG.level.gammaMax + margin + 0.1, true)).toBe(false);
    expect(held(95 + margin - 0.1, 0, false)).toBe(false);
  });
  it('level_unchecked lets the level check pass, recorded as skipped', () => {
    const outcome = evaluateChecks({
      view: 'front',
      sample: sample('level_fail'),
      levelUnchecked: true,
    });
    expect(outcome.results.level).toBe(true);
    expect(toViewChecks(outcome, true).level).toBe('skipped');
  });
  it('the sensor wins over the sample', () => {
    expect(tilt(80, 0)).toBe(false);
  });
  it('distance is 30 to 92 % of the frame height, inside the frame check (D56)', () => {
    expect(CAPTURE_CONFIG.distance.minFrac).toBeCloseTo(0.3);
    expect(CAPTURE_CONFIG.distance.maxFrac).toBeCloseTo(0.92);
    expect(CAPTURE_CONFIG.distance.maxFrac).toBeLessThan(
      CAPTURE_CONFIG.frame.bottomMax - CAPTURE_CONFIG.frame.topMin,
    );
  });
  it('a person who fills 80 % of the frame is at a normal photo distance, not too close', () => {
    const s = sample('good');
    const rows = s.mask!.height;
    expect(s.mask!.data.length).toBe(s.mask!.width * rows);
    expect(evaluateChecks({ view: 'front', sample: s }).results.distance).toBe(true);
  });
  it('without the sheet the check passes, is stored skipped, and both arms must be clear (D56)', () => {
    const s = sample('good');
    const outcome = evaluateChecks({ view: 'front', sample: s });
    expect(outcome.results.sheet).toBe(true);
    expect(toViewChecks(outcome, false).marker).toBe('skipped');
    const tucked = evaluateChecks({ view: 'front', sample: sample('arms_tucked') });
    expect(tucked.results.arms).toBe(false);
  });
  it('the config hash changes with the thresholds', () => {
    expect(configHash({ a: 1 })).not.toBe(configHash({ a: 2 }));
    expect(configHash()).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('A14 free arm', () => {
  withSheet();
  it('is the wrist farther from the sheet', () => {
    const s = sample('good');
    expect(findFreeArm(s.landmarks, s.marker)).toBe('left');
  });
  it('is unknown without a marker', () => {
    const s = sample('good');
    expect(findFreeArm(s.landmarks, null)).toBeNull();
  });
  it('the holding arm may merge with the torso, the free arm may not', () => {
    const s = sample('good');
    const mask = s.mask!;
    const [lm11, lm12, lm23, lm24] = [11, 12, 23, 24].map((i) => s.landmarks![i]);
    const shoulder = (lm11.y + lm12.y) / 2;
    const row = shoulder + 0.6 * ((lm23.y + lm24.y) / 2 - shoulder);
    expect(armMergedAtWaist(mask, row, 0.5, 1)).toBe(false);
    const tucked = sample('arms_tucked').mask!;
    expect(armMergedAtWaist(tucked, row, 0.5, 1)).toBe(true);
    expect(evaluateChecks({ view: 'front', sample: s }).results.arms).toBe(true);
  });
});

describe('stability (D56)', () => {
  const frame = (offset: number) => {
    const s = sample('good');
    return s.landmarks!.map((p) => ({ ...p, y: p.y + offset }));
  };
  it('one bad frame does not fail a person who stands still', () => {
    const history = Array.from({ length: 10 }, () => frame(0));
    history[4] = frame(0.05);
    expect(landmarkJitter(history, 0.6)).toBeLessThan(CAPTURE_CONFIG.stability.jitterMax);
  });
  it('steady movement still fails', () => {
    const history = Array.from({ length: 10 }, (_, i) => frame(i * 0.01));
    expect(landmarkJitter(history, 0.6)).toBeGreaterThan(CAPTURE_CONFIG.stability.jitterMax);
  });
});

describe('stability on the side view', () => {
  const FAR = [11, 23];
  // The far shoulder and hip are hidden behind the body, so their readings jump while the person stands still.
  const standing = (i: number) =>
    sample('good').landmarks!.map((p, index) => (FAR.includes(index) ? { ...p, x: p.x + (i % 2 ? 0.08 : -0.08) } : p));
  const history = Array.from({ length: 10 }, (_, i) => standing(i));

  it('ignores the hidden far-side points', () => {
    expect(landmarkJitter(history, 0.6)).toBeGreaterThan(CAPTURE_CONFIG.stability.jitterMax);
    const side = evaluateChecks({ view: 'side', sample: sample('good'), history: history.slice(0, -1) });
    expect(side.results.stability).toBe(true);
  });
  it('the front view still counts them', () => {
    const front = evaluateChecks({ view: 'front', sample: sample('good'), history: history.slice(0, -1) });
    expect(front.results.stability).toBe(false);
  });
  it('still fails when the near side moves', () => {
    const walking = Array.from({ length: 10 }, (_, i) =>
      sample('good').landmarks!.map((p) => ({ ...p, y: p.y + i * 0.01 })),
    );
    expect(evaluateChecks({ view: 'side', sample: sample('good'), history: walking }).results.stability).toBe(false);
  });
});

describe('helpers', () => {
  it('reads mask bounds, and an empty mask has none', () => {
    const data = new Uint8Array(100);
    expect(maskBounds({ width: 10, height: 10, data })).toBeNull();
    data[55] = 1;
    expect(maskBounds({ width: 10, height: 10, data })).toEqual({
      top: 0.5,
      bottom: 0.6,
      left: 0.5,
      right: 0.6,
    });
  });
  it('jitter is zero for one sample', () => {
    expect(landmarkJitter([sample('good').landmarks!], 0.5)).toBe(0);
  });
  it('fills all eight contract fields', () => {
    expect(Object.keys(toViewChecks(judge('good'), false)).sort()).toEqual(
      ['arms', 'distance', 'frame', 'level', 'light', 'marker', 'sharpness', 'symmetry'].sort(),
    );
  });
  it('light and sharpness report apart', () => {
    const checks = toViewChecks(judge('blurry'), false);
    expect(checks.light).toBe('pass');
    expect(checks.sharpness).toBe('fail');
  });
});

describe('A3: every correction has a clip', () => {
  it.each(Object.entries(CORRECTION_CLIPS))('%s', (_, clip) => {
    expect(MESSAGE_KEYS).toContain(clip);
  });
  it('covers every correction the checks can give', () => {
    const keys = new Set<string>();
    for (const scenario of [
      'good',
      'level_fail',
      'no_person',
      'too_far',
      'too_close',
      'not_facing',
      'arms_tucked',
      'sheet_missing',
      'sheet_fingers',
      'sheet_small',
      'too_dark',
      'too_bright',
      'blurry',
    ] as Scenario[]) {
      for (const view of ['front', 'side'] as const) {
        for (const key of Object.values(judge(scenario, view).corrections)) keys.add(key);
      }
    }
    expect([...keys].filter((key) => !(key in CORRECTION_CLIPS))).toEqual([]);
  });
});
