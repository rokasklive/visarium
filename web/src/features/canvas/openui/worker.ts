import { checkProgram, evaluateProgram, failed } from './evaluate';

export type Ask = { id: number; source: string; inputs?: Record<string, unknown> };

/** With inputs, a run; without, what is wrong with the program whatever they are. */
self.onmessage = (e: MessageEvent<Ask>) => {
  const { id, source, inputs } = e.data;
  const result = (() => {
    try {
      return inputs ? evaluateProgram(source, inputs) : failed(...checkProgram(source));
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  })();
  self.postMessage({ id, result });
};
// Loaded: the deadline counts from here.
self.postMessage({ id: 0 });
