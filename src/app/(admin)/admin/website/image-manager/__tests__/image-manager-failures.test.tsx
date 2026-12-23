// @vitest-environment jsdom

/**
 * A refused upload or folder action says why (#4976, ALP-589).
 *
 * The upload parsed the reply as JSON with no catch, and the folder actions
 * parsed a refusal the same way, so an HTML 502 from the proxy read as a JSON
 * parse error and a dropped connection as "Failed to fetch" — or, for a
 * folder action, "An error occurred". A 403 still raises the forbidden-save
 * notice.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itShowsEveryRefusal, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);

import { ImageManagerClient } from "../image-manager-client";

type Answer = () => Response | Promise<Response>;

type Answers = {
  upload?: Answer;
  deleteFolder?: Answer;
  createFolder?: Answer;
  renameFolder?: Answer;
  deleteImage?: Answer;
};

const IMAGE = { filename: "hut.png", url: "/images/hut.png", byteSize: 2048, modifiedAt: "2026-06-01T00:00:00.000Z" };

function installFetch({ upload, deleteFolder, createFolder, renameFolder, deleteImage }: Answers) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/admin/image-manager/upload") {
      return (upload ?? (() => Response.json({ results: [{ filename: "hut.png", ok: true }] })))();
    }
    if (url === "/api/admin/image-manager/directories" && init?.method === "DELETE") {
      return (deleteFolder ?? (() => Response.json({ ok: true })))();
    }
    if (url === "/api/admin/image-manager/directories" && init?.method === "POST") {
      return (createFolder ?? (() => Response.json({ ok: true }, { status: 201 })))();
    }
    if (url === "/api/admin/image-manager/directories" && init?.method === "PATCH") {
      return (renameFolder ?? (() => Response.json({ ok: true })))();
    }
    if (url.startsWith("/api/admin/image-manager/directories")) {
      return Response.json({ directories: ["", "photos"] });
    }
    if (url === "/api/admin/image-manager/images" && init?.method === "DELETE") {
      return (deleteImage ?? (() => Response.json({ ok: true })))();
    }
    return Response.json({ images: [IMAGE] });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function uploadAnImage() {
  const { container } = render(<ImageManagerClient />);
  await screen.findByRole("button", { name: "photos" });
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(["png"], "hut.png", { type: "image/png" })] } });
}

async function deleteTheFolder() {
  render(<ImageManagerClient />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete folder photos" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Folder" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
}

async function createAFolder() {
  render(<ImageManagerClient />);
  await screen.findByRole("button", { name: "photos" });
  fireEvent.click(screen.getByRole("button", { name: "New" }));
  const dialog = await screen.findByRole("dialog", { name: "New Folder" });
  fireEvent.change(within(dialog).getByPlaceholderText("Folder name"), { target: { value: "huts" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
}

async function renameTheFolder() {
  render(<ImageManagerClient />);
  fireEvent.click(await screen.findByRole("button", { name: "Rename folder photos" }));
  const dialog = await screen.findByRole("dialog", { name: "Rename Folder" });
  fireEvent.change(within(dialog).getByPlaceholderText("New folder name"), { target: { value: "snow" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
}

async function deleteTheImage() {
  render(<ImageManagerClient />);
  fireEvent.click(await screen.findByTitle("Delete hut.png"));
  const dialog = await screen.findByRole("dialog", { name: "Delete Image" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
}

const imageLoads = (fetchMock: ReturnType<typeof installFetch>) =>
  fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/api/admin/image-manager/images"));
const directoryLoads = (fetchMock: ReturnType<typeof installFetch>) =>
  fetchMock.mock.calls.filter(([input, init]) => String(input).startsWith("/api/admin/image-manager/directories") && !init?.method);

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("image manager refusals", () => {
  describe("uploading an image", () => {
    itShowsEveryRefusal({
      fallback: "Upload failed",
      submit: async (answer) => {
        installFetch({ upload: answer });
        await uploadAnImage();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ upload: answer });
        await uploadAnImage();
      },
    });

    it("reloads the gallery on success", async () => {
      const fetchMock = installFetch({});
      await uploadAnImage();

      expect(await screen.findByText("1 image uploaded")).toBeInTheDocument();
      await waitFor(() => expect(imageLoads(fetchMock)).toHaveLength(2));
    });
  });

  describe("deleting a folder", () => {
    itShowsEveryRefusal({
      fallback: "Failed to delete directory",
      submit: async (answer) => {
        installFetch({ deleteFolder: answer });
        await deleteTheFolder();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ deleteFolder: answer });
        await deleteTheFolder();
      },
    });

    it("raises the forbidden-save notice for a 403", async () => {
      installFetch({ deleteFolder: () => Response.json({ error: "Forbidden" }, { status: 403 }) });
      await deleteTheFolder();

      expect(await screen.findByText(ADMIN_FORBIDDEN_SAVE_REASON, { exact: false })).toBeInTheDocument();
    });

    it("reloads the folders on success", async () => {
      const fetchMock = installFetch({});
      await deleteTheFolder();

      expect(await screen.findByText("Directory deleted")).toBeInTheDocument();
      await waitFor(() => expect(directoryLoads(fetchMock)).toHaveLength(2));
    });
  });

  describe("creating a folder", () => {
    itShowsEveryRefusal({
      fallback: "Failed to create directory",
      submit: async (answer) => {
        installFetch({ createFolder: answer });
        await createAFolder();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ createFolder: answer });
        await createAFolder();
      },
    });

    it("raises the forbidden-save notice for a 403", async () => {
      installFetch({ createFolder: () => Response.json({ error: "Forbidden" }, { status: 403 }) });
      await createAFolder();

      expect(await screen.findByText(ADMIN_FORBIDDEN_SAVE_REASON, { exact: false })).toBeInTheDocument();
    });

    it("reloads the folders on success", async () => {
      const fetchMock = installFetch({});
      await createAFolder();

      expect(await screen.findByText("Directory created")).toBeInTheDocument();
      await waitFor(() => expect(directoryLoads(fetchMock)).toHaveLength(2));
    });
  });

  describe("renaming a folder", () => {
    itShowsEveryRefusal({
      fallback: "Failed to rename directory",
      submit: async (answer) => {
        installFetch({ renameFolder: answer });
        await renameTheFolder();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ renameFolder: answer });
        await renameTheFolder();
      },
    });

    it("reloads the folders on success", async () => {
      const fetchMock = installFetch({});
      await renameTheFolder();

      expect(await screen.findByText("Directory renamed")).toBeInTheDocument();
      await waitFor(() => expect(directoryLoads(fetchMock)).toHaveLength(2));
    });
  });

  describe("deleting an image", () => {
    itShowsEveryRefusal({
      fallback: "Failed to delete image",
      submit: async (answer) => {
        installFetch({ deleteImage: answer });
        await deleteTheImage();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ deleteImage: answer });
        await deleteTheImage();
      },
    });

    it("reloads the gallery on success", async () => {
      const fetchMock = installFetch({});
      await deleteTheImage();

      expect(await screen.findByText("Image deleted")).toBeInTheDocument();
      const galleryReads = () =>
        fetchMock.mock.calls.filter(
          ([input, init]) => String(input).startsWith("/api/admin/image-manager/images") && !init?.method,
        );
      await waitFor(() => expect(galleryReads()).toHaveLength(2));
    });
  });
});
