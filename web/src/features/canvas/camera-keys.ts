/**
 * How the board is moved around by wheel and keys (canvas/camera-navigation).
 */

/** The device preference that makes a plain scroll zoom, for mouse users. Off by default. */
export const WHEEL_ZOOMS_KEY = 'visarium.wheelZooms';

/** One press of `+` or `-`. */
export const ZOOM_STEP = 1.25;

/** Screen pixels a wheel event moves, whatever unit it reports in. */
export function wheelPixels(
  event: { deltaX: number; deltaY: number; deltaMode: number },
  pageHeight: number,
): { dx: number; dy: number } {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1;
  return { dx: event.deltaX * unit, dy: event.deltaY * unit };
}
