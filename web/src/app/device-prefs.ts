/**
 * On/off preferences kept on this device (localStorage), shared live: a change
 * made in one place — a key on the board, a checkbox in Settings — reaches
 * every component reading the same preference without a reload.
 */
import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();

function read(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === 'on';
  } catch {
    return fallback;
  }
}

/** Sets a preference and tells every reader. */
export function setDevicePref(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? 'on' : 'off');
  } catch {
    // Storage refused (private window): readers still hear it until reload.
    memory.set(key, on);
  }
  for (const l of listeners) l();
}

/** Values kept only in memory when storage refuses them. */
const memory = new Map<string, boolean>();

export function getDevicePref(key: string, fallback: boolean): boolean {
  return memory.get(key) ?? read(key, fallback);
}

export function useDevicePref(key: string, fallback: boolean): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => getDevicePref(key, fallback),
    () => fallback,
  );
  return [on, (next) => setDevicePref(key, next)];
}
