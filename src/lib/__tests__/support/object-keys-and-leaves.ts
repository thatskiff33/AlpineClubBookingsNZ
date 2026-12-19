/**
 * Every key and every leaf value of a JSON-shaped value, at any depth: for a
 * test that a projection drops a field wherever it sits and whatever it is
 * renamed to (ALP-1010: the kept-credit absence tests).
 */
export function objectKeysAndLeaves(value: unknown): { keys: string[]; leaves: unknown[] } {
  const keys: string[] = [];
  const leaves: unknown[] = [];
  const walk = (inner: unknown): void => {
    if (Array.isArray(inner)) {
      inner.forEach(walk);
      return;
    }
    if (inner && typeof inner === "object" && !(inner instanceof Date)) {
      for (const [key, child] of Object.entries(inner)) {
        keys.push(key);
        walk(child);
      }
      return;
    }
    leaves.push(inner);
  };
  walk(value);
  return { keys, leaves };
}
