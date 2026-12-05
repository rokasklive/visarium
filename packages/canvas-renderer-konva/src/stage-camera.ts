/**
 * Camera → Konva stage attributes.
 *
 * The stage is moved, not the items. One transform on the stage costs nothing;
 * repositioning every node would cost everything.
 */

import type { Camera, ViewportSize } from '@visarium/canvas-core';

export interface StageAttrs {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
}

/**
 * The stage sits on whole screen pixels. What is drawn snapped to them (group
 * labels, in a pixel font) would otherwise slide a fraction of a pixel against
 * everything else with every pan. DOM overlays place themselves from the
 * camera, unrounded: at most half a pixel apart, which cannot be seen.
 */
export function toStageAttrs(camera: Camera, size: ViewportSize): StageAttrs {
  return {
    x: Math.round(size.width / 2 - camera.x * camera.zoom),
    y: Math.round(size.height / 2 - camera.y * camera.zoom),
    scaleX: camera.zoom,
    scaleY: camera.zoom,
  };
}
