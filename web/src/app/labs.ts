import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Labs } from '@visarium/api-client';

/**
 * Experiments a person turns on (Settings → Labs). Off by default, kept on the
 * account so every browser and the person's agents see the same switch.
 *
 * Canvas apps (ADR-0034, ADR-0035): interactive app items run in a sandbox.
 */

const labsKey = ['labs'] as const;
/** Where the switch lived before it moved to the account. */
const OLD_KEY = 'visarium.labs.canvasApps';

async function readLabs(): Promise<Labs> {
  const { data, response } = await api.GET('/api/accounts/me/labs');
  if (!data) throw new Error(`could not read Labs: ${response.status}`);
  // ponytail: one-time move of the old per-browser switch; drop a release after this ships.
  let wasOn = false;
  try {
    wasOn = localStorage.getItem(OLD_KEY) === 'on';
    localStorage.removeItem(OLD_KEY);
  } catch {
    // Storage refused: nothing to move.
  }
  return wasOn && !data.canvasApps ? writeLabs({ canvasApps: true }) : data;
}

async function writeLabs(body: Labs): Promise<Labs> {
  const { data, response } = await api.PATCH('/api/accounts/me/labs', { body });
  if (!data) throw new Error(`could not save Labs: ${response.status}`);
  return data;
}

/** Whether Canvas apps is on for this account, and a way to turn it on or off. */
export function useCanvasApps(): [boolean, (on: boolean) => void] {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: labsKey, queryFn: readLabs });
  const save = useMutation({
    mutationFn: writeLabs,
    onMutate: (next) => queryClient.setQueryData(labsKey, next),
    onSettled: () => queryClient.invalidateQueries({ queryKey: labsKey }),
  });
  return [data?.canvasApps ?? false, (on) => save.mutate({ canvasApps: on })];
}
