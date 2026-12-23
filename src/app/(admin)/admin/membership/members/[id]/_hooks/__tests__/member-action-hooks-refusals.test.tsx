// @vitest-environment jsdom

// #5347: every refused write on the member page's action hooks (delete,
// archive, cancellation, unarchive, relationship links, group edits) words
// itself the one way every admin screen does. A worded 403 keeps its own
// sentence, a bare 403 shows the shared reason (never the raw word
// "Forbidden"), a 4xx shows the server's sentence and a 5xx or an unreadable
// reply shows the screen's own message.

import "@testing-library/jest-dom/vitest";
import { useState, type Dispatch, type SetStateAction } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import type { MemberDetail, MemberLifecycleActionRequest } from "../../_types";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}));

import { useMemberDelete } from "../use-member-delete";
import { useMemberDependentDialog } from "../use-member-dependent-dialog";
import { useMemberGroupEdit } from "../use-member-group-edit";
import { useMemberLifecycleActions } from "../use-member-lifecycle-actions";
import { useMemberParentLink } from "../use-member-parent-link";
import { useMemberRelationships } from "../use-member-relationships";

type Answer = () => Response | Promise<Response>;

const member = { id: "member-1", familyGroups: [], ageTier: "ADULT" } as unknown as MemberDetail;
const ignore = async () => {};

/** Every write answers `answer`; anything else (a search, a reload) answers empty. */
function answerWrites(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method ? answer() : Response.json({ members: [] }),
    ),
  );
}

function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("confirm", () => true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function DeleteHarness() {
  const [, setLoading] = useState(false);
  const del = useMemberDelete({ member, fetchMember: ignore, setLoading, onDeleted: vi.fn() });
  const request = { id: "request-1" } as MemberLifecycleActionRequest;
  return (
    <>
      <p>{del.deleteError}</p>
      <p>{del.deleteReviewError}</p>
      <button onClick={() => void del.handleCreateDeleteRequest()}>Request delete</button>
      <button onClick={() => del.setDeleteReviewDialog({ request, action: "approve" })}>Open review</button>
      <button onClick={() => void del.handleReviewDeleteRequest()}>Review delete</button>
    </>
  );
}

describe("member delete requests", () => {
  const request = async (answer: Answer) => {
    answerWrites(answer);
    render(<DeleteHarness />);
    press("Request delete");
  };
  const review = async (answer: Answer) => {
    answerWrites(answer);
    render(<DeleteHarness />);
    press("Open review");
    press("Review delete");
  };

  itWordsA403Save({ submit: request });
  itShowsEveryRefusal({ submit: request, fallback: "Failed to create delete request" });
  itWordsA403Save({ submit: review });
  itShowsEveryRefusal({ submit: review, fallback: "Failed to review delete request" });
});

function LifecycleHarness() {
  const [, setLoading] = useState(false);
  const actions = useMemberLifecycleActions({ id: "member-1", fetchMember: ignore, setLoading });
  return (
    <>
      <p>{actions.archiveError}</p>
      <p>{actions.cancellationError}</p>
      <p>{actions.unarchive.error}</p>
      <input aria-label="Archive reason" onChange={(e) => actions.setArchiveReason(e.target.value)} />
      <input aria-label="Cancellation reason" onChange={(e) => actions.setCancellationReason(e.target.value)} />
      <button onClick={() => void actions.handleSubmitArchiveRequest()}>Request archive</button>
      <button onClick={() => void actions.handleReviewArchiveRequest("request-1", "approve")}>Review archive</button>
      <button onClick={() => void actions.handleSubmitCancellationRequest()}>Request cancellation</button>
      <button onClick={() => void actions.unarchive.submit("Back again")}>Unarchive</button>
    </>
  );
}

describe("member lifecycle actions", () => {
  const archive = async (answer: Answer) => {
    answerWrites(answer);
    render(<LifecycleHarness />);
    fireEvent.change(screen.getByLabelText("Archive reason"), { target: { value: "Moved" } });
    press("Request archive");
  };
  const reviewArchive = async (answer: Answer) => {
    answerWrites(answer);
    render(<LifecycleHarness />);
    press("Review archive");
  };
  const cancellation = async (answer: Answer) => {
    answerWrites(answer);
    render(<LifecycleHarness />);
    fireEvent.change(screen.getByLabelText("Cancellation reason"), { target: { value: "Left" } });
    press("Request cancellation");
  };
  const unarchive = async (answer: Answer) => {
    answerWrites(answer);
    render(<LifecycleHarness />);
    press("Unarchive");
  };

  describe("requesting an archive", () => {
    itWordsA403Save({ submit: archive });
    itShowsEveryRefusal({ submit: archive, fallback: "Failed to request archive" });
  });
  describe("reviewing an archive request", () => {
    itWordsA403Save({ submit: reviewArchive });
    itShowsEveryRefusal({ submit: reviewArchive, fallback: "Failed to review archive request" });
  });
  describe("requesting a cancellation", () => {
    itWordsA403Save({ submit: cancellation });
    itShowsEveryRefusal({ submit: cancellation, fallback: "Failed to request cancellation" });
  });
  describe("unarchiving", () => {
    itWordsA403Save({ submit: unarchive });
    itShowsEveryRefusal({ submit: unarchive, fallback: "Failed to unarchive member" });
  });
});

function RelationshipsHarness() {
  const [, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { handleUnlinkDependent } = useMemberRelationships({
    fetchMember: ignore,
    setLoading,
    setRelationshipError: setError as Dispatch<SetStateAction<string>>,
  });
  return (
    <>
      <p>{error}</p>
      <button onClick={() => void handleUnlinkDependent("parent-1", "child-1", "Kit")}>Unlink</button>
    </>
  );
}

describe("unlinking a dependant", () => {
  const unlink = async (answer: Answer) => {
    answerWrites(answer);
    render(<RelationshipsHarness />);
    press("Unlink");
  };
  itWordsA403Save({ submit: unlink });
  itShowsEveryRefusal({ submit: unlink, fallback: "Failed to remove parent/dependant link" });
});

function ParentLinkHarness() {
  const [, setLoading] = useState(false);
  const [relationshipError, setRelationshipError] = useState("");
  const link = useMemberParentLink({
    member,
    fetchMember: ignore,
    setLoading,
    setRelationshipError,
  });
  const parent = {
    id: "parent-1",
    firstName: "Pat",
    lastName: "Parent",
    email: "pat@example.test",
    ageTier: "ADULT",
    active: true,
    canLogin: true,
    dateOfBirth: null,
    familyGroups: [],
  };
  return (
    <>
      <p>{link.parentLinkError || relationshipError}</p>
      <button onClick={() => link.selectLinkParent(parent as never)}>Pick parent</button>
      <button onClick={() => void link.handleLinkParent()}>Link parent</button>
    </>
  );
}

describe("linking a parent", () => {
  const linkParent = async (answer: Answer) => {
    answerWrites(answer);
    render(<ParentLinkHarness />);
    press("Pick parent");
    press("Link parent");
  };
  itWordsA403Save({ submit: linkParent });
  itShowsEveryRefusal({ submit: linkParent, fallback: "Failed to link parent" });
});

function DependentHarness() {
  const [, setLoading] = useState(false);
  const dialog = useMemberDependentDialog({ member, fetchMember: ignore, setLoading });
  const child = {
    id: "child-1",
    firstName: "Kit",
    lastName: "Child",
    email: "kit@example.test",
    ageTier: "ADULT",
    active: true,
    canLogin: true,
    dateOfBirth: null,
    parentLinks: [],
  };
  return (
    <>
      <p>{dialog.dependentFormError}</p>
      <button onClick={() => void dialog.handleCreateDependent()}>Create dependent</button>
      <button onClick={() => dialog.selectLinkDependent(child as never)}>Pick dependent</button>
      <button onClick={() => void dialog.handleLinkDependent()}>Link dependent</button>
    </>
  );
}

describe("adding a dependent", () => {
  const create = async (answer: Answer) => {
    answerWrites(answer);
    render(<DependentHarness />);
    press("Create dependent");
  };
  const linkExisting = async (answer: Answer) => {
    answerWrites(answer);
    render(<DependentHarness />);
    press("Pick dependent");
    press("Link dependent");
  };

  describe("creating one", () => {
    itWordsA403Save({ submit: create });
    itShowsEveryRefusal({ submit: create, fallback: "Failed to create dependent" });

    it("lists each refused field on its own line for a 422", async () => {
      await create(() =>
        Response.json(
          { error: "Validation failed", details: { dateOfBirth: ["Invalid date format"], email: ["Invalid email address"] } },
          { status: 422 },
        ),
      );
      const text = (await screen.findByText(/Date of birth: Invalid date format/)).textContent;
      expect(text).toBe("Date of birth: Invalid date format\nEmail: Invalid email address");
    });

    it("keeps a worded 403 even when the body also carries field details", async () => {
      await create(() =>
        Response.json(
          { error: "Confirm it's you before continuing.", details: { email: ["Invalid"] } },
          { status: 403 },
        ),
      );
      expect(await screen.findByText("Confirm it's you before continuing.")).toBeInTheDocument();
    });
  });

  describe("linking an existing member", () => {
    itWordsA403Save({ submit: linkExisting });
    itShowsEveryRefusal({ submit: linkExisting, fallback: "Failed to link dependent" });
  });
});

function GroupEditHarness() {
  const edit = useMemberGroupEdit<{ name: string }>({
    memberId: "member-1",
    buildForm: () => ({ name: "Kit" }),
    buildPayload: (form) => form,
    successMessage: "Saved",
    onSaved: ignore,
  });
  return (
    <>
      <p>{edit.error}</p>
      <button onClick={edit.startEdit}>Edit</button>
      <button onClick={() => void edit.save()}>Save</button>
    </>
  );
}

describe("saving a member group card", () => {
  const save = async (answer: Answer) => {
    answerWrites(answer);
    render(<GroupEditHarness />);
    press("Edit");
    press("Save");
  };

  itWordsA403Save({ submit: save });
  itShowsEveryRefusal({ submit: save, fallback: "Save failed" });

  it("lists each refused field on its own line for a 422", async () => {
    await save(() =>
      Response.json(
        { error: "Validation failed", details: { dateOfBirth: ["Invalid date format"] } },
        { status: 422 },
      ),
    );
    expect(await screen.findByText("Date of birth: Invalid date format")).toBeInTheDocument();
  });

  it("shows the card's own message for a 500 that carries a sentence", async () => {
    await save(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Save failed")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});
