// Every capture threshold (frontend-spec 10.3), versioned. Nothing here is inlined elsewhere.
export const CAPTURE_CONFIG = {
  version: 'capture-10',
  // D50: the reading is smoothed, and once level is confirmed on set-up it holds until the phone leaves
  // the band by releaseMarginDeg, so tapping the button does not switch it off again.
  level: { betaMin: 85, betaMax: 95, gammaMax: 5, smoothingMs: 300, releaseMarginDeg: 2 },
  visibilityMin: 0.5,
  frame: { topMin: 0.03, bottomMax: 0.97, sideMargin: 0.03 },
  // D56: the person fills 30 to 92 % of the frame height, about 1.4 to 3 m for an adult (the phone's main lens, the only rear camera the browser offers), so the client
  // can stand where a normal photo of a whole body is taken. The top of the band stays under the frame
  // check's 94 %. C2 had 600 to 1200 px of 1920 (about 2.5 m).
  distance: { minFrac: 0.3, maxFrac: 0.92 },
  // D56: the printed sheet is not used. Scale comes from the height the client or tailor entered. Set
  // true only for a build that brings the sheet back (the detector and its checks are still in place).
  useSheet: false,
  facing: { frontRatioTolerance: 0.05, sideGapMax: 0.04 },
  arms: { wristHipMinShoulders: 0.25, waistRowFraction: 0.6, sideForwardMin: 0 },
  // A14: one wrist must be this much farther from the marker to be called the free arm (D33).
  freeArmRatio: 1.05,
  marker: { squareMax: 1.03, sideMinPx: 80 },
  light: { lumaMin: 60, lumaMax: 220, blurMin: 100 },
  // D56: 3 % of height (about 5 cm). At 1 % real pose landmarks, the ankles above all, never settled on a phone,
  // so the capture said "hold still" for ever; walking or swaying is well above 3 %.
  stability: { window: 10, jitterMax: 0.03, graceMs: 3000 },
  timing: {
    hysteresisMs: 300,
    messageHoldMs: 1500,
    allGreenMs: 1000,
    countdownSec: 3,
    walkAwaySec: 8,
    sideTransitionSec: 6,
    levelHoldMs: 1000,
    motionWaitMs: 2000,
    sampleMs: 160,
    doneMs: 1200,
    liveTimeoutMs: 1000,
    burstTimeoutMs: 10000,
    // Real models: reading them from the cache takes seconds on a floor phone (D37).
    modelLoadMs: 60000,
    realLiveMs: 2500,
    stillTimeoutMs: 2000,
    // D57: in the countdown a check must stay failed this long to cancel it; a flicker no longer restarts
    // the chime and the 3-2-1 (the burst re-check still refuses a view that lost the person).
    countdownCancelMs: 1000,
  },
  // A3 item 3. D57: a correction is spoken only once it has been wanted for speakAfterMs without a
  // break (the screen shows it at once), and "Good" only answers a correction that was spoken.
  pacing: { correctionGapMs: 3000, repeatMs: 6000, goodGapMs: 1000, speakAfterMs: 1000 },
  burst: { frames: 5, spacingMs: 200, maxBadFrames: 2, stillAgreeSides: 0.05 },
  scale: { disagreePct: 4 },
  // D52: a view that came out with no value of its own is taken again by itself, at most this many
  // retakes in all; after that the client sees the empty review and chooses.
  retake: { autoMax: 2 },
  // A3 item 5: the torch cue blinks slowly while almost ready, fast in the countdown, and is out at
  // least 300 ms before the burst.
  torch: { slowPeriodMs: 1000, fastPeriodMs: 250, offBeforeBurstMs: 300 },
  // Frame sizes (10.2). Floor phones use the live size for the burst too.
  // The front camera must deliver 1080p or the option is hidden (A4).
  // D57: the live checks read a 640 px frame (the pose model sees 256 px anyway); measuring still uses
  // the burst sizes. liveLongEdge stays the floor phones' burst size.
  frames: { analysisLongEdge: 640, liveLongEdge: 1280, burstLongEdge: 1920, lowMemoryGb: 3, minLongEdge: 1280, fullModelMinGb: 4, frontCameraLongEdge: 1920 },
} as const;

export type CaptureConfig = typeof CAPTURE_CONFIG;

/** A short stable hash, sent with each session so results can be traced to the thresholds used. */
export function configHash(config: unknown = CAPTURE_CONFIG): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(config)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
