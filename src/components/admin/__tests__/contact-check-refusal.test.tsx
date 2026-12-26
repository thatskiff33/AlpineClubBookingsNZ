// @vitest-environment jsdom

/**
 * A check for existing contacts that got no answer never reads as "nobody
 * found" (#5347): the officer would make a second contact for the same person.
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BookingRequestContactPicker,
  type OwnerContactChoice,
} from "@/components/admin/booking-requests/booking-request-contact-picker";
import {
  NON_MEMBER_CONTACTS_FORBIDDEN,
  REQUEST_CONTACT_CHECK_FAILED,
  REQUEST_CONTACTS_FORBIDDEN,
} from "@/components/admin/contact-check-refusal";
import { NonMemberContactForm } from "@/components/admin/non-member-contact-form";
import { itNeverReadsAFailedListAsEmpty } from "@/lib/__tests__/support/failed-list-cases";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;

const FAILED = "The check for existing contacts could not be completed.";
const DUPLICATE = /A matching contact may already exist, so creating a new one could make a duplicate/;
const NOBODY = /No matching Organisation\/School contacts/;
const contact = {
  id: "c1", firstName: "Ridge", lastName: "School", email: "ridge@example.test",
  isPlaceholderEmail: false, role: "SCHOOL", phoneNumber: null, bookingCount: 1,
};
const found = () => Response.json({ contacts: [contact] });
const none = () => Response.json({ contacts: [] });
const refused = () => Response.json({ error: "Forbidden" }, { status: 403 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Picker({ start }: { start: OwnerContactChoice }) {
  const [choice, setChoice] = useState(start);
  return <BookingRequestContactPicker requestId="r1" choice={choice} onChange={setChoice} />;
}

/** `suggest` answers the check made on opening; `search` answers a typed search. */
function renderPicker(suggest: Answer, search: Answer, mode: "create" | "map" = "map") {
  const fetchMock = vi.fn(async (url: string) => (url.includes("?q=") ? search() : suggest()));
  vi.stubGlobal("fetch", fetchMock);
  render(<Picker start={mode === "map" ? { mode, memberId: "", label: "" } : { mode }} />);
  return fetchMock;
}
const typeSearch = (value: string) =>
  fireEvent.change(screen.getByLabelText(/Search Organisation/), { target: { value } });

describe("booking request contact picker: a typed search", () => {
  itNeverReadsAFailedListAsEmpty({
    load: async (answer) => {
      renderPicker(none, answer);
      typeSearch("ridge");
    },
    key: "contacts",
    viewForbidden: REQUEST_CONTACTS_FORBIDDEN,
    failed: FAILED,
    empty: NOBODY,
  });

  it("keeps the warning when the officer turns back to creating a contact", async () => {
    renderPicker(none, refused);
    typeSearch("ridge");
    await screen.findByRole("alert");
    fireEvent.click(screen.getByLabelText(/Create a new contact/));

    expect(screen.getByRole("alert")).toHaveTextContent(DUPLICATE);
  });

  it("drops the refusal once a later search answers", async () => {
    let answer: Answer = refused;
    renderPicker(none, () => answer());
    typeSearch("ridge");
    await screen.findByRole("alert");
    answer = found;
    typeSearch("ridge s");

    expect(await screen.findByText("Ridge School")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores a refusal that lands after the officer has typed something else", async () => {
    let refuse!: () => void;
    const slow = new Promise<Response>((resolve) => { refuse = () => resolve(refused()); });
    const answers: Answer[] = [() => slow, found];
    const fetchMock = renderPicker(none, () => answers.shift()!());
    typeSearch("ridge");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    typeSearch("ridge s");
    await screen.findByText("Ridge School");
    await act(async () => refuse());

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Ridge School")).toBeInTheDocument();
  });
});

describe("booking request contact picker: the check made on opening", () => {
  itNeverReadsAFailedListAsEmpty({
    load: async (answer) => void renderPicker(answer, none, "create"),
    key: "contacts",
    viewForbidden: REQUEST_CONTACTS_FORBIDDEN,
    failed: REQUEST_CONTACT_CHECK_FAILED,
  });

  describe("while it is still running", () => {
    const CHECKING = /Checking for existing contacts that match this request/;
    it("says so in a region that was already there, so a screen reader hears it", () => {
      const pending = () => new Promise<Response>(() => {});
      // The first paint, before the check starts.
      const firstPaint = renderToString(<Picker start={{ mode: "create" }} />);
      expect(firstPaint).toContain('role="status"');
      expect(firstPaint).not.toMatch(CHECKING);

      renderPicker(pending, found, "create");
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING);
    });

    function renderWaiting() {
      let answer!: (response: Response) => void;
      renderPicker(() => new Promise<Response>((resolve) => { answer = resolve; }), found, "create");
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING);
      return (response: Response) => act(async () => answer(response));
    }

    it.each<[string, Answer, () => void]>([
      ["a match", found, () => expect(screen.getByText("Ridge School")).toBeInTheDocument()],
      ["nobody", none, () => expect(screen.queryByRole("alert")).not.toBeInTheDocument()],
      ["a refusal", refused, () => expect(screen.getByRole("alert")).toHaveTextContent(DUPLICATE)],
    ])("says it is checking, until it answers with %s", async (_label, reply, expectShown) => {
      const answer = renderWaiting();
      await answer(await reply());

      expect(screen.getByRole("status")).toBeEmptyDOMElement();
      expectShown();
    });

    it("stops saying so once the officer has chosen a contact", async () => {
      renderWaiting();
      fireEvent.click(screen.getByLabelText(/Map to an existing/));
      typeSearch("ridge");
      fireEvent.click(await screen.findByText("Ridge School"));

      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    });
  });

  it("says a new contact could be a duplicate, until one is chosen", async () => {
    renderPicker(refused, found);
    expect(await screen.findByRole("alert")).toHaveTextContent(DUPLICATE);
    typeSearch("ridge");
    fireEvent.click(await screen.findByText("Ridge School"));

    expect(screen.getByText(/Mapping to: Ridge School/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("non-member owner form: the duplicate check", () => {
  function renderForm(answer: Answer) {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<NonMemberContactForm onSelected={vi.fn()} onMadeAfterLeaving={vi.fn()} />);
  }
  const typeEmail = (value: string) => fireEvent.change(screen.getByLabelText("Email"), { target: { value } });

  itNeverReadsAFailedListAsEmpty({
    load: async (answer) => {
      renderForm(answer);
      typeEmail("ridge@example.test");
    },
    key: "contacts",
    viewForbidden: NON_MEMBER_CONTACTS_FORBIDDEN,
    failed: FAILED,
  });

  it("clears earlier matches, warns about a duplicate, and clears the warning with the field", async () => {
    let answer: Answer = found;
    renderForm(() => answer());
    typeEmail("ridge@example.test");
    await screen.findByText("Ridge School");
    answer = refused;
    typeEmail("ridge@example.tes");

    expect(await screen.findByRole("alert")).toHaveTextContent(DUPLICATE);
    expect(screen.queryByText("Ridge School")).not.toBeInTheDocument();
    typeEmail("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores a refusal that lands after the officer has typed something else", async () => {
    let refuse!: () => void;
    const slow = new Promise<Response>((resolve) => { refuse = () => resolve(refused()); });
    const answers: Answer[] = [() => slow, found];
    renderForm(() => answers.shift()!());
    typeEmail("ridge@example.tes");
    await waitFor(() => expect(answers).toHaveLength(1));
    typeEmail("ridge@example.test");
    await screen.findByText("Ridge School");
    await act(async () => refuse());

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Ridge School")).toBeInTheDocument();
  });
});

it("names the access each route asks for", () => {
  expect(REQUEST_CONTACTS_FORBIDDEN).toContain("Bookings view access is required.");
  expect(NON_MEMBER_CONTACTS_FORBIDDEN).toContain("Bookings edit access is required.");
});
