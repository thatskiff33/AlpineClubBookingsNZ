/**
 * MATCHING A LIVE PATHNAME TO A REGISTERED ROUTE (AID-7, #2378).
 *
 * The security property this file protects is stated in `registry.ts`: "The client
 * picks the ID; the SERVER picks the KIND — which is why a member id sent on a booking
 * route can only ever fail to find a booking, never read a member." The matcher is what
 * keeps that true once a browser is involved, so the cases below are the ways a
 * too-generous match would hand a client the choice of record kind.
 */

import { describe, expect, it } from "vitest";

import { matchDiagnosticsPageRoute, selectDiagnosticsQuestionRecord } from "../match";
import { DIAGNOSTICS_PAGE_CONTEXT_ROUTES } from "../registry";

/** A registered route that takes a record, discovered rather than hard-coded. */
const recordRoute = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.find(
  (route) => route.recordKind !== null && route.pathname.includes("["),
);
/** A registered route that takes none. */
const staticRoute = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.find(
  (route) => route.recordKind === null && !route.pathname.includes("["),
);

describe("the registry offers both shapes, so the cases below are not vacuous", () => {
  it("has at least one record route and one static route", () => {
    expect(recordRoute).toBeDefined();
    expect(staticRoute).toBeDefined();
  });
});

describe("matching is exact (#2378)", () => {
  it("matches a static route and reports no record", () => {
    const matched = matchDiagnosticsPageRoute(staticRoute!.pathname);
    expect(matched?.route.key).toBe(staticRoute!.key);
    expect(matched?.recordId).toBeUndefined();
  });

  it("fills the dynamic segment with the id and picks the SERVER's kind", () => {
    const live = recordRoute!.pathname.replace(/\[[^\]]+\]/, "clx0123456789abcdefgh");
    const matched = matchDiagnosticsPageRoute(live);
    expect(matched?.route.key).toBe(recordRoute!.key);
    expect(matched?.recordId).toBe("clx0123456789abcdefgh");
    // The kind came from the registry row, not from anything in the URL.
    expect(matched?.route.recordKind).toBe(recordRoute!.recordKind);
  });

  it("refuses a PREFIX rather than inheriting a parent route's context", () => {
    // `getDiagnosticsPageContextRoute` refuses prefix matching because "every one of
    // those is a way for an unlisted page to acquire a context it was never reviewed
    // for". A deeper path must not match its parent.
    expect(
      matchDiagnosticsPageRoute(`${staticRoute!.pathname}/something/else`),
    ).toBeNull();
  });

  it("never resolves an EMPTY dynamic segment into a record", () => {
    // `/admin/members/[id]` with the id removed is `/admin/members/`, which is the
    // members LIST — and matching it there is correct. What must never happen is the
    // detail route matching with an empty or invented id, because that id would seed
    // the consent ledger. So the assertion is about the record, not about null.
    const live = recordRoute!.pathname.replace(/\[[^\]]+\]/, "");
    const matched = matchDiagnosticsPageRoute(live);
    expect(matched?.route.key).not.toBe(recordRoute!.key);
    expect(matched?.recordId).toBeUndefined();
  });

  it("refuses an unregistered admin page", () => {
    expect(matchDiagnosticsPageRoute("/admin/definitely-not-registered")).toBeNull();
  });

  it("refuses a query string or a fragment rather than trimming it", () => {
    // Trimming would be friendlier and wrong: `?tab=payments` is view state that
    // belongs in the selector's allowlisted `tab` field, where the registry checks it
    // against that route's declared tabs.
    expect(matchDiagnosticsPageRoute(`${staticRoute!.pathname}?tab=payments`)).toBeNull();
    expect(matchDiagnosticsPageRoute(`${staticRoute!.pathname}#section`)).toBeNull();
  });

  it("refuses anything that is not an absolute path", () => {
    for (const value of ["", "admin/bookings", "https://evil.example/admin"]) {
      expect(matchDiagnosticsPageRoute(value)).toBeNull();
    }
  });

  it("never returns a record id for a route that takes none", () => {
    // The direction that matters: a static route reporting a record id would seed the
    // consent ledger with a record the page never named.
    for (const route of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      if (route.recordKind !== null) continue;
      const matched = matchDiagnosticsPageRoute(route.pathname);
      expect(matched?.recordId).toBeUndefined();
    }
  });

  it("every registered route matches its own canonical pathname", () => {
    // A census over the whole registry: a row whose pathname this matcher cannot
    // resolve is a page whose context is unreachable from a browser, which would look
    // exactly like "diagnostics found nothing" to an operator.
    for (const route of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      const live = route.pathname.replace(/\[[^\]]+\]/g, "clx0123456789abcdefgh");
      const matched = matchDiagnosticsPageRoute(live);
      expect(matched, `${route.key} (${route.pathname}) did not match`).not.toBeNull();
      expect(matched!.route.key).toBe(route.key);
    }
  });
});

describe("which record a question is about is one rule for the route and the panel (ALP-945)", () => {
  /** A list route: it takes a record, and the address names none. */
  const listRoute = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.find(
    (route) => route.recordKind !== null && !route.pathname.includes("["),
  );
  const detail = (id: string) => recordRoute!.pathname.replace(/\[[^\]]+\]/, id);

  it("lets the address's own record win over a chosen row", () => {
    // The mutation this pins: preferring the chosen id lets a stale choice from a
    // list re-point a question asked from another record's own page.
    const record = selectDiagnosticsQuestionRecord(
      matchDiagnosticsPageRoute(detail("clxaddress0000000000001")),
      "clxchosen00000000000001",
    );
    expect(record).toEqual({
      id: "clxaddress0000000000001",
      kind: recordRoute!.recordKind,
      from: "address",
    });
  });

  it("takes a chosen row on a list, with the SERVER's kind", () => {
    expect(listRoute).toBeDefined();
    const record = selectDiagnosticsQuestionRecord(
      matchDiagnosticsPageRoute(listRoute!.pathname),
      "clxchosen00000000000001",
    );
    expect(record).toEqual({
      id: "clxchosen00000000000001",
      kind: listRoute!.recordKind,
      from: "chosen",
    });
  });

  it("takes no chosen row on a page whose route takes no record", () => {
    // The widget clears a chosen row when the operator changes page, so this is the
    // backstop: an id offered on a static page, by any route, is one the server
    // drops, and the panel must not say it is the subject.
    expect(
      selectDiagnosticsQuestionRecord(
        matchDiagnosticsPageRoute(staticRoute!.pathname),
        "clxchosen00000000000001",
      ),
    ).toBeNull();
    expect(selectDiagnosticsQuestionRecord(null, "clxchosen00000000000001")).toBeNull();
  });

  it("drops an ill-formed id from either channel rather than passing it on", () => {
    const list = matchDiagnosticsPageRoute(listRoute!.pathname);
    for (const id of ["foo.bar", "a b", "a/b", "<x>", ""]) {
      expect(selectDiagnosticsQuestionRecord(list, id), id).toBeNull();
    }
    // An ill-formed address id is no record; the route still matched, and a
    // well-formed chosen row is then what the question is about.
    const bogus = matchDiagnosticsPageRoute(detail("foo.bar"));
    expect(bogus?.recordId).toBe("foo.bar");
    expect(selectDiagnosticsQuestionRecord(bogus, undefined)).toBeNull();
    expect(selectDiagnosticsQuestionRecord(bogus, "clxchosen00000000000001")?.from).toBe(
      "chosen",
    );
  });
});
