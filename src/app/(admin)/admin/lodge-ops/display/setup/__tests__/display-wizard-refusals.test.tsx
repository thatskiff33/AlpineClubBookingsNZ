// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WizardStepHelpers } from "@/components/admin/integration-wizard";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  bareForbiddenReply,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import type { DisplayWizardContext } from "../display-wizard-state";
import { ConfigStep, ModuleStep, PairStep } from "../display-wizard-steps";

// #5347: every write in the display wizard words a refusal the same way — a
// worded 403 keeps its own sentence, a bare 403 gets the shared reason, and a
// 5xx shows the step's own message.

const editAccess = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: (area: string) => editAccess.value[area],
  ADMIN_VIEW_ONLY_ACTION_REASON: "view only",
}));

const WORDED = "Confirm it's you before continuing.";

function makeContext(
  overrides: Partial<DisplayWizardContext> = {},
): DisplayWizardContext {
  return {
    moduleEnabled: false,
    templates: [
      {
        id: "tpl-1",
        key: "everyday-board",
        name: "Everyday board",
        layout: { id: "lay-1", key: "everyday-board", name: "Everyday board" },
        deviceCount: 0,
      },
    ],
    devices: [],
    lodges: [{ id: "lodge-1", name: "Ruapehu Lodge" }],
    lodgeId: "lodge-1",
    lodgeConfig: {
      lodgeId: "lodge-1",
      lodgeName: "Ruapehu Lodge",
      displayConfig: { "wifi-name": "RUAPEHU-GUEST" },
      unrepresentableConfigKeys: [],
      displayNotice: null,
    },
    loaded: true,
    moduleBlockedReads: false,
    ...overrides,
  };
}

function makeHelpers(): WizardStepHelpers {
  return {
    canEdit: true,
    refresh: vi.fn(),
    goNext: vi.fn(),
    isVerified: false,
    optional: false,
    acknowledged: false,
    skip: vi.fn(),
    reportSaving: vi.fn(),
    ancestorRendersViewOnlyBanner: true,
  };
}

type Route = (url: string, method: string) => Response | Promise<Response> | undefined;

function stubFetch(route: Route) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await route(String(input), init?.method ?? "GET");
      return response ?? Response.json({ ok: true });
    }),
  );
}

beforeEach(() => {
  editAccess.value = { lodge: true, support: true };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("module step refusals", () => {
  describe("the current-settings read", () => {
    itWordsA403Save({
      submit: async (reply) => {
        stubFetch((url) => (url === "/api/admin/modules" ? reply() : undefined));
        render(<ModuleStep context={makeContext()} helpers={makeHelpers()} />);
        fireEvent.click(
          screen.getByRole("button", { name: /turn the module on/i }),
        );
      },
    });
  });

  describe("the modules save", () => {
    itWordsA403Save({
      submit: async (reply) => {
        stubFetch((url, method) => {
          if (url !== "/api/admin/modules") return undefined;
          return method === "PUT" ? reply() : Response.json({ chores: true });
        });
        render(<ModuleStep context={makeContext()} helpers={makeHelpers()} />);
        fireEvent.click(
          screen.getByRole("button", { name: /turn the module on/i }),
        );
      },
    });

    it("shows the step's own message on a 500, not the server's text", async () => {
      stubFetch((url, method) => {
        if (url !== "/api/admin/modules") return undefined;
        return method === "PUT"
          ? Response.json({ error: "stack trace" }, { status: 500 })
          : Response.json({ chores: true });
      });
      render(<ModuleStep context={makeContext()} helpers={makeHelpers()} />);
      fireEvent.click(
        screen.getByRole("button", { name: /turn the module on/i }),
      );
      expect(await screen.findByText("Could not turn the module on.")).toBeTruthy();
      expect(screen.queryByText("stack trace")).toBeNull();
    });
  });
});

describe("lodge details step refusals", () => {
  itWordsA403Save({
    submit: async (reply) => {
      stubFetch((url) =>
        url === "/api/admin/display/lodge-config" ? reply() : undefined,
      );
      render(<ConfigStep context={makeContext()} helpers={makeHelpers()} />);
      fireEvent.change(screen.getByLabelText(/Wi-Fi password/i), {
        target: { value: "kea2026" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /save lodge details/i }),
      );
    },
  });
});

function pair(chosenTemplateId: string | null = null) {
  render(
    <PairStep
      context={makeContext({ moduleEnabled: true })}
      helpers={makeHelpers()}
      chosenTemplateId={chosenTemplateId}
      onChoose={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText(/code on the tv/i), {
    target: { value: "K7DPQM" },
  });
  fireEvent.click(screen.getByRole("button", { name: /pair this screen/i }));
}

const created = () => Response.json({ device: { id: "dev-9" } });

describe("pairing step refusals", () => {
  describe("creating the screen record", () => {
    itWordsA403Save({
      submit: async (reply) => {
        stubFetch((url, method) =>
          url === "/api/admin/display/devices" && method === "POST"
            ? reply()
            : undefined,
        );
        pair();
      },
    });
  });

  describe("arming the code", () => {
    itWordsA403Save({
      submit: async (reply) => {
        stubFetch((url, method) => {
          if (url === "/api/admin/display/devices" && method === "POST") {
            return created();
          }
          return url.endsWith("/pairing") ? reply() : undefined;
        });
        pair();
      },
    });
  });

  describe("binding the chosen board", () => {
    function bindWith(reply: () => Response) {
      stubFetch((url, method) => {
        if (url === "/api/admin/display/devices" && method === "POST") {
          return created();
        }
        return method === "PATCH" ? reply() : undefined;
      });
      pair("tpl-1");
    }

    it("keeps a worded 403's sentence and says the board was not set", async () => {
      bindWith(() => Response.json({ error: WORDED }, { status: 403 }));
      await waitFor(() => {
        expect(
          screen.getByText(
            `${WORDED} The screen was not set to show Everyday board.`,
          ),
        ).toBeTruthy();
      });
    });

    it("ends a worded 403 that lacks a full stop before saying the board was not set", async () => {
      bindWith(() => Response.json({ error: "You may not change boards" }, { status: 403 }));
      expect(
        await screen.findByText(
          "You may not change boards. The screen was not set to show Everyday board.",
        ),
      ).toBeTruthy();
    });

    it("gives a bare 403 the shared reason, never the raw word", async () => {
      bindWith(bareForbiddenReply);
      await waitFor(() => {
        expect(
          screen.getByText(
            `${ADMIN_FORBIDDEN_SAVE_REASON} The screen was not set to show Everyday board.`,
          ),
        ).toBeTruthy();
      });
      expect(screen.queryByText(/Forbidden/)).toBeNull();
    });

    it("shows the step's own message on a 500", async () => {
      bindWith(() => Response.json({ error: "stack trace" }, { status: 500 }));
      expect(
        await screen.findByText(
          /The board could not be assigned to this screen\. Pairing carried on/,
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/stack trace/)).toBeNull();
    });
  });
});
