import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/** A worker that loads when told to, and answers unless the program is `endless`. */
class FakeWorker extends EventTarget {
  static made: FakeWorker[] = [];
  ended = false;
  constructor() {
    super();
    FakeWorker.made.push(this);
  }
  load() {
    this.dispatchEvent(new MessageEvent('message', { data: { id: 0 } }));
  }
  postMessage({ id, source }: { id: number; source: string }) {
    if (source === 'endless') return;
    const result = { html: '', outputs: { by: source }, tasks: [], errors: [] };
    this.dispatchEvent(new MessageEvent('message', { data: { id, result } }));
  }
  terminate() {
    this.ended = true;
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  FakeWorker.made = [];
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const worker = (i: number) => {
  const w = FakeWorker.made[i];
  if (!w) throw new Error(`no worker ${i}`);
  return w;
};

test('a first program does not pay for its worker to load', async () => {
  const { runProgram } = await import('./run');
  const first = runProgram('a', {});
  await vi.advanceTimersByTimeAsync(5000);
  worker(0).load();
  expect((await first).outputs).toEqual({ by: 'a' });
});

test('an endless program ends at its second, and the next runs in a worker warmed for it', async () => {
  const { runProgram, warm } = await import('./run');
  warm();
  worker(0).load();
  const endless = runProgram('endless', {});
  const next = runProgram('b', {});
  await vi.advanceTimersByTimeAsync(999);
  expect(worker(0).ended).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await endless).errors).toEqual(['it did not finish within a second']);
  expect(worker(0).ended).toBe(true);
  worker(1).load();
  expect((await next).outputs).toEqual({ by: 'b' });
  expect(FakeWorker.made).toHaveLength(2);
});

test('a worker that never loads is an error, and is tried again', async () => {
  const { runProgram } = await import('./run');
  const first = runProgram('a', {});
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await first).errors).toEqual(['the app runtime did not load']);
  const second = runProgram('a', {});
  await vi.advanceTimersByTimeAsync(0);
  worker(1).load();
  expect((await second).outputs).toEqual({ by: 'a' });
});
