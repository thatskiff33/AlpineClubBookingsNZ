/**
 * The accessibility fixture (e2e/helpers/accessibility.ts) audits a page with
 * axe. A page can move itself while axe runs: a redirect, a client-side route
 * change, or a page writing its own query once its data loads. Axe then read
 * a document that was partly the page it left, and filing that result under
 * the starting URL reported a false `document-title` on Booking Requests
 * (#5683). `auditSettledUrl` discards an attempt the page moved during and
 * audits the new URL, at most NAVIGATED_DURING_SCAN_RETRIES more times.
 */
import { describe, expect, it } from "vitest";
import {
  auditSettledUrl,
  NAVIGATED_DURING_SCAN_RETRIES,
} from "../../../e2e/helpers/audit-settled-url";
import { describeFailure } from "../../../e2e/helpers/axe-failure-summary";

// A page whose address the test moves from inside the audit, as a page that
// navigates itself does while axe runs.
function fakePage(start: string) {
  let current = start;
  let closed = false;
  return {
    url: () => current,
    isClosed: () => closed,
    moveTo: (url: string) => { current = url; },
    close: () => { closed = true; },
  };
}

describe("auditSettledUrl", () => {
  it("keeps the result of an audit the page stayed still for, auditing once", async () => {
    const page = fakePage("https://club.test/a");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      return "result at a";
    });
    expect(outcome).toEqual({ url: "https://club.test/a", result: "result at a" });
    expect(calls).toBe(1);
  });

  it("discards an audit the page moved during and reports the destination's", async () => {
    const page = fakePage("https://club.test/booking-requests");
    const audited: string[] = [];
    const outcome = await auditSettledUrl(page, async () => {
      audited.push(page.url());
      const result = `result read from ${page.url()}`;
      if (audited.length === 1) page.moveTo("https://club.test/booking-requests?tab=approvals");
      return result;
    });
    expect(audited).toEqual([
      "https://club.test/booking-requests",
      "https://club.test/booking-requests?tab=approvals",
    ]);
    expect(outcome).toEqual({
      url: "https://club.test/booking-requests?tab=approvals",
      result: "result read from https://club.test/booking-requests?tab=approvals",
    });
  });

  it("gives up after the retry bound on a page that keeps moving, naming every URL", async () => {
    expect(NAVIGATED_DURING_SCAN_RETRIES).toBe(3);
    const page = fakePage("https://club.test/0");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      page.moveTo(`https://club.test/${calls}`);
      return "never kept";
    });
    expect(calls).toBe(NAVIGATED_DURING_SCAN_RETRIES + 1);
    const message =
      "page kept navigating during the audit (3 retries): " +
      "https://club.test/0 → https://club.test/1 → https://club.test/2 → https://club.test/3 → https://club.test/4";
    expect(outcome).toEqual({ url: "https://club.test/4", error: message });
    // The fixture files this as an audit error (String(error)) and prints it.
    expect(describeFailure({
      url: "https://club.test/4",
      raisedBy: { trigger: "click", at: null },
      error: String("error" in outcome ? outcome.error : undefined),
    })).toEqual([`https://club.test/4 (audited before click) axe error: ${message}`]);
  });

  it("retries an audit that threw because the page moved", async () => {
    const page = fakePage("https://club.test/a");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      if (calls === 1) {
        page.moveTo("https://club.test/b");
        throw new Error("Execution context was destroyed");
      }
      return "result at b";
    });
    expect(outcome).toEqual({ url: "https://club.test/b", result: "result at b" });
  });

  it("returns the error of an audit that threw on a page that stayed still", async () => {
    const page = fakePage("https://club.test/a");
    const error = new Error("axe crashed");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      throw error;
    });
    expect(outcome).toEqual({ url: "https://club.test/a", error });
    expect(calls).toBe(1);
  });

  it("reports nothing for a page that closed during the audit", async () => {
    const page = fakePage("https://club.test/a");
    const outcome = await auditSettledUrl(page, async () => {
      page.close();
      throw new Error("Target page, context or browser has been closed");
    });
    expect(outcome).toEqual({ closed: true });
  });

  it("keeps a finished audit of a page that closed straight after it", async () => {
    const page = fakePage("https://club.test/popup");
    const outcome = await auditSettledUrl(page, async () => {
      page.close();
      return "serious violation at popup";
    });
    expect(outcome).toEqual({ url: "https://club.test/popup", result: "serious violation at popup" });
  });

  it("reports nothing for a page that moved and then closed", async () => {
    const page = fakePage("https://club.test/a");
    const outcome = await auditSettledUrl(page, async () => {
      page.moveTo("https://club.test/b");
      page.close();
      return "result read across two pages";
    });
    expect(outcome).toEqual({ closed: true });
  });

  it("does not audit again a page that moved off the web", async () => {
    const page = fakePage("https://club.test/a");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      page.moveTo("about:blank");
      return "result read across two pages";
    });
    expect(calls).toBe(1);
    expect(outcome).toEqual({ url: "about:blank", notAuditable: true });
  });

  it("files no error for a page whose last move, on the last attempt, took it off the web", async () => {
    const page = fakePage("https://club.test/0");
    let calls = 0;
    const outcome = await auditSettledUrl(page, async () => {
      calls += 1;
      page.moveTo(calls > NAVIGATED_DURING_SCAN_RETRIES ? "about:blank" : `https://club.test/${calls}`);
      return "never kept";
    });
    expect(calls).toBe(NAVIGATED_DURING_SCAN_RETRIES + 1);
    expect(outcome).toEqual({ url: "about:blank", notAuditable: true });
  });
});
