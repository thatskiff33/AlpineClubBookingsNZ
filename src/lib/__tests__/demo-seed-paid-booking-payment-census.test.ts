import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// ALP-1057: a seeded PAID booking must carry a SUCCEEDED Payment row, or the
// cash-cover reader (INV-PAY-159) reads it as owing on the demo site. Every
// PAID booking in the demo seed is made through `makeBooking`, so the Payment
// write lives there; a direct `status: "PAID"` booking create must write its own.
const source = readFileSync("prisma/demo-seed.ts", "utf8");

function makeBookingBody(): string {
  const start = source.indexOf("async function makeBooking(");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n  // 1. DRAFT", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("demo seed PAID bookings carry a Payment row (ALP-1057)", () => {
  it("makeBooking writes a full-worth SUCCEEDED Payment for a PAID booking", () => {
    const body = makeBookingBody();
    expect(body).toMatch(/if \(status === "PAID"\) \{[\s\S]*createDemoPrimaryPayment\(/);
    expect(body).toMatch(/amountCents: booking\.finalPriceCents/);
    expect(body).toMatch(/status: "SUCCEEDED"/);
  });

  it("every direct PAID booking create is followed by a Payment write", () => {
    const direct = [...source.matchAll(/booking\.create\(\{[\s\S]{0,600}?status: "PAID"/g)];
    for (const m of direct) {
      const after = source.slice(m.index!, m.index! + 4000);
      expect(after).toMatch(/createDemoPrimaryPayment\(|payment\.create\(/);
    }
  });
});
