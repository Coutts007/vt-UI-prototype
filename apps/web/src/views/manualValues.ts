// Typing measurements in by hand (D58), shared by the client's screen and the tailor's form.
export const SITES = [
  'stature',
  'shoulder',
  'chest',
  'waist',
  'hip',
  'sleeve',
  'outleg',
  'inleg',
  'neck',
] as const;
export type Site = (typeof SITES)[number];
export type Unit = 'cm' | 'in';
export type Texts = Record<Site, string>;
const MM_PER = { cm: 10, in: 25.4 } as const;
// The contract's limits: height 1200 to 2200 mm, every other site 100 to 3000 mm.
const LIMITS = { stature: [1200, 2200], other: [100, 3000] } as const;

export const emptyTexts = (): Texts => Object.fromEntries(SITES.map((site) => [site, ''])) as Texts;

export function toMm(text: string, unit: Unit): number | null {
  const value = Number(text.trim().replace(',', '.'));
  return text.trim() && Number.isFinite(value) ? Math.round(value * MM_PER[unit]) : null;
}

export const show = (mm: number, unit: Unit) => String(Math.round((mm / MM_PER[unit]) * 10) / 10);

/** What is wrong with one field, or null. Only height must be filled. */
export function entryError(site: Site, text: string, unit: Unit): 'height' | 'range' | null {
  if (!text.trim()) return site === 'stature' ? 'height' : null;
  const mm = toMm(text, unit);
  const [low, high] = LIMITS[site === 'stature' ? 'stature' : 'other'];
  return mm === null || mm < low || mm > high ? 'range' : null;
}

/** Converts what is typed, so switching the unit does not lose the numbers. */
export function convert(texts: Texts, from: Unit, to: Unit): Texts {
  return Object.fromEntries(
    SITES.map((site) => {
      const mm = toMm(texts[site], from);
      return [site, mm === null ? texts[site] : show(mm, to)];
    }),
  ) as Texts;
}

export const valuesOf = (texts: Texts, unit: Unit) =>
  SITES.map((site) => ({ site_code: site, value_mm: toMm(texts[site], unit) }));
