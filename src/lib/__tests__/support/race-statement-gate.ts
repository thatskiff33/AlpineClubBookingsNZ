/**
 * ALP-1248: stop a real-PostgreSQL race between two STATEMENTS of one Prisma
 * call. A held row (`holdRow` in the suites) queues a writer behind a lock; it
 * cannot stop one between the plain reads a non-atomic `upsert` is made of.
 * This wraps the driver every Prisma statement goes through, so a case can hold
 * a chosen statement before it is sent, or its answer after it has run.
 *
 * Test support only.
 */
import { Client } from "pg";

type Statement = { text: string; values: readonly unknown[]; pid: number };
export type StatementGate = {
  /** The backend that ran the held statement, once it is held. */
  reached: Promise<number>;
  release: () => void;
  /** Settles once the released statement has answered, or failed. */
  finished: Promise<void>;
};
type Pending = { when: "before" | "after"; matches: (statement: Statement) => boolean; hold: (pid: number) => Promise<void>; finish: () => void };

/** Gate statements until the returned `restore` runs, which also releases every gate. */
export function gateStatements(): { hold: (when: Pending["when"], matches: Pending["matches"]) => StatementGate; restore: () => void } {
  const prototype = Client.prototype as unknown as { query: (this: { processID: number }, ...args: unknown[]) => unknown };
  const original = prototype.query;
  let pending: Pending[] = [];
  const releases: Array<() => void> = [];

  prototype.query = function (...args) {
    const [config, given] = args as [{ text?: string; values?: unknown[] } | string, unknown];
    const text = typeof config === "string" ? config : (config?.text ?? "");
    const values = Array.isArray(given) ? given : typeof config === "string" ? [] : (config?.values ?? []);
    const pid = this.processID;
    // Each gate holds the first statement it matches, and only that one.
    const gate = pending.find((candidate) => candidate.matches({ text, values, pid }));
    if (!gate) return original.apply(this, args);
    pending = pending.filter((candidate) => candidate !== gate);
    return (async () => {
      if (gate.when === "before") await gate.hold(pid);
      try {
        return await original.apply(this, args);
      } finally {
        if (gate.when === "after") await gate.hold(pid);
        gate.finish();
      }
    })();
  };

  return {
    hold(when, matches) {
      let reach!: (pid: number) => void;
      const reached = new Promise<number>((resolve) => (reach = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      pending.push({ when, matches, hold: (pid) => (reach(pid), released), finish });
      releases.push(release);
      return { reached, release, finished };
    },
    restore() {
      prototype.query = original;
      for (const release of releases) release();
    },
  };
}
