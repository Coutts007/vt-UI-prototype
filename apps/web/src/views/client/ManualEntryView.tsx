// "I already have my measurements" (D58): the client keys in what they have instead of the camera.
// Loaded only when chosen, so it is outside the camera flow's budget (its own line in budget.mjs).
import React, { useEffect, useState } from 'react';
import { captureSession } from '../../capture/session';
import { Button } from '../../components/ui/Button';
import { ProgressSteps } from '../../components/ui/data';
import { Field } from '../../components/ui/forms';
import { EnteredPayload, vtStorage } from '../../db/storage';
import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/en';
import { useManualText } from './manualText';
import { SITES, Texts, Unit, convert, emptyTexts, entryError, show, toMm } from '../manualValues';

const ERROR = { height: 'manualHeightNeeded', range: 'manualRange' } as const;

export const ManualEntryView: React.FC<{ onNavigate: (path: string) => void }> = ({
  onNavigate,
}) => {
  const { t } = useI18n();
  const mt = useManualText();
  const [unit, setUnit] = useState<Unit>('cm');
  const [texts, setTexts] = useState<Texts>(emptyTexts);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void vtStorage.loadDraft().then((draft) => {
      if (!draft.client_code) return onNavigate('/start');
      if (!draft.consent) return onNavigate('/consent');
      if (draft.height_mm) setTexts((now) => ({ ...now, stature: show(draft.height_mm!, 'cm') }));
    });
    // Only on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const errors = Object.fromEntries(
    SITES.map((site) => [site, entryError(site, texts[site], unit)]),
  );
  const valid = SITES.every((site) => !errors[site]);

  const changeUnit = (next: Unit) => {
    if (next === unit) return;
    setTexts((now) => convert(now, unit, next));
    setUnit(next);
  };

  const save = async () => {
    setTried(true);
    if (!valid) return;
    setSaving(true);
    setFailed(false);
    try {
      const draft = await vtStorage.loadDraft();
      if (!draft.client_code || !draft.consent) return onNavigate('/start');
      const stature = toMm(texts.stature, unit)!;
      const profile: EnteredPayload & { sync_status: 'pending' } = {
        entered: true,
        status: 'final',
        profile_id: crypto.randomUUID(),
        client_code: draft.client_code,
        version: await vtStorage.nextVersion(draft.client_code),
        captured_at: new Date().toISOString(),
        covariates: {
          height_mm_entered: stature,
          sex: draft.sex ?? 'unspecified',
          clothing_fit: draft.clothing_fit ?? 'fitted',
          code_verified: !!draft.code_verified,
        },
        consent: draft.consent,
        // The flags shown here match what the server stores (D58): typed in, or not entered.
        measurements: SITES.map((site) => {
          const mm = toMm(texts[site], unit);
          return {
            site_code: site,
            value_mm: mm,
            method: 'manual' as const,
            confidence_flag: mm === null ? ('fail' as const) : ('check' as const),
            flag_reasons: [mm === null ? ('not_entered' as const) : ('self_reported' as const)],
          };
        }),
        sync_status: 'pending',
      };
      // Written before "Saved" is shown (NFR-08).
      await vtStorage.saveProfile(profile);
      captureSession.savedProfileId = profile.profile_id;
      const { syncNow } = await import('../../db/sync');
      void syncNow();
      onNavigate('/saved');
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-xl mx-auto px-4 py-6 flex flex-col gap-5">
      <ProgressSteps current={2} />
      <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">{mt('manualTitle')}</h1>
      <p className="text-sm text-[var(--vt-ink-muted)]">{mt('manualIntro')}</p>
      <div role="radiogroup" aria-label={mt('manualUnit')} className="flex gap-2">
        {(['cm', 'in'] as const).map((option) => (
          <Button
            key={option}
            role="radio"
            aria-checked={unit === option}
            variant={unit === option ? 'primary' : 'outline'}
            onClick={() => changeUnit(option)}
          >
            {mt(option === 'cm' ? 'manualCm' : 'manualIn')}
          </Button>
        ))}
      </div>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {SITES.map((site) => (
          <Field
            key={site}
            label={`${t(`site_${site}` as TranslationKey)} (${unit})`}
            error={tried && errors[site] ? mt(ERROR[errors[site]!]) : undefined}
          >
            {(field) => (
              <input
                {...field}
                inputMode="decimal"
                autoComplete="off"
                value={texts[site]}
                onChange={(event) => setTexts((now) => ({ ...now, [site]: event.target.value }))}
                className="w-full min-h-12 rounded-lg border border-[#8A8176] bg-[var(--vt-paper)] px-3"
              />
            )}
          </Field>
        ))}
        {failed && (
          <p role="alert" className="text-sm font-medium text-[var(--vt-fail)]">
            {mt('manualSaveFailed')}
          </p>
        )}
        <Button type="submit" size="xl" disabled={saving} className="w-full">
          {mt('manualSave')}
        </Button>
      </form>
      <Button variant="text" onClick={() => onNavigate('/check')} className="w-full">
        {mt('manualUseCamera')}
      </Button>
    </div>
  );
};
