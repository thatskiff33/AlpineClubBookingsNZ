// @vitest-environment jsdom

/**
 * A refused page-content load, page write or inline image write reads the one
 * way every admin screen does (#5347): a worded 403 keeps its own sentence, a
 * bare 403 shows the shared reason on a write and the panel's own "cannot view"
 * sentence on the load (never the raw word "Forbidden"), a 4xx shows the
 * route's sentence and a 5xx or unreadable reply shows the panel's own message.
 * A page write's 403 also raises the standing notice, and a 401 (a lapsed
 * sign-in) never blames the officer's role (#6011).
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: async () => true, prompt: vi.fn(), confirmDialog: null }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));

// The officer `routeDenial` asks the real route and guard as.
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "officer-1" } }) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: {
      findUnique: async () => ({
        active: true,
        canLogin: true,
        forcePasswordChange: false,
        role: "MEMBER",
        accessRoles: [{ role: "ADMIN_MEMBERSHIP" }],
      }),
    },
  },
}));

import { NextRequest } from "next/server";
import { PageContentPanel, WysiwygEditor } from "@/components/admin/page-content-panel";

type Answer = () => Response | Promise<Response>;
type Request = { url: string; method: string };

const PAGE = {
  id: "p1",
  slug: "trip-reports",
  caption: "Caption",
  menuTitle: "Trip Reports",
  title: "Trip Reports",
  headerText: "",
  path: "/trip-reports",
  sortOrder: 100,
  contentHtml: "<p>Body</p>",
  published: true,
  updatedAt: null,
  updatedByMemberId: null,
};
const IMAGE = {
  id: "img-1",
  filename: "photo.png",
  url: "/api/images/img-1",
  contentType: "image/png",
  byteSize: 1234,
  altText: null,
  width: 64,
  height: 32,
  createdAt: "2026-06-12T00:00:00.000Z",
};
const LOAD_VIEW_FORBIDDEN =
  "Your admin role cannot view the editable pages. Content view access is required. Refresh the page to see the latest permissions.";

/** Answers the request `target` picks with `answer`; every read succeeds. */
function stubFetch(target: (request: Request) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = { url: String(input).split("?")[0], method: init?.method ?? "GET" };
      if (target(request)) return answer();
      if (request.url === "/api/admin/page-content") return Response.json({ pages: [PAGE] });
      if (request.url.startsWith("/api/admin/image-library")) {
        return Response.json({ images: [IMAGE], total: 1, page: 1, pageSize: 100 });
      }
      if (request.url.startsWith("/api/admin/site-images")) return Response.json({ images: [] });
      return Response.json({});
    }),
  );
}

const isPageWrite = (method: string) => ({ url, method: m }: Request) =>
  url === "/api/admin/page-content" && m === method;

async function press(target: (request: Request) => boolean, answer: Answer, name: string | RegExp) {
  stubFetch(target, answer);
  render(<PageContentPanel />);
  fireEvent.click(await screen.findByRole("button", { name }));
}

async function hide(answer: Answer) {
  await press(isPageWrite("PATCH"), answer, /Hide/);
}

async function removePage(answer: Answer) {
  await press(isPageWrite("DELETE"), answer, "Delete");
}

async function savePage(answer: Answer) {
  await press(isPageWrite("PUT"), answer, "Edit Trip Reports");
  fireEvent.click(await screen.findByRole("button", { name: "Save" }));
}

async function createPage(answer: Answer) {
  await press(isPageWrite("POST"), answer, /Add Page/);
  fireEvent.change(await screen.findByLabelText("Page title"), { target: { value: "Snow" } });
  fireEvent.change(screen.getByLabelText("Slug"), { target: { value: "snow" } });
  fireEvent.click(screen.getByRole("button", { name: "Create Page" }));
}

async function uploadImage(answer: Answer) {
  stubFetch(({ url, method }) => url === "/api/admin/image-library" && method === "POST", answer);
  render(<WysiwygEditor value="" onChange={() => {}} />);
  fireEvent.mouseDown(screen.getByText("Image"));
  await screen.findByText("photo.png");
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(["png"], "new.png", { type: "image/png" })] } });
}

async function deleteImage(answer: Answer) {
  stubFetch(({ url, method }) => url === "/api/admin/image-library/img-1" && method === "DELETE", answer);
  render(<WysiwygEditor value="" onChange={() => {}} />);
  fireEvent.mouseDown(screen.getByText("Image"));
  fireEvent.click(await screen.findByLabelText("Delete photo.png"));
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("page content panel: a refused load", () => {
  const submit = async (answer: Answer) => {
    stubFetch(({ url, method }) => url === "/api/admin/page-content" && method === "GET", answer);
    render(<PageContentPanel />);
  };
  itShowsEveryRefusal({ submit, fallback: "Failed to load editable pages" });
  itWordsABareForbiddenLoad({ submit, viewForbidden: LOAD_VIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit });
});

describe.each([
  ["hiding a page", hide, "Failed to update page visibility"],
  ["deleting a page", removePage, "Failed to delete page"],
  ["saving page content", savePage, "Failed to save page content"],
  ["creating a page", createPage, "Failed to create page"],
  ["uploading an image", uploadImage, "Failed to upload image"],
  ["deleting an image", deleteImage, "Failed to delete image"],
])("page content panel: %s refused", (_label, submit, fallback) => {
  itShowsEveryRefusal({ submit, fallback });
  itWordsA403Save({ submit });
});

/** What the real page-content route answers an officer who may not save pages. */
async function routeDenial(): Promise<Response> {
  const { PUT } = await import("@/app/api/admin/page-content/route");
  return PUT(new NextRequest("http://localhost/api/admin/page-content", { method: "PUT", body: "{}" }));
}

describe("page content panel: an officer with no Website permission saves a page", () => {
  it("reads that their role cannot, in the standing notice and the toast, never a bare word", async () => {
    await savePage(routeDenial);

    await waitFor(() => expect(screen.getAllByText(ADMIN_FORBIDDEN_SAVE_REASON)).toHaveLength(2));
    expect(screen.queryByText(/^(Unauthorized|Forbidden)$/)).not.toBeInTheDocument();
  });

  it("does not blame their role when the sign-in has lapsed", async () => {
    await savePage(() => Response.json({ error: "Unauthorized" }, { status: 401 }));

    expect(await screen.findByText("Unauthorized")).toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });
});
