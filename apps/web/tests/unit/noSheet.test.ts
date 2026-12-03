// D56: a capture without the printed sheet is scaled by the entered height and says so on every value.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { combineBurst } from '../../src/capture/burst';
import { CAPTURE_CONFIG } from '../../src/capture/config';
import { evaluateChecks, toViewChecks } from '../../src/capture/checks';
import { buildProfile, disagreeingView } from '../../src/capture/compute';
import { CaptureSession } from '../../src/capture/session';
import { DEFAULT_FAKE, FakeVisionWorker } from '../../src/vision/fakeVision';

const draft = {
  client_code: 'AB1008',
  height_mm: 1700,
  sex: 'female' as const,
  clothing_fit: 'fitted' as const,
  consent: {
    consent_version: '1.0',
    language: 'en' as const,
    scope: ['measure', 'measurements_only', 'retention'] as (
      'measure' | 'measurements_only' | 'retention'
    )[],
    given_at: '2026-10-31T10:00:00Z',
  },
};

async function capture(height: number) {
  const session = new CaptureSession();
  session.begin('self');
  const worker = new FakeVisionWorker({ ...DEFAULT_FAKE, scenario: 'good' });
  const grab = (view: 'front' | 'side') =>
    new Promise<void>((resolve) => {
      worker.onmessage = ({ data }) => {
        if (!data.ok) throw new Error(data.error);
        if (!data.frames) return;
        const { mask: _mask, ...numbers } = combineBurst({ frames: data.frames })!;
        session.views[view] = {
          ...numbers,
          checks: toViewChecks(evaluateChecks({ view, sample: worker.live('good', view) }), false),
          free_arm: null,
        };
        resolve();
      };
      worker.postMessage({ id: 1, cmd: 'burst', view });
    });
  worker.postMessage({ id: 0, cmd: 'init', heightMm: height });
  await grab('front');
  await grab('side');
  return session;
}

describe('no sheet (D56)', () => {
  it('the build does not use the sheet', () => {
    expect(CAPTURE_CONFIG.useSheet).toBe(false);
  });

  it.each([1500, 1700, 2000])(
    'scales by the entered height %i mm and flags every value',
    async (height) => {
      const session = await capture(height);
      expect(session.views.front!.marker).toBeNull();
      expect(session.views.side!.marker).toBeNull();
      const profile = buildProfile(session, { ...draft, height_mm: height }, 1000);
      expect(profile.marker_front).toBeNull();
      expect(profile.marker_side).toBeNull();
      expect(profile.session.front_checks.marker).toBe('skipped');
      expect(profile.session.scale_disagreement_pct).toBe(0);
      expect(profile.session.scale_front_mm_px).toBeGreaterThan(0);
      const stature = profile.measurements.find((m) => m.site_code === 'stature')!;
      expect(stature.value_mm).toBe(height);
      for (const row of profile.measurements) {
        expect(row.flag_reasons).toContain('scale_from_height');
        expect(row.confidence_flag).toBe('check');
        expect(row.value_mm).not.toBeNull();
      }
      expect(disagreeingView(session, 50)).toBeNull();
    },
  );
});
