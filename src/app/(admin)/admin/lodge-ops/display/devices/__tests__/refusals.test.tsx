// @vitest-environment jsdom

/**
 * A refused display-device write reads the one way every admin write does
 * (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason (never the raw word "Forbidden"), a 4xx shows the route's sentence,
 * and a 5xx or an unreadable reply shows the page's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import DevicesPage from "../page";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;

const DEVICE = {
  id: "device-1", name: "Lobby TV", lodgeId: "lodge-1", lodgeName: "Main Lodge",
  templateId: null, templateName: null, pollSeconds: null, paired: false,
  pairingArmedUntil: "2099-01-01T00:00:00.000Z", lastSeenAt: null, revoked: false,
};

function stub(isWrite: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (isWrite(url, method)) return answer();
    if (url === "/api/admin/display/devices") return Response.json({ devices: [DEVICE] });
    if (url === "/api/admin/display/templates") return Response.json({ templates: [{ id: "t-1", name: "Board" }] });
    if (url === "/api/admin/lodges") return Response.json({ lodges: [{ id: "lodge-1", name: "Main Lodge" }] });
    throw new Error(url);
  }));
}

async function create(answer: Answer) {
  stub((url, method) => url === "/api/admin/display/devices" && method === "POST", answer);
  render(<DevicesPage />);
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Bar TV" } });
  fireEvent.click(await screen.findByRole("button", { name: "Create device" }));
}

async function pair(answer: Answer) {
  stub((url) => url.endsWith("/pairing"), answer);
  render(<DevicesPage />);
  fireEvent.change(await screen.findByLabelText("Pairing code for Lobby TV"), { target: { value: "ABCDEF" } });
  fireEvent.click(await screen.findByRole("button", { name: "Pair" }));
}

async function assign(answer: Answer) {
  stub((url, method) => url === "/api/admin/display/devices/device-1" && method === "PATCH", answer);
  render(<DevicesPage />);
  fireEvent.change(await screen.findByLabelText("Template"), { target: { value: "template:t-1" } });
}

async function revoke(answer: Answer) {
  stub((url) => url.endsWith("/revoke"), answer);
  render(<DevicesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("display devices: creating a device is refused", () => {
  itWordsA403Save({ submit: create });
  it("shows the page's own sentence for an HTML 502", async () => {
    await create(() => htmlErrorPage(502));
    expect(await screen.findByText("Could not create the device")).toBeInTheDocument();
  });
});

describe("display devices: pairing is refused", () => {
  itWordsA403Save({ submit: pair });
  it("shows the route's own sentence for a 4xx", async () => {
    await pair(() => Response.json({ error: "That code has expired." }, { status: 400 }));
    expect(await screen.findByText("That code has expired.")).toBeInTheDocument();
  });
  it("shows the page's own sentence for an HTML 502", async () => {
    await pair(() => htmlErrorPage(502));
    expect(await screen.findByText("Pairing failed")).toBeInTheDocument();
  });
});

describe("display devices: assigning a template is refused", () => {
  itWordsA403Save({ submit: assign });
});

describe("display devices: revoking a device is refused", () => {
  itWordsA403Save({ submit: revoke });
  it("shows the route's own sentence for a 4xx", async () => {
    await revoke(() => Response.json({ error: "Already revoked." }, { status: 409 }));
    expect(await screen.findByText("Already revoked.")).toBeInTheDocument();
  });
  it("shows the page's own sentence for an HTML 502", async () => {
    await revoke(() => htmlErrorPage(502));
    expect(await screen.findByText("Could not revoke the device")).toBeInTheDocument();
  });
});

