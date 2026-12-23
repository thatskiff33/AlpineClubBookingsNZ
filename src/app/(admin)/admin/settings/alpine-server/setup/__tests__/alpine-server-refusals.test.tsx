// @vitest-environment jsdom

/**
 * A refused Alpine server setup write reads the one way every admin write does
 * (#5347). Saving the address or key and linking lodges are Full-Admin writes,
 * so a bare 403 says they need Full Admin access; switching Other Clubs on or
 * off and syncing are finance edits, so a bare 403 shows the shared reason. A
 * worded 403 keeps its own sentence; a 4xx shows the route's sentence and a 5xx
 * the screen's own message; never the raw word "Forbidden".
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "admin-1", accessRoles: ["ADMIN"] } },
  }),
}));
vi.mock("@/components/club-time-provider", () => ({
  useClubTime: () => ({ instantDateTime: () => "a date" }),
}));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
// Radix Select does not open in jsdom: a native select keeps the lodge dialog usable.
vi.mock("@/components/ui/select", async () => {
  const { Children, isValidElement } = await import("react");
  type Props = { id?: string; value?: string; disabled?: boolean; children?: React.ReactNode };
  const SelectTrigger: (props: Props) => null = () => null;
  return {
    Select: ({ value, onValueChange, disabled, children }: Props & { onValueChange?: (value: string) => void }) => {
      const kids = Children.toArray(children);
      const trigger = kids.find((kid) => isValidElement(kid) && kid.type === SelectTrigger);
      const id = isValidElement<Props>(trigger) ? trigger.props.id : undefined;
      return (
        <select id={id} value={value} disabled={disabled} onChange={(e) => onValueChange?.(e.target.value)}>
          {kids.filter((kid) => kid !== trigger)}
        </select>
      );
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: Props) => <>{children}</>,
    SelectItem: ({ value, disabled, children }: Props) => (
      <option value={value} disabled={disabled}>
        {children}
      </option>
    ),
  };
});

import { AlpineServerSetup } from "../alpine-server-setup";

const VERSION = {
  status: "match",
  serverVersion: "2.6",
  expected: "2.6",
  checkedAt: null,
  couldNotCheck: false,
  missingBaseUrl: false,
};

const initialState = {
  apiKeySet: true,
  apiKeyUpdatedAt: null,
  baseUrl: "https://central.test",
  otherLodgesEnabled: true,
  otherLodgesLastUploadAt: null,
  otherLodgesLastDownloadAt: null,
  serverVersion: null,
  serverVersionCheckedAt: null,
};

type Answer = () => Response | Promise<Response>;

/** The page's calls, with the one named by `match` answered by `answer`. */
function serve(match: (path: string, method: string | undefined) => boolean, answer: Answer, extra?: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/version")) return Response.json(VERSION);
      if (match(path, init?.method)) return answer();
      return (extra ?? (() => Response.json({ ok: true })))();
    }),
  );
}

const settingsWrite = (path: string) => path.endsWith("/alpine-server/settings");

async function saveAddress(answer: Answer) {
  serve(settingsWrite, answer);
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.change(screen.getByLabelText("Server base URL"), { target: { value: "https://other.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

async function saveKey(answer: Answer) {
  serve((path) => path.includes("/integrations/credentials"), answer);
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "acs_new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
}

async function toggleSharing(answer: Answer) {
  serve(settingsWrite, answer);
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.click(screen.getByRole("button", { name: "Disable" }));
}

async function upload(answer: Answer) {
  serve((path) => path.includes("/other-lodges/upload"), answer);
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.click(screen.getByRole("button", { name: "Upload" }));
}

/** The key saves, then the lodge step's POST (the download) is the call refused. */
async function downloadLodges(answer: Answer) {
  serve(
    (path, method) => path.includes("/lodge-links") && method === "POST",
    answer,
    () => Response.json({ ok: true, pushRegistration: "registered" }),
  );
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "acs_new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
}

const CHOOSE = {
  step: {
    kind: "choose",
    lodges: [{ id: "l1", name: "Whakapapa", active: true, centralLodgeId: null, suggestedCentralLodgeId: "c_a" }],
    owned: [{ id: "c_a", name: "Whakapapa Lodge", label: "Whakapapa Lodge" }],
  },
};

/** The lodge dialog's Save links (PUT) is the call refused. */
async function saveLodgeLinks(answer: Answer) {
  serve(
    (path, method) => path.includes("/lodge-links") && method === "PUT",
    answer,
    () => Response.json({ ...CHOOSE, ok: true, pushRegistration: "registered" }),
  );
  render(<AlpineServerSetup initialState={initialState} />);
  fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "acs_new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save links" }));
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Alpine server setup refusals", () => {
  describe("saving the address (Full Admin)", () => {
    const fallback = "Failed to save base URL";
    itShowsEveryRefusal({ fallback, submit: saveAddress });
    itWordsAFullAdminWrite({ fallback, submit: saveAddress });
  });

  describe("saving the key (Full Admin)", () => {
    const fallback = "Failed to save API key";
    itShowsEveryRefusal({ fallback, submit: saveKey });
    itWordsAFullAdminWrite({ fallback, submit: saveKey });
  });

  describe("downloading the lodges after a key save (Full Admin)", () => {
    const fallback = "Could not download this club's lodges.";
    itWordsAFullAdminWrite({ fallback, submit: downloadLodges });

    // The lodge download ends in respondToSyncError too, so its 502 is worded.
    it("keeps the route's own sentence for a 502", async () => {
      await downloadLodges(() =>
        Response.json({ error: "Could not reach the Alpine Central Server." }, { status: 502 }),
      );
      expect(await screen.findByText("Could not reach the Alpine Central Server.")).toBeInTheDocument();
    });
  });

  describe("saving the lodge links (Full Admin)", () => {
    const fallback = "Could not save the links.";
    itWordsAFullAdminWrite({ fallback, submit: saveLodgeLinks });
  });

  describe("switching Other Clubs sharing on or off (finance edit)", () => {
    itShowsEveryRefusal({ fallback: "Failed to update", submit: toggleSharing });
    itWordsA403Save({ submit: toggleSharing });
  });

  describe("uploading to the central server (finance edit)", () => {
    itShowsEveryRefusal({ fallback: "Failed to upload", submit: upload });
    itWordsA403Save({ submit: upload });

    // The sync route words its 502 for the officer (respondToSyncError), so
    // that sentence is kept; any other 5xx still shows the screen's message.
    it("keeps the sync route's own sentence for a 502", async () => {
      await upload(() =>
        Response.json({ error: "Could not reach the Alpine Central Server." }, { status: 502 }),
      );
      expect(await screen.findByText("Could not reach the Alpine Central Server.")).toBeInTheDocument();
    });

    it("shows the screen's message, not the body, for a 500", async () => {
      await upload(() => Response.json({ error: "raw internal detail" }, { status: 500 }));
      expect(await screen.findByText("Failed to upload")).toBeInTheDocument();
      expect(screen.queryByText("raw internal detail")).not.toBeInTheDocument();
    });
  });
});
