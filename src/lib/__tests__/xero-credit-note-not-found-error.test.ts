import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import { XeroCreditNoteNotFoundError } from "@/lib/xero-inbound/credit-note";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

describe("XeroCreditNoteNotFoundError (#5233)", () => {
  it("keeps Xero's 404 as the failure's status code, so the inbound failure still records a refusal", () => {
    const error = new XeroCreditNoteNotFoundError("note", { response: { statusCode: 404 } });
    expect(getXeroErrorStatusCode(error)).toBe(404);
    expect(xeroSyncErrorFields(error).lastErrorCode).toBe("404");
  });
  it("names no status for an empty answer, as before", () => {
    expect(getXeroErrorStatusCode(new XeroCreditNoteNotFoundError("note"))).toBeUndefined();
  });
});
