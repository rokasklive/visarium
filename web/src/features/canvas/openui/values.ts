/** What a program does wrong, in words its author can act on: it ends the run. */
export class Wrong extends Error {}

export const show = (v: unknown) => {
  const t = JSON.stringify(v) ?? String(v);
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
};

export const isNumeric = (v: unknown) =>
  typeof v === 'number'
    ? Number.isFinite(v)
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v));

/** A number: one, or text that is exactly one. Anything else is an error, never 0. */
export function numeric(v: unknown, where: string): number {
  if (isNumeric(v)) return Number(v);
  if (Array.isArray(v))
    throw new Wrong(`${where} needs a number, but has a list: use @Each to work on every row`);
  if (v == null || v === '') throw new Wrong(`${where} needs a number, but has an empty value`);
  throw new Wrong(`${show(v)} is not a number (in ${where})`);
}
