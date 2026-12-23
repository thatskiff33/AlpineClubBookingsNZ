// @vitest-environment jsdom

/**
 * The one Anthropic API key card (ALP-908). The contract a page relies on: the
 * slot alone decides which encrypted row a save writes, the typed key never
 * reaches the markup, and only a Full Admin is offered a field at all.
 */

import { ANTHROPIC_KEY_REENTRY_CAUSE } from "@/lib/anthropic-key-slots";
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_KEY_SLOTS, type AnthropicKeySlot } from "@/lib/anthropic-key-slots";
import { AnthropicApiKeyCard } from "../anthropic-api-key-card";

// An obviously fake key: never a real one, here or anywhere in a test.
const FAKE_KEY = "sk-ant-FAKE-test-only-0000000000";

const session = vi.hoisted(() => ({
  current: {
    data: { user: { accessRoles: ["ADMIN"], canLogin: true } } as unknown,
    status: "authenticated" as "authenticated" | "loading",
  },
}));
vi.mock("next-auth/react", () => ({ useSession: () => session.current }));

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

function asFullAdmin() {
  session.current = {
    data: { user: { accessRoles: ["ADMIN"], canLogin: true } },
    status: "authenticated",
  };
}

function asSupportEditor() {
  session.current = {
    data: {
      user: {
        accessRoles: ["USER"],
        canLogin: true,
        adminPermissionMatrix: { support: "edit" },
      },
    },
    status: "authenticated",
  };
}

function okFetch() {
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as Response);
}

beforeEach(() => {
  asFullAdmin();
  refresh.mockReset();
  vi.stubGlobal("fetch", okFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SLOTS = Object.keys(ANTHROPIC_KEY_SLOTS) as AnthropicKeySlot[];

describe.each(SLOTS)("AnthropicApiKeyCard, %s slot", (slot) => {
  const ownProvider = ANTHROPIC_KEY_SLOTS[slot];
  const otherProviders = SLOTS.filter((other) => other !== slot).map(
    (other) => ANTHROPIC_KEY_SLOTS[other],
  );

  it("saves under its own provider only, then empties the field and refreshes the page", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(
      <AnthropicApiKeyCard slot={slot} initialState="not_configured" keySetAt={null} />,
    );
    expect(screen.getByText("Not configured")).toBeTruthy();

    const input = screen.getByLabelText("API key") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: `  ${FAKE_KEY}  ` } });
    // Typed, the key is the element's property only, never markup.
    expect(container.outerHTML).not.toContain(FAKE_KEY);
    fireEvent.click(screen.getByRole("button", { name: "Save API key" }));

    await screen.findByText(/write-only and never shown/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/admin/integrations/credentials");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      provider: ownProvider,
      key: "api_key",
      value: FAKE_KEY,
    });
    for (const other of otherProviders) expect(init.body as string).not.toContain(`"${other}"`);

    expect(input.value).toBe("");
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.getByText(/Key last set/)).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(container.outerHTML).not.toContain(FAKE_KEY);
  });

  it("keeps the key out of the markup when the save is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Could not store the API key." }), { status: 400 }),
      ),
    );
    const { container } = render(
      <AnthropicApiKeyCard slot={slot} initialState="not_configured" keySetAt={null} />,
    );
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: FAKE_KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Save API key" }));

    await screen.findByText("Could not store the API key.");
    expect(screen.getByText("Not configured")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
    expect(container.outerHTML).not.toContain(FAKE_KEY);
  });

  it("refuses an empty key without posting", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(<AnthropicApiKeyCard slot={slot} initialState="not_configured" keySetAt={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Save API key" }));
    await screen.findByText(/Enter your Anthropic API key/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a view-only officer the state and the reason, and no field or button", () => {
    asSupportEditor();
    const { container } = render(
      <AnthropicApiKeyCard
        slot={slot}
        initialState="saved"
        keySetAt="2026-06-30T22:00:00.000Z"
      />,
    );
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.getByText(/Key last set/)).toBeTruthy();
    expect(screen.getByText(/needs Full Admin access/)).toBeTruthy();
    expect(container.querySelector("input")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the state alone while the session is resolving", () => {
    session.current = { data: null, status: "loading" };
    const { container } = render(
      <AnthropicApiKeyCard slot={slot} initialState="needs_reentry" keySetAt={null} />,
    );
    expect(screen.getByText("Re-enter required")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/could not be decrypted/);
    // One wording for the cause, shared with the Diagnostics status item (ALP-947).
    expect(screen.getByRole("alert").textContent).toContain(ANTHROPIC_KEY_REENTRY_CAUSE);
    expect(container.querySelector("input")).toBeNull();
    expect(screen.queryByText(/needs Full Admin access/)).toBeNull();
  });
});

describe("the Diagnostics card's setup sentence (ALP-947)", () => {
  // Since ALP-944 the read-only database login limits record lookups only; the
  // verdict and general questions do not wait for it, so the card must not say the
  // product answers nothing until it is set up.
  it("does not make the read-only database role a precondition for answering", () => {
    render(<AnthropicApiKeyCard slot="diagnostics" initialState="saved" keySetAt={null} />);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/before it answers anything[^.]*database/i);
    expect(text).not.toMatch(/database role before it answers/i);
    expect(text).toContain("a monthly budget above zero before it answers anything");
    expect(text).toContain("general questions are answered without it");
  });
});

describe("AnthropicApiKeyCard props", () => {
  it("takes a slot, never a provider", () => {
    render(
      // @ts-expect-error a page names its slot; the provider is the card's to derive.
      <AnthropicApiKeyCard slot="diagnostics" provider="anthropic" initialState="saved" keySetAt={null} />,
    );
    // The stray prop changes nothing: a save still goes to the slot's provider.
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("imports no server module that could hand it a key value", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "anthropic-api-key-card.tsx"),
      "utf8",
    );
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)];
    const valueImports = imports.filter(([, typeOnly]) => !typeOnly).map(([, , from]) => from);
    expect(valueImports).not.toContain("@/lib/ai-assistant-config");
    expect(valueImports).not.toContain("@/lib/ai-diagnostics-config");
    expect(valueImports).not.toContain("@/lib/integration-credentials");
    expect(valueImports).toContain("@/lib/anthropic-key-slots");
  });
});
