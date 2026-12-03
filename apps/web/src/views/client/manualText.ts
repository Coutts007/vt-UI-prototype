// The words of the manual entry screen (D58), in its own lazy chunk with the screen.
import { useI18n } from '../../i18n';

export const manualEn = {
  manualTitle: 'Enter your measurements',
  manualIntro:
    'Type the measurements you have. Height is needed; leave any others blank. Your tailor will see that you typed them in.',
  manualUnit: 'Unit',
  manualCm: 'Centimetres',
  manualIn: 'Inches',
  manualHeightNeeded: 'Height is needed, from 120 to 220 cm.',
  manualRange: 'This number is out of range. Check it, or leave it blank.',
  manualSave: 'Save my measurements',
  manualSaveFailed: 'Your measurements were not saved. Try again.',
  manualUseCamera: 'Measure with the camera instead',
};

export type ManualKey = keyof typeof manualEn;

export const manualSw: Record<ManualKey, string> = {
  manualTitle: 'Weka vipimo vyako',
  manualIntro:
    'Andika vipimo ulivyo navyo. Urefu unahitajika; acha vingine wazi. Fundi wako ataona kwamba uliviandika mwenyewe.',
  manualUnit: 'Kipimo',
  manualCm: 'Sentimita',
  manualIn: 'Inchi',
  manualHeightNeeded: 'Urefu unahitajika, kuanzia sm 120 hadi 220.',
  manualRange: 'Nambari hii iko nje ya kiwango. Iangalie, au iache wazi.',
  manualSave: 'Hifadhi vipimo vyangu',
  manualSaveFailed: 'Vipimo vyako havikuhifadhiwa. Jaribu tena.',
  manualUseCamera: 'Pima kwa kamera badala yake',
};

export const useManualText = () => {
  const { locale } = useI18n();
  return (key: ManualKey) => (locale === 'sw' ? manualSw : manualEn)[key];
};
