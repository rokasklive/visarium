/**
 * Rendered diagram SVGs, kept between visits in Cache Storage.
 *
 * Mermaid and PlantUML need the page's DOM to lay out text, so they cannot run
 * in a worker; a board of 50 diagrams spends about 2 s of the main thread
 * drawing them. The drawing depends only on the source, the palette and the
 * engines, so a board opened again takes its drawings from here.
 *
 * The build stamp is in the key: a new build (new engines) draws afresh.
 */

declare const __VISARIUM_BUILD__: string;

const NAME = 'visarium-diagrams';
/** Oldest entries go past this many; a few MB at most. */
const MAX_ENTRIES = 500;

async function keyOf(parts: readonly string[]): Promise<string> {
  const build = typeof __VISARIUM_BUILD__ === 'string' ? __VISARIUM_BUILD__ : '';
  const bytes = new TextEncoder().encode([build, ...parts].join('\u0000'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `/diagram-cache/${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The SVG for `parts` (language, palette, source), from the cache or from
 * `render`. A failed render is not kept, nor is anything where Cache Storage
 * is missing (an insecure origin) or refuses.
 */
export async function cachedSvg(
  parts: readonly string[],
  render: () => Promise<string>,
): Promise<string> {
  const store = await open();
  if (!store) return render();
  const key = await keyOf(parts);
  const hit = await store.match(key).catch(() => undefined);
  if (hit) return hit.text();
  const svg = await render();
  void keep(store, key, svg);
  return svg;
}

async function open(): Promise<Cache | undefined> {
  if (typeof caches === 'undefined' || !globalThis.crypto?.subtle) return undefined;
  return caches.open(NAME).catch(() => undefined);
}

async function keep(store: Cache, key: string, svg: string): Promise<void> {
  try {
    await store.put(key, new Response(svg, { headers: { 'content-type': 'image/svg+xml' } }));
    // ponytail: a count, not an LRU; keys() lists in insertion order.
    const keys = await store.keys();
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) await store.delete(k);
  } catch {
    // Full or refused: the drawing is simply drawn again next time.
  }
}
