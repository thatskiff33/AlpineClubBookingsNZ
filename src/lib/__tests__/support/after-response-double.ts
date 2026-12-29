/**
 * Work a route leaves for after its response (`@/lib/schedule-after-response`),
 * kept so a suite can wait for it: outside a request it starts by itself, and
 * the next step would otherwise race it.
 */
const started: Promise<void>[] = [];

export const afterResponseDouble = () => ({
  scheduleAfterResponse: (task: () => Promise<void>) => {
    started.push(Promise.resolve().then(task));
  },
});

/** Every piece of such work has ended. Its own failure is thrown here. */
export async function afterResponseWorkEnded(): Promise<void> {
  while (started.length > 0) await started.shift();
}
