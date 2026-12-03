import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Camera, Check, Circle, HelpCircle, SwitchCamera, Volume2, VolumeX, X } from 'lucide-react';
import { voiceGuide } from '../../capture/audio';
import { CheckId } from '../../capture/checks';
import { CaptureRunner, RunnerSnapshot } from '../../capture/runner';
import {
  attachRunner,
  detachRunner,
  onCameraRelease,
  onCameraTrack,
  stopRunner,
} from '../../capture/runnerHost';
import { captureSession } from '../../capture/session';
import { Button } from '../../components/ui/Button';
import { Dialog } from '../../components/ui/feedback';
import { LangToggle } from '../../components/ui/forms';
import { vtStorage } from '../../db/storage';
import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/en';

type View = 'front' | 'side';

// Seven rows (9.7). "Person found" shows as part of the whole-body row, and stability only as "Hold still".
const ROWS: { key: TranslationKey; checks: CheckId[] }[] = [
  { key: 'checkLevel', checks: ['level'] },
  { key: 'checkWholeBody', checks: ['person', 'frame'] },
  { key: 'checkDistance', checks: ['distance'] },
  { key: 'checkFacing', checks: ['facing'] },
  { key: 'checkArms', checks: ['arms'] },
  { key: 'checkLightSharp', checks: ['light'] },
];

const BORDER = { ok: 'border-emerald-500', wait: 'border-amber-400', stop: 'border-rose-600' };
/** Visual guidance (A4) shows two or three words instead of the spoken sentence. */
const SHORT: Partial<Record<TranslationKey, TranslationKey>> = {
  corrTilt: 'corrTiltShort',
  corrStepIn: 'corrStepInShort',
  corrHeadCut: 'corrHeadCutShort',
  corrTooFar: 'corrTooFarShort',
  corrTooClose: 'corrTooCloseShort',
  corrTurnFace: 'corrTurnFaceShort',
  corrTurnRight: 'corrTurnRightShort',
  corrArmsAway: 'corrArmsAwayShort',
  corrArmsForward: 'corrArmsForwardShort',
  corrHoldSheetFlat: 'corrHoldSheetFlatShort',
  corrMoveFingers: 'corrMoveFingersShort',
  corrStepCloserSheet: 'corrStepCloserSheetShort',
  corrTooDark: 'corrTooDarkShort',
  corrTooBright: 'corrTooBrightShort',
  corrHoldStill: 'corrHoldStillShort',
};
const EMPTY_SNAPSHOT: RunnerSnapshot = {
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
const noSubscribe = () => () => {};

/**
 * The target outline: both arms hang clear of the body (D56; A14 when the sheet is used). With the
 * front camera the preview is a mirror, so the shapes flip with it and the label stays readable (A4).
 */
const Outline: React.FC<{ view: View; label: string; mirrored: boolean }> = ({
  view,
  label,
  mirrored,
}) => (
  <svg viewBox="0 0 200 400" role="img" aria-label={label} className="h-[72vh] w-auto">
    <g
      stroke="#fff"
      strokeWidth="2.5"
      strokeDasharray="5,4"
      fill="none"
      opacity="0.7"
      transform={mirrored ? 'translate(200 0) scale(-1 1)' : undefined}
    >
      <ellipse cx="100" cy="36" rx="18" ry="24" />
      {view === 'front' ? (
        <>
          <path d="M70 66 H130 L136 200 L128 372 H106 L100 230 L94 372 H72 L64 200 Z" />
          <path d="M70 70 L50 150 L44 210" />
          <path d="M130 70 L164 150 L170 210" />
        </>
      ) : (
        <>
          <path d="M84 66 H118 L124 200 L118 372 H90 L84 200 Z" />
          <path d="M106 72 L124 150 L136 210" />
        </>
      )}
    </g>
  </svg>
);

export const CaptureView: React.FC<{ view: View; onNavigate: (path: string) => void }> = ({
  view,
  onNavigate,
}) => {
  const { locale, t } = useI18n();
  const machine = useSyncExternalStore(captureSession.subscribe, captureSession.getMachine);
  const [runner, setRunner] = useState<CaptureRunner | null>(null);
  // Dev and mock builds can replay recorded numbers; the screen must never pass that off as measuring (D52).
  const [simulated, setSimulated] = useState(false);
  const snapshot = useSyncExternalStore(
    runner?.subscribe ?? noSubscribe,
    runner?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
  );
  const [muted, setMuted] = useState(voiceGuide.getMuted());
  const [askStop, setAskStop] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [swapIssue, setSwapIssue] = useState<TranslationKey | null>(null);
  const [help, setHelp] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const { state, context } = machine;

  voiceGuide.setLocaleSource(() => locale);

  useEffect(() => {
    if (['idle', 'permissions', 'leveling', 'saved', 'discarded'].includes(state.name)) {
      onNavigate('/setup');
      return;
    }
    let live = true;
    void vtStorage.loadDraft().then(async (draft) => {
      // The entered height is the scale (D56), so there is no default to fall back on.
      if (!draft.height_mm) {
        if (live) onNavigate('/start');
        return;
      }
      const host = await attachRunner(draft.height_mm);
      if (live && host) {
        setRunner(host.runner);
        setSimulated(!host.real);
      }
    });
    return () => {
      live = false;
      detachRunner();
    };
    // Once per screen: the runner outlives the move from front to side.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Which screen matches the machine.
  useEffect(() => {
    if (state.name === 'computing') onNavigate('/processing');
    else if ('view' in state && state.view !== view && state.name !== 'viewDone') {
      onNavigate(`/capture/${state.view}`);
    }
  }, [state, view, onNavigate]);

  // The camera outlives the move from front to side. A screen that is redirecting never opens it,
  // and leaving while it is still opening stops the stream as soon as it arrives.
  useEffect(() => {
    if (
      ['idle', 'permissions', 'leveling', 'saved', 'discarded'].includes(
        captureSession.machine.state.name,
      )
    )
      return;
    let live = true;
    let release = () => {};
    void import('../../capture/cameraManager').then(({ captureCamera, keepScreenOn }) => {
      if (!live) return;
      onCameraRelease(() => captureCamera.stop());
      onCameraTrack(() => (captureCamera.applied?.torch ? captureCamera.track() : null));
      captureCamera.mount(videoRef.current);
      void captureCamera.start(captureSession.cameraFacing).catch(() => {
        if (live) captureSession.send({ type: 'VISION_UNAVAILABLE' });
      });
      release = keepScreenOn();
    });
    return () => {
      live = false;
      release();
    };
  }, []);

  const stop = () => {
    captureSession.send({ type: 'STOP' });
    stopRunner();
    voiceGuide.stop();
    void document.exitFullscreen?.().catch(() => {});
    onNavigate(captureSession.machine.state.name === 'review' ? '/review' : '/setup');
  };

  // D54: the camera can be swapped until the first view is taken, so one session never mixes cameras.
  const canSwap =
    __VT_FRONT_CAMERA__ &&
    context.mode === 'self' &&
    (state.name === 'walkAway' || state.name === 'checking') &&
    state.view === 'front' &&
    !captureSession.views.front &&
    !swapping &&
    (captureSession.cameraFacing === 'user' || !vtStorage.getDraft().front_camera_unavailable);

  const swapCamera = async () => {
    const from = captureSession.cameraFacing;
    const to = from === 'user' ? 'environment' : 'user';
    setSwapIssue(null);
    if (to === 'environment' && !captureSession.volumeHeard) {
      // The rear camera speaks to the client, so the volume check at set-up comes first (A3 item 2).
      vtStorage.saveDraft({ ...vtStorage.getDraft(), camera_facing: 'environment' });
      stop();
      return;
    }
    setSwapping(true);
    runner?.holdSampling(true);
    const { captureCamera } = await import('../../capture/cameraManager');
    try {
      await captureCamera.start(to);
      captureSession.cameraFacing = to;
      vtStorage.saveDraft({ ...vtStorage.getDraft(), camera_facing: to });
    } catch {
      setSwapIssue(to === 'user' ? 'frontCameraTooSmall' : 'pfCamera');
      await captureCamera
        .start(from)
        .catch(() => captureSession.send({ type: 'VISION_UNAVAILABLE' }));
    } finally {
      runner?.holdSampling(false);
      setSwapping(false);
    }
  };

  if (state.name === 'error') {
    return (
      <main className="fixed inset-0 z-50 bg-[#0E0E10] text-white flex flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-2xl font-bold">{t('captureUnavailable')}</h1>
        <Button variant="outline" onClick={() => onNavigate('/setup')}>
          {t('back')}
        </Button>
      </main>
    );
  }

  // A4: the client sees themself as in a mirror; the frame the pipeline reads is not mirrored.
  const mirrored = captureSession.cameraFacing === 'user';
  // Visual guidance for a client who can see the screen: a wider border and a bigger word (A4).
  const visual = captureSession.guidanceMode === 'visual' && context.mode === 'self';
  const rowState = (checks: CheckId[]) => {
    if (!snapshot.results || state.name === 'walkAway') return 'wait';
    return checks.every((id) => snapshot.results![id]) ? 'pass' : 'fail';
  };
  const message = (): string => {
    if (state.name === 'burst') return t('holdStill');
    if (state.name === 'viewDone') return t('done');
    if (snapshot.instruction)
      return t((visual && SHORT[snapshot.instruction]) || snapshot.instruction);
    return snapshot.results ? t('holdStill') : t('checksStarting');
  };

  // The preview covers the whole screen, as delivered (D55). Only the front camera is mirrored.
  const videoStyle: React.CSSProperties = {
    inset: 0,
    width: '100%',
    height: '100%',
    transform: mirrored ? 'scaleX(-1)' : undefined,
  };

  return (
    <main
      className={`fixed inset-0 z-50 bg-[#0E0E10] text-white flex flex-col select-none overflow-hidden ${visual ? 'p-[28px]' : 'p-4'}`}
      data-state={state.name}
      data-camera={captureSession.cameraFacing}
      data-guidance={captureSession.guidanceMode}
    >
      <video
        ref={videoRef}
        playsInline
        muted
        className="absolute max-w-none object-cover"
        style={videoStyle}
      />
      {/* The status border sits over the preview, so the picture keeps the whole screen. */}
      <div
        aria-hidden="true"
        className={`absolute inset-0 z-[45] pointer-events-none ${visual ? 'border-[28px]' : 'border-[16px]'} ${BORDER[snapshot.border]}`}
      />
      <div className="relative flex items-center justify-between gap-2 px-2 py-1 bg-gradient-to-b from-black/40 to-transparent drop-shadow-md z-30">
        <div className="bg-white text-black rounded-lg">
          <LangToggle />
        </div>
        <h1 className="text-sm font-semibold text-center">
          {view === 'front' ? t('frontViewTitle') : t('sideViewTitle')}
        </h1>
        <div className="flex items-center">
          {canSwap && (
            <button
              type="button"
              aria-label={t(
                captureSession.cameraFacing === 'user' ? 'switchToRear' : 'switchToFront',
              )}
              onClick={() => void swapCamera()}
              className="min-h-12 min-w-12 flex items-center justify-center cursor-pointer"
            >
              <SwitchCamera aria-hidden="true" className="w-6 h-6" />
            </button>
          )}
          <button
            type="button"
            aria-label={t('stopMeasuringConfirm')}
            onClick={() => setAskStop(true)}
            className="min-h-12 min-w-12 flex items-center justify-center cursor-pointer"
          >
            <X aria-hidden="true" className="w-6 h-6" />
          </button>
        </div>
      </div>
      {__VT_FRONT_CAMERA__ && swapIssue && (
        <p
          role="alert"
          className="relative z-30 bg-amber-300 text-black text-center text-xs font-bold px-2 py-1"
        >
          {t(swapIssue)}
        </p>
      )}
      {simulated && (
        <p
          role="status"
          className="relative z-30 bg-amber-300 text-black text-center text-xs font-bold px-2 py-1"
        >
          {t('simulatedVisionBanner')}
        </p>
      )}

      <div className="relative flex-1 overflow-hidden flex items-center justify-center">
        <div className="relative z-10 pointer-events-none">
          <Outline
            view={view}
            label={t('outlineLabel')}
            mirrored={mirrored}
          />
        </div>

        <ul
          aria-label={t('checksLabel')}
          className="absolute left-2 top-1 z-20 text-sm font-semibold drop-shadow-md space-y-1 max-w-[60%]"
        >
          {ROWS.map((row) => {
            const rowResult = rowState(row.checks);
            return (
              <li
                key={row.key}
                className={rowResult === 'pass' ? 'sr-only' : 'flex items-center gap-1'}
                data-check={row.key}
                data-result={rowResult}
              >
                {rowResult === 'pass' && (
                  <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                )}
                {rowResult === 'fail' && (
                  <X aria-hidden="true" className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                )}
                {rowResult === 'wait' && (
                  <Circle aria-hidden="true" className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                )}
                <span>{t(row.key)}</span>
                <span className="sr-only">
                  {t(
                    rowResult === 'pass' ? 'pfPass' : rowResult === 'fail' ? 'pfFail' : 'pfWaiting',
                  )}
                </span>
              </li>
            );
          })}
        </ul>

        <div className="absolute bottom-2 inset-x-1 z-30 text-center">
          {snapshot.burstNote && (
            <p data-testid="burst-note" className="mb-1 text-xs bg-black/45 rounded px-2 py-1 inline-block font-mono">
              {snapshot.burstNote}
            </p>
          )}
          <p
            role="status"
            data-testid="instruction"
            className={`inline-block bg-black/35 drop-shadow-lg rounded-2xl px-3 py-2 font-black leading-tight ${visual ? 'text-[clamp(36px,12vw,80px)]' : 'text-[clamp(28px,9vw,56px)]'}`}
          >
            {message()}
          </p>
        </div>

        {snapshot.walkLeft !== null && (
          <div
            className="absolute inset-0 z-40 bg-black/45 flex flex-col items-center justify-center p-6 text-center"
            data-testid="walk"
          >
            <p className="text-3xl font-bold">
              {t('walkToWallCountdown', { n: snapshot.walkLeft })}
            </p>
            <p className="mt-3">{t('walkAwayPrompt')}</p>
          </div>
        )}
        {snapshot.countdown !== null && (
          <div className="absolute inset-0 z-40 bg-black/15 flex items-center justify-center">
            <span
              data-testid="countdown"
              className="text-[9rem] font-black text-emerald-300 leading-none"
            >
              {snapshot.countdown}
            </span>
          </div>
        )}
        {snapshot.transitionLeft !== null && (
          <div
            className="absolute inset-0 z-40 bg-black/50 flex flex-col items-center justify-center p-6 text-center"
            data-testid="turn"
          >
            <p className="text-2xl font-bold leading-snug">{t('sideViewTransition')}</p>
            <p className="text-5xl font-black mt-4">{snapshot.transitionLeft}</p>
          </div>
        )}
      </div>

      <div className="relative bg-gradient-to-t from-black/45 to-transparent drop-shadow-md px-2 py-2 z-30">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setHelp(true)}
            className="min-h-12 px-2 flex items-center gap-1 text-sm cursor-pointer"
          >
            <HelpCircle aria-hidden="true" className="w-5 h-5" />
            <span>{t('helpShort')}</span>
          </button>
          {context.mode === 'assisted' ? (
            <button
              type="button"
              aria-label={t('takePhoto')}
              disabled={!snapshot.shutterReady || state.name !== 'checking'}
              onClick={() => captureSession.send({ type: 'SHUTTER' })}
              className="w-[72px] h-[72px] rounded-full border-4 border-white bg-emerald-700 disabled:opacity-40 flex items-center justify-center cursor-pointer"
            >
              <Camera aria-hidden="true" className="w-8 h-8" />
            </button>
          ) : (
            <span className="flex-1" />
          )}
          <button
            type="button"
            onClick={() => {
              voiceGuide.setMuted(!muted);
              setMuted(!muted);
            }}
            className="min-h-12 px-2 flex items-center gap-1 text-sm cursor-pointer"
          >
            {muted ? (
              <VolumeX aria-hidden="true" className="w-5 h-5" />
            ) : (
              <Volume2 aria-hidden="true" className="w-5 h-5" />
            )}
            <span>{muted ? t('unmuteToggle') : t('muteToggle')}</span>
          </button>
        </div>
        {context.mode === 'assisted' && view === 'side' && state.name === 'checking' && (
          <button
            type="button"
            onClick={() => captureSession.send({ type: 'FLIP_VIEW' })}
            className="min-h-12 w-full underline text-sm cursor-pointer"
          >
            {t('flipView')}
          </button>
        )}
        <p className="text-center text-xs mt-1">{t('captureFooter')}</p>
      </div>

      <Dialog title={t('stopMeasuringConfirm')} open={askStop} onClose={() => setAskStop(false)}>
        <div className="flex gap-3 text-[var(--vt-ink)]">
          <Button variant="outline" className="flex-1" onClick={() => setAskStop(false)}>
            {t('cancel')}
          </Button>
          <Button variant="danger" className="flex-1" onClick={stop}>
            {t('stopMeasuring')}
          </Button>
        </div>
      </Dialog>
      <Dialog title={t('helpTitle')} open={help} onClose={() => setHelp(false)}>
        <p className="text-[var(--vt-ink)]">
          {t(view === 'front' ? 'helpFrontBody' : 'helpSideBody')}
        </p>
      </Dialog>
    </main>
  );
};
