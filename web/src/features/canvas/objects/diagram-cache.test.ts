import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedSvg } from './diagram-cache';

function fakeCaches() {
  const m = new Map<string, string>();
  const store = {
    match: async (k: string) => (m.has(k) ? new Response(m.get(k)) : undefined),
    put: async (k: string, r: Response) => void m.set(k, await r.text()),
    keys: async () => [...m.keys()],
    delete: async (k: string) => m.delete(k),
  };
  vi.stubGlobal('caches', { open: async () => store });
  return m;
}

afterEach(() => vi.unstubAllGlobals());

describe('cachedSvg', () => {
  it('draws a source once, again when anything in its key differs, and keeps no failure', async () => {
    const kept = fakeCaches();
    const render = vi.fn(async () => '<svg/>');
    expect(await cachedSvg(['mermaid', 'dark', 'a'], render)).toBe('<svg/>');
    await vi.waitFor(() => expect(kept.size).toBe(1));
    expect(await cachedSvg(['mermaid', 'dark', 'a'], render)).toBe('<svg/>');
    expect(render).toHaveBeenCalledTimes(1);
    await cachedSvg(['mermaid', 'light', 'a'], render);
    expect(render).toHaveBeenCalledTimes(2);

    const broken = vi.fn(async () => {
      throw new Error('parse');
    });
    await expect(cachedSvg(['mermaid', 'dark', 'bad'], broken)).rejects.toThrow('parse');
    await expect(cachedSvg(['mermaid', 'dark', 'bad'], broken)).rejects.toThrow('parse');
    expect(broken).toHaveBeenCalledTimes(2);
  });
});
