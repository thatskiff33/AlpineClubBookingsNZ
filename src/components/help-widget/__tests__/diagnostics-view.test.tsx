// @vitest-environment jsdom

/**
 * THE DIAGNOSTICS TAB (AID-7, #2378; owner decisions D8-D10).
 *
 * Two of these tests are the UI half of a server-side security decision, and they are
 * the reason this file exists rather than a screenshot:
 *
 *  - The ticks (owner decision, 18 Dec 2026, ALP-945, relaxing D9): both start
 *    unticked, and a ticked one HOLDS for the conversation. The server still grants
 *    per request, so a held tick has to be sent again with every question and has to
 *    be on screen, as a badge with its own Clear, for as long as it is held. A tick
 *    that held without a badge would be a permission nobody can see.
 *  - D10: the collapsed provenance line always carries the caveat.
 */

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiagnosticsRecordButton } from "@/components/help-widget/diagnostics-record-button";
import { HelpWidget } from "@/components/help-widget/help-widget";
import {
  HelpWidgetProvider,
  usePublishDiagnosticsViewState,
  type DiagnosticsViewState,
} from "@/components/help-widget/help-widget-context";
import type { HelpPageContent } from "@/lib/help/types";
import { adminAnchorHref, adminHref } from "@/lib/admin-hubs";
import {
  DIAGNOSTICS_PAGE_ANCHORS,
  DIAGNOSTICS_PAGE_ANCHOR_LABELS,
} from "@/lib/ai-diagnostics-blockers";
import { adminPageLabelById } from "@/lib/admin-menu-path";
import {
  DIAGNOSTICS_ASK_BLOCKED_COPY,
  type DiagnosticsAskResponse,
} from "@/lib/diagnostics/answer/contract";
import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_CONSENT_WORDING_VERSION,
  DIAGNOSTICS_NO_PAGE_CONTEXT_COPY,
  DIAGNOSTICS_SUBJECT_COPY,
  diagnosticsRecordButtonLabel,
} from "@/lib/diagnostics/consent-copy";

const mocks = vi.hoisted(() => ({ pathname: "/admin/bookings/abc" }));
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname }));

const CONTENT: HelpPageContent = {
  title: "Bookings",
  summary: "",
  actions: [],
  sections: [],
  questions: [],
};

function answered(overrides: Partial<DiagnosticsAskResponse> = {}) {
  return {
    status: "answered",
    answer: "The deposit is unpaid.",
    truncated: false,
    provenance: {
      line: "Read from Booking blockers, just now.",
      hasCaveat: false,
      hasPermissionWithheld: false,
      hasPersonalDetailsWithheld: false,
      hasConsentWithheld: false,
      hasSearchWithheld: false,
      searchJoinedCount: 0,
      eventActorsNamedCount: 0,
      hasPartialEvidence: false,
      hasStaleEvidence: false,
      withheldAreas: [],
      sources: [
        {
          toolId: "booking_block_state",
          label: "Booking blockers",
          state: "ok",
          stateDescription: "Evidence was retrieved.",
          observedAt: "2026-08-12T11:59:00.000Z",
          rowCount: 3,
          missingAreas: [],
        },
      ],
      roundsUsed: 1,
    },
    ...overrides,
  } as DiagnosticsAskResponse;
}

/**
 * `diagnostics` is spread from an object rather than passed as a defaulted parameter
 * on purpose: an explicit `undefined` argument would trigger a default and the
 * "no prop means no tab" case would silently test the opposite of what it claims.
 * That is exactly what the first version of this file did, and the test failed loudly
 * — which is the only reason it is written this way now.
 */
function renderWidget(
  props: { diagnostics?: { moduleEnabled: boolean } } = {
    diagnostics: { moduleEnabled: true },
  },
) {
  return render(
    <HelpWidgetProvider>
      <HelpWidget
        surface="admin"
        llmEnabled={false}
        resolveHelp={() => CONTENT}
        {...props}
      />
    </HelpWidgetProvider>,
  );
}

function openDiagnostics() {
  fireEvent.click(screen.getByTestId("help-widget-launcher"));
  fireEvent.click(screen.getByTestId("help-widget-tab-diagnostics"));
}

beforeEach(() => {
  mocks.pathname = "/admin/bookings/abc";
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => answered(),
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the tab exists only where the server granted it (#2378, Q6)", () => {
  it("is absent when the surface supplied no diagnostics prop", () => {
    renderWidget({});
    fireEvent.click(screen.getByTestId("help-widget-launcher"));
    expect(screen.queryByTestId("help-widget-tab-diagnostics")).toBeNull();
  });

  it("is present when it did", () => {
    renderWidget();
    fireEvent.click(screen.getByTestId("help-widget-launcher"));
    expect(screen.getByTestId("help-widget-tab-diagnostics")).toBeTruthy();
  });

  it("says the module is off rather than offering a box that can only refuse", () => {
    renderWidget({ diagnostics: { moduleEnabled: false } });
    openDiagnostics();
    expect(screen.getByText(/AI Diagnostics is switched off/)).toBeTruthy();
    expect(screen.queryByTestId("diagnostics-input")).toBeNull();
  });
});

describe("the panel says when the page it is on gives no context (ALP-947)", () => {
  afterEach(() => {
    mocks.pathname = "/admin/bookings/abc";
  });

  it("tells the officer on a page the registry does not list, in the shared copy", () => {
    // The finance dashboard is not a registered page, and it is the first place a
    // finance officer opens the tab.
    mocks.pathname = "/finance";
    renderWidget();
    openDiagnostics();
    const note = screen.getByTestId("diagnostics-no-page-context");
    expect(note.textContent).toContain(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.heading);
    expect(note.textContent).toContain(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.body);
    // It is a note, not a refusal: the box still takes a question.
    expect(screen.getByTestId("diagnostics-input")).toBeTruthy();
  });

  it("names the stethoscope as the control is named, and says it is an icon", () => {
    expect(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.body).toContain(
      "“Ask diagnostics about”",
    );
    // The control has no visible text, so an officer looking for a button with
    // that name on the screen would find none.
    expect(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.body).toContain("stethoscope icon");
  });

  it.each([
    "/admin/refund-requests",
    "/admin/subscriptions",
    "/admin/xero",
    "/admin/bookings",
    "/admin/members/clxmember0000000000000001",
  ])("stays silent on %s, a page the registry lists", (pathname) => {
    mocks.pathname = pathname;
    renderWidget();
    openDiagnostics();
    expect(screen.queryByTestId("diagnostics-no-page-context")).toBeNull();
  });

  it("does not show it over the module-off message", () => {
    mocks.pathname = "/finance";
    renderWidget({ diagnostics: { moduleEnabled: false } });
    openDiagnostics();
    expect(screen.queryByTestId("diagnostics-no-page-context")).toBeNull();
  });
});

const BUDGET_REFUSAL = {
  ok: true,
  status: 200,
  json: async () => ({
    status: "blocked",
    reason: "budget_exhausted",
    message: "Diagnostics has reached this month's spending limit.",
  }),
};

/** The two ticks, by the name each test id and each request field uses. */
const TICKS = [
  { tick: "search", field: "allowPeopleSearch", other: "allowRecordPersonalDetails" },
  { tick: "record", field: "allowRecordPersonalDetails", other: "allowPeopleSearch" },
] as const;

describe("the consent ticks hold for the conversation (ALP-945, relaxing D9)", () => {
  it("both start unticked, under a legend that says how long a tick lasts", () => {
    renderWidget();
    openDiagnostics();
    expect(
      (screen.getByTestId("diagnostics-consent-search") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByTestId("diagnostics-consent-record") as HTMLInputElement).checked,
    ).toBe(false);
    expect(screen.getByText(DIAGNOSTICS_CONSENT_COPY.legend)).toBeTruthy();
    // No badge claims a permission nobody gave.
    expect(screen.queryByTestId("diagnostics-consent-search-badge")).toBeNull();
    expect(screen.queryByTestId("diagnostics-consent-record-badge")).toBeNull();
  });

  it.each(TICKS)(
    "keeps the $tick tick across a send and a follow-up",
    async ({ tick, field, other }) => {
      renderWidget();
      openDiagnostics();

      fireEvent.click(screen.getByTestId(`diagnostics-consent-${tick}`));
      await ask("who is on this booking?");
      expect(sentBody(0)[field]).toBe(true);
      expect(sentBody(0)[other]).toBe(false);
      expect(sentBody(0).pathname).toBe("/admin/bookings/abc");

      // THE RULE. The answer has arrived and the tick is still on, in the open: the
      // box is gone and a badge with its own Clear stands in its place.
      await screen.findByTestId("diagnostics-message-assistant");
      expect(screen.getByTestId(`diagnostics-consent-${tick}-badge`).textContent).toContain(
        DIAGNOSTICS_CONSENT_COPY[tick].badge,
      );
      expect(screen.queryByTestId(`diagnostics-consent-${tick}`)).toBeNull();

      // The server grants per request, so the follow-up has to carry it again — and
      // still must not carry the tick nobody gave.
      await ask("and who paid?", 2);
      expect(sentBody(1)[field]).toBe(true);
      expect(sentBody(1)[other]).toBe(false);
      expect(screen.getByTestId(`diagnostics-consent-${tick}-badge`)).toBeTruthy();
    },
  );

  it("says which wording the personal-details tick was made under, and only when it is on (ALP-946)", async () => {
    // Sent with the tick off it would tell the server nothing, and a server rolled back
    // to a build without the field refuses the whole question over the unknown key.
    renderWidget();
    openDiagnostics();
    await ask("why is this pending?");
    expect(sentBody(0)).not.toHaveProperty("consentWordingVersion");
    await screen.findByTestId("diagnostics-message-assistant");

    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));
    await ask("and who changed it?", 2);
    expect(sentBody(1).consentWordingVersion).toBe(
      DIAGNOSTICS_CONSENT_WORDING_VERSION,
    );
  });

  it.each(TICKS)(
    "clears the $tick tick on its OWN badge, and leaves the other one on",
    async ({ tick, field, other }) => {
      const otherTick = tick === "search" ? "record" : "search";
      renderWidget();
      openDiagnostics();
      fireEvent.click(screen.getByTestId("diagnostics-consent-search"));
      fireEvent.click(screen.getByTestId("diagnostics-consent-record"));

      const clear = screen.getByTestId(`diagnostics-consent-${tick}-clear`);
      // Two buttons that both say "Clear" are told apart by their accessible names.
      expect(clear.getAttribute("aria-label")).toBe(
        DIAGNOSTICS_CONSENT_COPY[tick].clearLabel,
      );
      fireEvent.click(clear);

      // Back to an unticked box, and the other badge has not moved.
      expect(
        (screen.getByTestId(`diagnostics-consent-${tick}`) as HTMLInputElement).checked,
      ).toBe(false);
      expect(screen.queryByTestId(`diagnostics-consent-${tick}-badge`)).toBeNull();
      expect(screen.getByTestId(`diagnostics-consent-${otherTick}-badge`)).toBeTruthy();

      await ask("who is on this booking?");
      expect(sentBody(0)[field]).toBe(false);
      expect(sentBody(0)[other]).toBe(true);
    },
  );

  it("clears BOTH ticks on Start again, and the next question carries neither", async () => {
    renderWidget();
    openDiagnostics();
    fireEvent.click(screen.getByTestId("diagnostics-consent-search"));
    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));
    await ask("who is on this booking?");
    await screen.findByTestId("diagnostics-message-assistant");

    fireEvent.click(screen.getByRole("button", { name: "Start again" }));

    expect(screen.queryByTestId("diagnostics-consent-search-badge")).toBeNull();
    expect(screen.queryByTestId("diagnostics-consent-record-badge")).toBeNull();
    expect(screen.queryByTestId("diagnostics-message-assistant")).toBeNull();

    await ask("why is this pending?", 2);
    expect(sentBody(1).allowPeopleSearch).toBe(false);
    expect(sentBody(1).allowRecordPersonalDetails).toBe(false);
    expect(sentBody(1).transcript).toEqual([]);
  });

  it("offers Start again as soon as a tick is held, before any question", () => {
    // A held tick with no turn yet is still something to clear, and "Start again
    // clears both" is the sentence the docs give the operator.
    renderWidget();
    openDiagnostics();
    const startAgain = screen.getByRole("button", {
      name: "Start again",
    }) as HTMLButtonElement;
    expect(startAgain.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));
    expect(startAgain.disabled).toBe(false);

    fireEvent.click(startAgain);
    expect(screen.queryByTestId("diagnostics-consent-record-badge")).toBeNull();
    expect(startAgain.disabled).toBe(true);
  });

  it("keeps keyboard focus on the control that replaced the one just used", async () => {
    // Ticking a box removes it and Clear removes the badge. Without the swap a
    // keyboard operator's focus falls to <body> on the control they just used.
    renderWidget();
    openDiagnostics();

    fireEvent.click(screen.getByTestId("diagnostics-consent-search"));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("diagnostics-consent-search-clear"),
      ),
    );

    fireEvent.click(screen.getByTestId("diagnostics-consent-search-clear"));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("diagnostics-consent-search"),
      ),
    );
  });

  it("tells a THROTTLED operator to wait, never to check their connection", async () => {
    // The per-admin limiter (15 questions / 10 minutes) is the refusal an operator
    // working a batch of stuck bookings actually hits, and the first cut rendered
    // its 429 as the network-failure sentence — wrong guidance that invites the
    // retry storm the limiter exists to stop (correctness review, 13 Aug 2026).
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) }),
    );
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this pending?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));
    await waitFor(() =>
      expect(screen.getByText(/lot of questions in a short time/)).toBeTruthy(),
    );
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("says the SESSION changed on a 401/403, never that the network failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) }),
    );
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this pending?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));
    await waitFor(() =>
      expect(screen.getByText(/session no longer allows this/)).toBeTruthy(),
    );
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("keeps a held tick when the question was REFUSED, where the operator can see it", async () => {
    // D9 reset here so a permission given for a question that never ran was not
    // reused silently. It is now reused in the open: the badge is still on screen,
    // so the operator retrying can see what the retry will carry, and clear it.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(BUDGET_REFUSAL));
    renderWidget();
    openDiagnostics();

    fireEvent.click(screen.getByTestId("diagnostics-consent-search"));
    await ask("who is on this booking?");

    // A spent budget disables the input for the rest of the session.
    await waitFor(() =>
      expect(
        (screen.getByTestId("diagnostics-input") as HTMLTextAreaElement).disabled,
      ).toBe(true),
    );
    expect(screen.getByTestId("diagnostics-consent-search-badge")).toBeTruthy();
    // And Clear still works with the box disabled.
    fireEvent.click(screen.getByTestId("diagnostics-consent-search-clear"));
    expect(screen.queryByTestId("diagnostics-consent-search-badge")).toBeNull();
  });
});

/** A stand-in for a wired list: two rows, each offering its own record. */
function renderWidgetWithRows() {
  const tree = () => (
    <HelpWidgetProvider>
      <DiagnosticsRecordButton recordId="bk-one" subject="booking BK-1041" />
      <DiagnosticsRecordButton recordId="bk-two" subject="booking BK-1042" />
      <HelpWidget
        surface="admin"
        llmEnabled={false}
        resolveHelp={() => CONTENT}
        diagnostics={{ moduleEnabled: true }}
      />
    </HelpWidgetProvider>
  );
  const { rerender } = render(tree());
  return { rerender: () => rerender(tree()) };
}

describe("the panel says which record the next question is about (ALP-945)", () => {
  it("shows no subject until a record is chosen", () => {
    mocks.pathname = "/admin/bookings";
    renderWidget();
    openDiagnostics();
    expect(screen.queryByTestId("diagnostics-subject")).toBeNull();
  });

  it("names the chosen row in the row's own words, and says what choosing it allows", async () => {
    mocks.pathname = "/admin/bookings";
    renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1042"),
      }),
    );

    const subject = await screen.findByTestId("diagnostics-subject");
    expect(subject.textContent).toContain(
      `${DIAGNOSTICS_SUBJECT_COPY.prefix} booking BK-1042`,
    );
    // Choosing is the consent, so the chip says what was just allowed.
    expect(subject.textContent).toContain(DIAGNOSTICS_SUBJECT_COPY.hint);
    expect(
      screen.getByTestId("diagnostics-subject-clear").getAttribute("aria-label"),
    ).toBe(DIAGNOSTICS_SUBJECT_COPY.clearLabel("booking BK-1042"));
    // The name a screen reader hears opens with the word a sighted operator sees.
    expect(
      DIAGNOSTICS_SUBJECT_COPY.clearLabel("booking BK-1042").startsWith(
        DIAGNOSTICS_SUBJECT_COPY.clear,
      ),
    ).toBe(true);
  });

  it("keeps the row's words in the browser: the request carries the id alone", async () => {
    mocks.pathname = "/admin/bookings";
    renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1042"),
      }),
    );
    await screen.findByTestId("diagnostics-subject");
    await ask("why is this stuck?");
    expect(sentBody().recordId).toBe("bk-two");
    expect(JSON.stringify(sentBody())).not.toContain("BK-1042");
  });

  it("stops asking about the record on Clear, without touching a held tick", async () => {
    mocks.pathname = "/admin/bookings";
    renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1041"),
      }),
    );
    await screen.findByTestId("diagnostics-subject");
    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));

    fireEvent.click(screen.getByTestId("diagnostics-subject-clear"));
    expect(screen.queryByTestId("diagnostics-subject")).toBeNull();
    // Clear took its own chip off the page, so focus goes to the question box
    // rather than falling to <body>.
    expect(document.activeElement).toBe(screen.getByTestId("diagnostics-input"));
    // The record and the tick are separate controls, each with its own Clear.
    expect(screen.getByTestId("diagnostics-consent-record-badge")).toBeTruthy();

    await ask("why is this list short?");
    expect(sentBody().recordId).toBeUndefined();
    expect(sentBody().allowRecordPersonalDetails).toBe(true);
  });

  it("keeps a held tick when a DIFFERENT record is chosen, and shows both", async () => {
    // What the personal-details description warns about: the tick covers a record
    // chosen later in the conversation. The badge is the control, so it must still
    // be on screen beside the new subject.
    mocks.pathname = "/admin/bookings";
    renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1041"),
      }),
    );
    await screen.findByTestId("diagnostics-subject");
    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));

    fireEvent.click(
      screen.getByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1042"),
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("diagnostics-subject").textContent).toContain(
        "booking BK-1042",
      ),
    );
    expect(screen.getByTestId("diagnostics-consent-record-badge")).toBeTruthy();
  });

  it("drops the chosen record when the operator moves to another page, and keeps a held tick", async () => {
    // The server reads the record's KIND from the page the question is asked on, so
    // a booking carried to another page would be asked about as something it is not.
    mocks.pathname = "/admin/bookings";
    const { rerender } = renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1041"),
      }),
    );
    await screen.findByTestId("diagnostics-subject");
    fireEvent.click(screen.getByTestId("diagnostics-consent-record"));

    mocks.pathname = "/admin/payments";
    rerender();
    await waitFor(() =>
      expect(screen.queryByTestId("diagnostics-subject")).toBeNull(),
    );
    // The tick belongs to the conversation, not to the record or the page.
    expect(screen.getByTestId("diagnostics-consent-record-badge")).toBeTruthy();

    await ask("why is this list short?");
    expect(sentBody().recordId).toBeUndefined();
    expect(sentBody().allowRecordPersonalDetails).toBe(true);
  });

  it("names a record the ADDRESS carries, with no Clear", () => {
    // The owner's answer: a member's own page is the selection, and the way to stop
    // asking about that member is to leave their page.
    mocks.pathname = "/admin/members/clxmember0000000000000001";
    renderWidget();
    openDiagnostics();
    const subject = screen.getByTestId("diagnostics-subject");
    expect(subject.textContent).toContain(
      `${DIAGNOSTICS_SUBJECT_COPY.prefix} ${DIAGNOSTICS_SUBJECT_COPY.pageRecord("member")}`,
    );
    expect(screen.queryByTestId("diagnostics-subject-clear")).toBeNull();
    // The member's id is in the address; it is not repeated into the panel.
    expect(subject.textContent).not.toContain("clxmember0000000000000001");
  });

  it("names no subject where the server would use none", async () => {
    // The chip reads the server's own rule (`selectDiagnosticsQuestionRecord`). A
    // row's button on a page whose route takes no record offers an id the ask route
    // drops, so a chip there would name a subject the question is not about.
    mocks.pathname = "/admin/dashboard";
    renderWidgetWithRows();
    fireEvent.click(
      await screen.findByRole("button", {
        name: diagnosticsRecordButtonLabel("booking BK-1042"),
      }),
    );
    await screen.findByTestId("diagnostics-input");
    expect(screen.queryByTestId("diagnostics-subject")).toBeNull();
  });
});

describe("the answer carries its provenance (#2378, D10)", () => {
  it("shows the server's collapsed line, with the detail hidden until asked", async () => {
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this stuck?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    const toggle = await screen.findByTestId("diagnostics-provenance-toggle");
    // The LINE is the server's, verbatim — the client composes no wording of its own.
    expect(toggle.textContent).toContain("Read from Booking blockers, just now.");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Booking blockers")).toBeTruthy();
    expect(screen.getByText(/3 records/)).toBeTruthy();
  });

  it("marks a caveat on the COLLAPSED line, not only inside the expander", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () =>
          answered({
            provenance: {
              ...answered().provenance!,
              line: "Read from Booking blockers, just now — a search was not allowed on this question.",
              hasCaveat: true,
              hasSearchWithheld: true,
            },
          } as Partial<DiagnosticsAskResponse>),
      }),
    );
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "who is on this booking?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    const toggle = await screen.findByTestId("diagnostics-provenance-toggle");
    expect(toggle.getAttribute("data-has-caveat")).toBe("true");
    expect(toggle.textContent).toContain("a search was not allowed");
    // Still collapsed — the caveat reached the operator without them opening anything.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the conversation stays with the operator (#2378, D8)", () => {
  it("keeps the Diagnostics tab open across a navigation", async () => {
    const { rerender } = renderWidget();
    openDiagnostics();
    expect(screen.getByTestId("diagnostics-input")).toBeTruthy();

    // The operator navigates to the booking they are asking about. Page guide is
    // page-specific and falls back to Ask; an open investigation must not.
    mocks.pathname = "/admin/bookings/def";
    rerender(
      <HelpWidgetProvider>
        <HelpWidget
          surface="admin"
          llmEnabled={false}
          resolveHelp={() => CONTENT}
          diagnostics={{ moduleEnabled: true }}
        />
      </HelpWidgetProvider>,
    );
    expect(screen.getByTestId("diagnostics-input")).toBeTruthy();
  });

  it("shows a pending state while a question is in flight", async () => {
    let resolve: ((value: unknown) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValue(
        new Promise((r) => {
          resolve = r;
        }),
      ),
    );
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this stuck?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    const pending = await screen.findByTestId("diagnostics-pending");
    // `role="status"` + polite, so it is announced without interrupting.
    expect(pending.getAttribute("role")).toBe("status");
    expect(pending.getAttribute("aria-live")).toBe("polite");

    resolve?.({ ok: true, status: 200, json: async () => answered() });
    await waitFor(() => expect(screen.queryByTestId("diagnostics-pending")).toBeNull());
  });
});

describe("an arriving answer is announced and focus is not stranded (WCAG 4.1.3)", () => {
  it("renders the thread as a polite log region, separate from the pending status", async () => {
    let resolve: ((value: unknown) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValue(
        new Promise((r) => {
          resolve = r;
        }),
      ),
    );
    renderWidget();
    openDiagnostics();

    const thread = screen.getByTestId("diagnostics-thread");
    // The transcript is a live region in its own right, so an answer that arrives
    // while focus is elsewhere is still announced.
    expect(thread.getAttribute("role")).toBe("log");
    expect(thread.getAttribute("aria-live")).toBe("polite");

    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this stuck?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    // The pending status is a SEPARATE region, not nested inside the log — otherwise
    // "Looking into that…" would be read by both regions (the double-announcement the
    // component is careful to avoid).
    const pending = await screen.findByTestId("diagnostics-pending");
    expect(thread.contains(pending)).toBe(false);

    resolve?.({ ok: true, status: 200, json: async () => answered() });
    await waitFor(() =>
      expect(screen.queryByTestId("diagnostics-pending")).toBeNull(),
    );
    // The answer lands INSIDE the log, so it is the log's own addition that is
    // announced.
    const answer = screen.getByTestId("diagnostics-message-assistant");
    expect(thread.contains(answer)).toBe(true);
    expect(answer.textContent).toContain("The deposit is unpaid.");
  });

  it("returns focus to the question box after an answer, off the disabled Ask button", async () => {
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this stuck?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    // The Ask button self-disables when the draft clears, dropping browser focus to
    // <body>; the settle handler must put it back on the still-usable question box.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("diagnostics-input")),
    );
  });

  it("moves focus to Start again when a budget refusal disables the box", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: "blocked",
          reason: "budget_exhausted",
          message: "Diagnostics has reached this month's spending limit.",
        }),
      }),
    );
    renderWidget();
    openDiagnostics();
    fireEvent.change(screen.getByTestId("diagnostics-input"), {
      target: { value: "why is this stuck?" },
    });
    fireEvent.click(screen.getByTestId("diagnostics-send"));

    // The question box is now disabled, so focus cannot go there; it must land on a
    // real control rather than be lost to <body>.
    //
    // Both conditions are awaited, and the focus one separately, because disabling the
    // box and moving focus are different effects. Waiting only for `disabled` and then
    // asserting focus synchronously races the second effect: on a loaded runner the
    // assertion lands while focus is still on the announcement heading, which is the
    // intermediate state, and the test fails for a reason that has nothing to do with
    // the behaviour it guards (#2883).
    await waitFor(() =>
      expect(
        (screen.getByTestId("diagnostics-input") as HTMLTextAreaElement).disabled,
      ).toBe(true),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Start again" }),
      ),
    );
  });
});

/** Stands in for a wired admin list: publishes, then unmounts on "navigation". */
function ViewPublisher({ view }: { view: DiagnosticsViewState | undefined }) {
  usePublishDiagnosticsViewState(view);
  return null;
}

function renderWidgetWithPublisher(view: DiagnosticsViewState | undefined) {
  const tree = (published: DiagnosticsViewState | undefined, mounted = true) => (
    <HelpWidgetProvider>
      {mounted ? <ViewPublisher view={published} /> : null}
      <HelpWidget
        surface="admin"
        llmEnabled={false}
        resolveHelp={() => CONTENT}
        diagnostics={{ moduleEnabled: true }}
      />
    </HelpWidgetProvider>
  );
  const { rerender } = render(tree(view));
  return {
    republish: (next: DiagnosticsViewState | undefined) => rerender(tree(next)),
    navigateAway: () => rerender(tree(undefined, false)),
  };
}

describe("a refusal whose fix is on the AI Diagnostics page links there (ALP-947)", () => {
  async function refuse(reason: keyof typeof DIAGNOSTICS_ASK_BLOCKED_COPY) {
    const copy = DIAGNOSTICS_ASK_BLOCKED_COPY[reason];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: "blocked", reason, ...copy }),
      }),
    );
    renderWidget();
    openDiagnostics();
    await ask("why is this stuck?");
    await screen.findByTestId("diagnostics-message-assistant");
  }

  it("not_ready offers the page as a link, not only as a path to follow", async () => {
    await refuse("not_ready");
    const link = screen.getByTestId("diagnostics-refusal-link");
    expect(link.getAttribute("href")).toBe(adminHref("ai-diagnostics"));
    expect(link.textContent).toBe(`Open ${adminPageLabelById("ai-diagnostics")}`);
  });

  // A rejected key's page shows "Ready" and "Saved", so a link to the page top leaves the
  // officer hunting for the card that fixes it: these go straight to it.
  it.each([
    ["not_configured", DIAGNOSTICS_PAGE_ANCHORS.key],
    ["provider_key_rejected", DIAGNOSTICS_PAGE_ANCHORS.key],
    ["budget_exhausted", DIAGNOSTICS_PAGE_ANCHORS.budget],
  ] as const)("%s links straight to its section", async (reason, anchor) => {
    await refuse(reason);
    const link = screen.getByTestId("diagnostics-refusal-link");
    expect(link.getAttribute("href")).toBe(adminAnchorHref("ai-diagnostics", anchor));
    expect(link.getAttribute("href")).toContain(`#${anchor}`);
    expect(link.textContent).toBe(DIAGNOSTICS_PAGE_ANCHOR_LABELS[anchor]);
  });

  it.each(["rate_limited", "provider_busy", "provider_unavailable", "permissions_unreadable"] as const)(
    "%s has nothing on that page to fix, so no link",
    async (reason) => {
      await refuse(reason);
      expect(screen.queryByTestId("diagnostics-refusal-link")).toBeNull();
    },
  );
});

function sentBody(call = 0) {
  return JSON.parse(
    (fetch as unknown as { mock: { calls: [string, { body: string }][] } }).mock
      .calls[call][1].body,
  );
}

async function ask(question: string, expectedCalls = 1) {
  fireEvent.change(screen.getByTestId("diagnostics-input"), {
    target: { value: question },
  });
  fireEvent.click(screen.getByTestId("diagnostics-send"));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(expectedCalls));
}

describe("the question carries the page's PUBLISHED APPLIED view state (#2816)", () => {
  /**
   * The owner decision of 13 Aug 2026: the channel is what the page APPLIED, not
   * the address bar. These tests are the precedence half; the pages' own
   * derivations are proved in `src/lib/__tests__/diagnostics-published-view-*`.
   */
  it("prefers the published view over the URL when the two disagree", async () => {
    // The payments case in miniature: the address says nothing about the
    // activity window the page actually applied, and it carries a stale status.
    window.history.pushState({}, "", "/admin/payments?status=FAILED");
    try {
      renderWidgetWithPublisher({
        status: "SUCCEEDED",
        filters: { lastUpdatedFrom: "2026-05-13", lastUpdatedTo: "2026-08-13" },
      });
      openDiagnostics();
      await ask("why is this payment not here?");
      expect(sentBody().view).toEqual({
        status: "SUCCEEDED",
        filters: { lastUpdatedFrom: "2026-05-13", lastUpdatedTo: "2026-08-13" },
      });
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("sends NO view when the page published an empty one, even from a filtered-looking URL", async () => {
    // THE MALFORMED-ADDRESS CASE. `?from=13-45-2026` fails the bookings query
    // schema, whose parse is total, so the page applied no filters at all while
    // the address still displays every one of them. An empty publication must
    // SUPPRESS the URL fallback — falling back here would report filters the
    // list is not using, the exact wrong answer to "why is this booking not
    // showing?".
    window.history.pushState(
      {},
      "",
      "/admin/bookings?status=CONFIRMED&from=13-45-2026&search=ngata",
    );
    try {
      renderWidgetWithPublisher({});
      openDiagnostics();
      await ask("why is this booking not showing?");
      expect(sentBody().view).toBeUndefined();
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("republishes when a filter changes, so the second question carries the second view", async () => {
    const { republish } = renderWidgetWithPublisher({
      filters: { search: "ngata" },
    });
    openDiagnostics();
    await ask("first");
    expect(sentBody(0).view).toEqual({ filters: { search: "ngata" } });

    republish({ filters: { search: "hemi" } });
    await ask("second", 2);
    expect(sentBody(1).view).toEqual({ filters: { search: "hemi" } });
  });

  it("clears on navigation, so the next page cannot inherit the last one's filters", async () => {
    // The conversation deliberately survives a navigation (D8), which is exactly
    // why the view state must not: an operator who filtered the payments list to
    // one member, then moved to bookings, must not have that name reported as
    // the bookings list's filter.
    const { navigateAway } = renderWidgetWithPublisher({
      filters: { search: "ngata" },
    });
    openDiagnostics();
    navigateAway();
    await ask("and on this screen?");
    expect(sentBody().view).toBeUndefined();
  });
});

describe("the operator is told the filters travel (#2816, owner decision)", () => {
  it("renders the disclosure on the surface where questions are typed", () => {
    renderWidget();
    openDiagnostics();
    const disclosure = screen.getByTestId("diagnostics-view-disclosure");
    expect(disclosure.textContent).toMatch(/filters and search on this page/);
    // The free-text search is the part that is easy to be surprised by, and the
    // ticks do NOT gate it — both facts have to be in the sentence.
    expect(disclosure.textContent).toMatch(/typed into a search box/);
    expect(disclosure.textContent).toMatch(/boxes above do not affect that/);
    // It sits with the input, not somewhere the operator has to go looking.
    expect(screen.getByTestId("diagnostics-input")).toBeTruthy();
  });

  it("wires the disclosure to the question box, so it is announced on focus", () => {
    // Placing it next to the box is not enough: a screen-reader user tabbing
    // straight into the textarea never hears an unassociated paragraph, and they
    // are the audience the owner decision's "always send and SAY SO" most
    // obviously covers (review finding, 13 Aug 2026).
    renderWidget();
    openDiagnostics();
    const disclosure = screen.getByTestId("diagnostics-view-disclosure");
    const input = screen.getByTestId("diagnostics-input");
    expect(disclosure.id).toBeTruthy();
    expect(input.getAttribute("aria-describedby")).toBe(disclosure.id);
  });
});

describe("page help never gains the admin view state (#2816)", () => {
  it("carries no view field, even while an admin list is publishing one", async () => {
    // Diagnostics and page help are separate products with separate endpoints
    // (ADR-001). The published state is read by the Diagnostics surface only, so
    // a member-facing question cannot carry an operator's filters — including a
    // search term naming a person.
    render(
      <HelpWidgetProvider>
        <ViewPublisher view={{ filters: { search: "ngata" } }} />
        <HelpWidget
          surface="member"
          llmEnabled
          chatEndpoint="/api/help/chat"
          resolveHelp={() => CONTENT}
        />
      </HelpWidgetProvider>,
    );
    fireEvent.click(screen.getByTestId("help-widget-launcher"));
    // No Diagnostics surface exists at all without the prop that grants it.
    expect(screen.queryByTestId("help-widget-tab-diagnostics")).toBeNull();

    const input = screen.getByLabelText("Ask about this page");
    fireEvent.change(input, { target: { value: "how do I book?" } });
    fireEvent.click(screen.getByLabelText("Send question"));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    const body = sentBody();
    expect(body.view).toBeUndefined();
    // And the published search term is nowhere in the payload at all.
    expect(JSON.stringify(body)).not.toContain("ngata");
  });
});

describe("the URL fallback still serves a page that publishes nothing (#2816)", () => {
  it("sends the live query string as the view, raw", async () => {
    // Unwired pages keep the original channel: read at ask time, sent raw,
    // narrowed to the registry row's allowlists SERVER-side.
    window.history.pushState({}, "", "/admin/bookings?status=CONFIRMED&from=2026-08-01&page=3");
    try {
      renderWidget();
      openDiagnostics();
      fireEvent.change(screen.getByTestId("diagnostics-input"), {
        target: { value: "why is this list so short?" },
      });
      fireEvent.click(screen.getByTestId("diagnostics-send"));
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      const sent = JSON.parse(
        (fetch as unknown as { mock: { calls: [string, { body: string }][] } }).mock
          .calls[0][1].body,
      );
      expect(sent.view).toEqual({
        status: "CONFIRMED",
        filters: { from: "2026-08-01", page: "3" },
      });
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("sends no view at all from a bare URL", async () => {
    window.history.pushState({}, "", "/admin/bookings");
    try {
      renderWidget();
      openDiagnostics();
      fireEvent.change(screen.getByTestId("diagnostics-input"), {
        target: { value: "anything" },
      });
      fireEvent.click(screen.getByTestId("diagnostics-send"));
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      const sent = JSON.parse(
        (fetch as unknown as { mock: { calls: [string, { body: string }][] } }).mock
          .calls[0][1].body,
      );
      expect(sent.view).toBeUndefined();
    } finally {
      window.history.pushState({}, "", "/");
    }
  });
});
