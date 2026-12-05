/**
 * The width a new text card starts at (canvas/text-fit): the narrowest of a few
 * widths at which it is no taller than {@link FIT_RATIO} times its width, so a
 * long paste makes a wide card, not a 4,000-unit strip. {@link FIT_WIDTHS}' last
 * is the cap: wider than about 75 characters a line reads badly, so text past
 * that grows tall.
 *
 * Applied once, when the card is made. After that its width is the author's.
 * The server picks an agent's card the same way: keep these constants equal to
 * `server/src/agent/place.rs` (`FIT_WIDTHS`, `FIT_RATIO`, `FIT_PAD`).
 */

export const FIT_WIDTHS = [320, 400, 480, 560, 640] as const;
export const FIT_RATIO = 1.25;
/** Height that does not shrink as the card widens: its padding and margins. */
export const FIT_PAD = 40;
/**
 * A text card drawn taller than this (at text scale 1) is folded: drawn this
 * tall, with the rest shown when it is selected (canvas/text-fit). Its stored
 * height is the folded one, so placement and collision see the card as drawn.
 */
export const FOLD_HEIGHT = 800;

/**
 * The fitted size of a card laid out `height` tall at `width`. Wrapped text
 * keeps its area, so the height at another width is modelled, not measured;
 * the caller lays the card out again at the new width for its true height.
 * Returns the width unchanged when the card already fits, or is already wider.
 */
export function fitTextWidth(width: number, height: number): { width: number; height: number } {
  const text = Math.max(0, height - FIT_PAD) * width;
  const at = (w: number) => text / w + FIT_PAD;
  if (height <= FIT_RATIO * width) return { width, height };
  const fitted =
    FIT_WIDTHS.find((w) => w >= width && at(w) <= FIT_RATIO * w) ??
    Math.max(width, FIT_WIDTHS[FIT_WIDTHS.length - 1] as number);
  return { width: fitted, height: at(fitted) };
}
