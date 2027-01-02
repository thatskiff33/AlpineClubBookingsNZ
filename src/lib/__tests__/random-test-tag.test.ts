import { beforeEach, describe, expect, it, vi } from "vitest";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { randomTestTag } from "./support/random-test-tag";

const uuid = vi.hoisted(() => ({ next: "" }));
vi.mock("node:crypto", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("node:crypto")), randomUUID: () => uuid.next }));

describe("randomTestTag", () => {
  beforeEach(() => { uuid.next = "12345678-1234-4234-8234-123456789012"; });

  it("MUTATION (the letter): an id whose random part is all digits is not blanked as a phone number", () => {
    // Without the letter it is, which is how `joining-fee-ledger.realdb.test.ts` turned main red.
    expect(redactSensitiveText(`race-1394-${uuid.next.slice(0, 8)}-m2`)).not.toContain("12345678");
    expect(redactSensitiveText(`race-1394-${randomTestTag()}-m2`)).toBe("race-1394-x12345678-m2");
  });

  it("differs when the UUID does", () => {
    const first = randomTestTag();
    uuid.next = "abcdef01-1234-4234-8234-123456789012";
    expect(randomTestTag()).not.toBe(first);
  });
});
