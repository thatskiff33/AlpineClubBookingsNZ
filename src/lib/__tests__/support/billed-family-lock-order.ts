import type { Mock } from "vitest";

/**
 * When a mocked transaction ran `lockBilledFamilyGroups` (ALP-1253), as a mock
 * invocation order to compare with the caller's first `Member` write. Fails
 * when it never ran. Test support only.
 */
export function billedFamilyLockOrder(executeRaw: Mock): number {
  const index = executeRaw.mock.calls.findIndex(([strings]) =>
    Array.isArray(strings) && strings.join("?").includes("FOR NO KEY UPDATE OF family"));
  if (index < 0) throw new Error("the billed families' rows were never locked");
  return executeRaw.mock.invocationCallOrder[index]!;
}
