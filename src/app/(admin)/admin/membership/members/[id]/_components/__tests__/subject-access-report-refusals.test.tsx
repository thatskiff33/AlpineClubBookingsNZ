// @vitest-environment jsdom

// #5347: a refused subject access report download or guest search words
// itself the one way every admin read does. A worded 403 keeps its own
// sentence, a bare 403 shows the screen's own view-forbidden sentence (never
// the raw word "Forbidden"), a 4xx shows the server's sentence and a 5xx shows
// the screen's own message. Wording only: the report and its routes are
// untouched.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

import { SubjectAccessReport } from "../subject-access-report";

type Answer = () => Response | Promise<Response>;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function downloadReport(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<SubjectAccessReport memberId="member-1" />);
  fireEvent.click(screen.getByRole("button", { name: /Download this member/ }));
}

async function findGuest(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<SubjectAccessReport memberId="member-1" />);
  fireEvent.change(screen.getByLabelText("A non-member guest, by name"), { target: { value: "Gus Guest" } });
  fireEvent.click(screen.getByRole("button", { name: "Find guest" }));
}

describe("subject access report: a refused download", () => {
  itKeepsAWordedForbiddenLoad({ submit: downloadReport });
  itWordsABareForbiddenLoad({
    submit: downloadReport,
    viewForbidden:
      "Your admin role cannot produce a subject access report. Membership view access is required. Refresh the page to see the latest permissions.",
  });

  it("shows the server's sentence for a 404", async () => {
    await downloadReport(() => Response.json({ error: "No personal records found for this person." }, { status: 404 }));
    expect(await screen.findByText("No personal records found for this person.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await downloadReport(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Could not produce the report.")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

describe("subject access report: a refused guest search", () => {
  itKeepsAWordedForbiddenLoad({ submit: findGuest });
  itWordsABareForbiddenLoad({
    submit: findGuest,
    viewForbidden:
      "Your admin role cannot search guests for a subject access report. Membership view access is required. Refresh the page to see the latest permissions.",
  });

  it("shows the server's sentence for a 400", async () => {
    await findGuest(() => Response.json({ error: "Enter the guest's name." }, { status: 400 }));
    expect(await screen.findByText("Enter the guest's name.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await findGuest(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Could not search guests.")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});
