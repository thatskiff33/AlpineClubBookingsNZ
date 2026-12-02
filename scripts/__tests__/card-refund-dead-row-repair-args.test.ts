/**
 * #5268 review: the repair command's flags. A flag that takes a value never
 * takes the next flag as it, so `--note --apply` is refused rather than run as
 * a dry run with "--apply" kept as the note.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/prisma", () => ({ prisma: { $disconnect: vi.fn() } }));
vi.mock("../../src/lib/card-refund-dead-row-repair", () => ({ givenUpCardRefundsOfBooking: vi.fn(), repairDeadCardRefund: vi.fn() }));

import { parseCardRefundRepairArgs } from "../card-refund-dead-row-repair";

describe("parseCardRefundRepairArgs", () => {
  it("reads no flags as procedure C's dry run", () => {
    expect(parseCardRefundRepairArgs([])).toEqual({
      bookingId: null,
      operationId: null,
      procedure: "C",
      apply: false,
      actorMemberId: null,
      note: null,
      acknowledgeOtherRefundsCents: null,
      help: false,
    });
  });

  it("reads an apply with its actor, note and acknowledgement", () => {
    expect(
      parseCardRefundRepairArgs(["--operation", "op_1", "--procedure", "a", "--apply", "--actor", "m_1", "--note", "Checked", "--acknowledge-other-refunds", "2000"]),
    ).toMatchObject({ operationId: "op_1", procedure: "A", apply: true, actorMemberId: "m_1", note: "Checked", acknowledgeOtherRefundsCents: 2_000 });
  });

  it("review item 3: the acknowledgement takes the share in whole cents, never a bare yes", () => {
    expect(parseCardRefundRepairArgs(["--acknowledge-other-refunds", "0"])).toMatchObject({ acknowledgeOtherRefundsCents: 0 });
    expect(() => parseCardRefundRepairArgs(["--operation", "op_1", "--acknowledge-other-refunds"])).toThrow("--acknowledge-other-refunds needs");
    expect(() => parseCardRefundRepairArgs(["--acknowledge-other-refunds", "--apply"])).toThrow("--acknowledge-other-refunds needs");
    for (const value of ["20.00", "-5", "yes", "1e3"]) {
      expect(() => parseCardRefundRepairArgs(["--acknowledge-other-refunds", value])).toThrow("whole number of cents");
    }
  });

  it.each([
    ["--note", ["--operation", "op_1", "--procedure", "A", "--note", "--apply"]],
    ["--operation", ["--operation", "--procedure", "A"]],
    ["--actor", ["--operation", "op_1", "--actor", "--note", "why"]],
    ["--booking", ["--booking", "--apply"]],
    ["--procedure", ["--operation", "op_1", "--procedure", "--apply"]],
    ["--acknowledge-other-refunds", ["--operation", "op_1", "--acknowledge-other-refunds", "--apply"]],
  ])("refuses %s followed by another flag instead of a value", (flag, argv) => {
    expect(() => parseCardRefundRepairArgs(argv)).toThrow(`${flag} needs`);
  });

  it("refuses a flag with no value at the end, or an empty one", () => {
    expect(() => parseCardRefundRepairArgs(["--operation", "op_1", "--note"])).toThrow("--note needs");
    expect(() => parseCardRefundRepairArgs(["--operation", "op_1", "--note", "  "])).toThrow("--note needs");
  });

  it("refuses an unknown argument", () => {
    expect(() => parseCardRefundRepairArgs(["--force"])).toThrow("Unknown argument: --force");
  });
});
