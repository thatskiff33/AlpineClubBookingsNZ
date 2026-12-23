// @vitest-environment jsdom

/**
 * A refused modules load or save says why (#4976, ALP-589).
 *
 * Both parsed every reply as JSON and showed `err.message`, so an HTML 502
 * from the proxy read as a JSON parse error and a dropped connection as
 * "Failed to fetch". Both now use the shared response reader and throw an
 * `ApiRefusalError`. A refused load or save reads the one way every admin
 * screen does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared save reason (or, on the load, the page's own view-forbidden sentence),
 * never the raw word "Forbidden".
 */

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import { MODULE_KEYS, type ModuleSettingsValues } from "@/config/modules";

// The page refreshes the admin layout after a save (#5091), so it needs a router.
const mocks = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

import AdminModulesPage from "../page";

const settings = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as ModuleSettingsValues;
const key = MODULE_KEYS[0];

const payload = {
  settings,
  modules: [
    {
      key,
      label: "First module",
      description: "The module these cases toggle.",
      adminEnabled: true,
      effectiveEnabled: true,
      readiness: { status: "ready", message: "First module is enabled.", dependencies: [] },
    },
  ],
  updatedAt: null,
  updatedByMemberId: null,
};

type Answer = () => Response | Promise<Response>;

function installFetch({ load, save }: { load?: Answer; save?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return (save ?? (() => Response.json({ ...payload, settings: { ...settings, [key]: false } })))();
      }
      return (load ?? (() => Response.json(payload)))();
    }),
  );
}

async function turnTheModuleOffAndSave() {
  render(<AdminModulesPage />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "First module" }));
  fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
}

describe("modules page refusals", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    mocks.refresh.mockReset();
  });
  afterEach(() => {
    cleanup();
  });

  describe("loading the modules", () => {
    const submit = async (answer: Answer) => {
      installFetch({ load: answer });
      render(<AdminModulesPage />);
    };
    itShowsEveryRefusal({ fallback: "Failed to load modules", submit });
    itKeepsAWordedForbiddenLoad({ submit });
    itWordsABareForbiddenLoad({
      submit,
      viewForbidden:
        "Your admin role cannot view the module settings. Support view access is required. Refresh the page to see the latest permissions.",
    });
  });

  describe("saving the modules", () => {
    itShowsEveryRefusal({
      fallback: "Failed to save modules",
      submit: async (answer) => {
        installFetch({ save: answer });
        await turnTheModuleOffAndSave();
      },
    });

    itWordsA403Save({
      submit: async (answer) => {
        installFetch({ save: answer });
        await turnTheModuleOffAndSave();
      },
    });

    it("says so after a successful save", async () => {
      installFetch({});
      await turnTheModuleOffAndSave();

      expect(await screen.findByText("Module settings saved.")).toBeInTheDocument();
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });
  });
});
