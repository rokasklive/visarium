/** Evaluates programs in a worker with a deadline; one that overruns is ended with its worker. */
import type { Result } from './evaluate';
import type { Ask } from './worker';

const MS = 1000;
/** For a worker to load its code. Not part of any program's second. */
const BOOT_MS = 20_000;

interface Booted {
  worker: Worker;
  ready: Promise<boolean>;
}
let current: Booted | undefined;
let next = 1;
let tail: Promise<unknown> = Promise.resolve();

/** Starts the worker, so that a board's first program does not wait for it. */
export function warm(): Booted {
  if (current) return current;
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const ready = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), BOOT_MS);
    const settle = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    worker.addEventListener('message', () => settle(true), { once: true });
    worker.addEventListener('error', () => settle(false), { once: true });
  });
  current = { worker, ready };
  return current;
}

async function once(ask: Omit<Ask, 'id'>): Promise<Result> {
  const b = warm();
  const end = () => {
    b.worker.terminate();
    if (current === b) current = undefined;
  };
  const stop = (why: string): Result => ({ html: '', outputs: {}, tasks: [], errors: [why] });
  if (!(await b.ready)) {
    end();
    return stop('the app runtime did not load');
  }
  const id = next++;
  return new Promise<Result>((resolve) => {
    const listening = new AbortController();
    const done = (r: Result, kill = false) => {
      clearTimeout(timer);
      listening.abort();
      if (kill) {
        end();
        warm();
      }
      resolve(r);
    };
    const timer = setTimeout(() => done(stop('it did not finish within a second'), true), MS);
    const { signal } = listening;
    b.worker.addEventListener('error', () => done(stop('it could not be evaluated'), true), {
      signal,
    });
    b.worker.addEventListener(
      'message',
      (e: MessageEvent<{ id: number; result: Result }>) => {
        if (e.data.id === id) done(e.data.result);
      },
      { signal },
    );
    b.worker.postMessage({ ...ask, id } satisfies Ask);
  });
}

// ponytail: one worker, one program at a time; a pool if a board of many apps queues noticeably.
function queue(ask: Omit<Ask, 'id'>): Promise<Result> {
  const r = tail.then(() => once(ask));
  tail = r;
  return r;
}

export const runProgram = (source: string, inputs: Record<string, unknown>) =>
  queue({ source, inputs });

/** What is wrong with a program, whatever its inputs. */
export const checkSource = (source: string) => queue({ source }).then((r) => r.errors);
