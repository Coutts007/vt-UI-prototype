// The tailor keys in measurements taken with a tape (D58). Stored as the client's newest profile.
import React, { useState } from 'react';
import { apiClient } from '../../api/instance';
import { Button } from '../../components/ui/Button';
import { Checkbox } from '../../components/ui/forms';
import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/en';
import { SITES, Texts, Unit, convert, emptyTexts, entryError, valuesOf } from '../manualValues';
import { hintClass, inputClass, labelClass } from './common';
import { useTailorText } from './tailorText';

const ERROR = { height: 'enterHeightNeeded', range: 'enterRange' } as const;

export const ManualEntryForm: React.FC<{
  clientId: string;
  unit: Unit;
  onSaved: (profileId: string) => void;
  onCancel: () => void;
}> = ({ clientId, unit: startUnit, onSaved, onCancel }) => {
  const tx = useTailorText();
  const { t } = useI18n();
  const [unit, setUnit] = useState<Unit>(startUnit);
  const [texts, setTexts] = useState<Texts>(emptyTexts);
  const [agreed, setAgreed] = useState(false);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // One id per form, so a retry after a lost reply stores nothing twice.
  const [profileId] = useState(() => crypto.randomUUID());
  const errors = Object.fromEntries(
    SITES.map((site) => [site, entryError(site, texts[site], unit)]),
  );
  const valid = agreed && SITES.every((site) => !errors[site]);

  const save = async () => {
    setTried(true);
    if (!valid) return;
    setBusy(true);
    setFailed(false);
    try {
      const reply = await apiClient.post('/clients/{client_id}/profiles/manual', {
        path: { client_id: clientId },
        body: { profile_id: profileId, values: valuesOf(texts, unit), consent_confirmed: true },
      });
      onSaved(reply.profile_id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <p className={hintClass}>{tx('enterIntro')}</p>
      <div role="radiogroup" aria-label={tx('enterUnit')} className="flex gap-2">
        {(['cm', 'in'] as const).map((option) => (
          <Button
            key={option}
            size="sm"
            role="radio"
            aria-checked={unit === option}
            variant={unit === option ? 'primary' : 'outline'}
            onClick={() => {
              if (option === unit) return;
              setTexts((now) => convert(now, unit, option));
              setUnit(option);
            }}
          >
            {option}
          </Button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {SITES.map((site) => {
          const error = tried && errors[site] ? tx(ERROR[errors[site]!]) : null;
          return (
            <div key={site}>
              <label htmlFor={`enter-${site}`} className={labelClass}>
                {t(`site_${site}` as TranslationKey)} ({unit})
              </label>
              <input
                id={`enter-${site}`}
                inputMode="decimal"
                autoComplete="off"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `enter-${site}-error` : undefined}
                value={texts[site]}
                onChange={(event) => setTexts((now) => ({ ...now, [site]: event.target.value }))}
                className={inputClass}
              />
              {error && (
                <p id={`enter-${site}-error`} role="alert" className="text-sm text-rose-800">
                  {error}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <Checkbox label={tx('enterConsent')} checked={agreed} onChange={setAgreed} />
      {tried && !agreed && (
        <p role="alert" className="text-sm text-rose-800">
          {tx('enterConsentNeeded')}
        </p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-rose-800">
          {tx('saveFailed')}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" loading={busy}>
          {tx('enterSave')}
        </Button>
        <Button variant="outline" onClick={onCancel}>
          {tx('cancel')}
        </Button>
      </div>
    </form>
  );
};
