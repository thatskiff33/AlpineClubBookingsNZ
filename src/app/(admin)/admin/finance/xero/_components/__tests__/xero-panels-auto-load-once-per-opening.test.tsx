// @vitest-environment jsdom

/**
 * The Inbound Events, Membership Status Refresh and Operations panels make one
 * automatic request per opening, on the shared `useAutoLoadOncePerOpening`
 * rule (#5723), as the budget panel and health lists do (#5359).
 *
 * Before, each panel had two effects keyed on `open`: a first load on every
 * opening, and a second once the page's refresh token was above 0. Measured on
 * `main` at 8af1bf1ff4, every panel alike: with the token at 0, one request on
 * the first opening and one more on every reopen, whether the read succeeded or
 * failed; with the token above 0, two on the first opening and two more on
 * every reopen. A view-only finance admin loads exactly as an editor does.
 */

import { act, fireEvent, render } from "@/lib/__tests__/support/club-time-render"
import type { ReactElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { InboundEventsPanel } from "../inbound-events-panel"
import { MembershipSyncPanel } from "../membership-sync-panel"
import { OperationsPanel } from "../operations-panel"

const mocks = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  postJson: vi.fn(),
  canEdit: true,
}))

vi.mock("../api", () => ({
  fetchJson: mocks.fetchJson,
  postJson: mocks.postJson,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/xero",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

// PARTIAL: `view-only-action.tsx` reads its shared refusal copy from this module.
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")
  return { ...actual, useAdminAreaEditAccess: () => mocks.canEdit }
})

vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(), prompt: vi.fn(), confirmDialog: null }),
}))

const noop = () => {}

type PanelCase = {
  name: string
  url: string
  success: unknown
  render: (props: { open: boolean; connected: boolean; refreshToken: number }) => ReactElement
}

const PANELS: PanelCase[] = [
  {
    name: "Inbound Events",
    url: "/api/admin/xero/inbound-events",
    success: { data: [], total: 0 },
    render: (p) => (
      <InboundEventsPanel {...p} onToggle={noop} onMessage={noop} onRefreshOperations={noop} onRefreshDiagnostics={noop} />
    ),
  },
  {
    name: "Membership Status Refresh",
    url: "/api/admin/xero/health",
    success: { lastMembershipRefresh: null },
    render: (p) => (
      <MembershipSyncPanel {...p} onToggle={noop} syncing={null} setSyncing={noop} setSyncResult={noop} onRefreshDiagnostics={noop} />
    ),
  },
  {
    name: "Operations",
    url: "/api/admin/xero/operations",
    success: { data: [], total: 0, hiddenFailedCount: 0 },
    render: (p) => <OperationsPanel {...p} onToggle={noop} onMessage={noop} onRefreshDiagnostics={noop} />,
  },
]

// Let any effect re-run that a settled load would trigger get its chance.
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => {})
}

function requestsTo(url: string): string[] {
  return mocks.fetchJson.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(url))
}

function mount(panel: PanelCase, refreshToken: number) {
  const { rerender } = render(panel.render({ open: true, connected: true, refreshToken }))
  return (open: boolean, token = refreshToken) =>
    rerender(panel.render({ open, connected: true, refreshToken: token }))
}

async function reopen(show: (open: boolean, token?: number) => void, token?: number) {
  show(false, token)
  await settle()
  show(true, token)
  await settle()
}

beforeEach(() => {
  mocks.fetchJson.mockReset()
  mocks.postJson.mockReset()
  mocks.canEdit = true
})

describe.each([
  { role: "an editing finance admin", canEdit: true },
  { role: "a view-only finance admin", canEdit: false },
])("for $role", ({ canEdit }) => {
  describe.each(PANELS)("$name panel — one automatic request per opening (#5723)", (panel) => {
    beforeEach(() => {
      mocks.canEdit = canEdit
    })

    describe.each([0, 1])("with the refresh token at %i", (token) => {
      it("a successful read is requested once, and a reopen with nothing changed requests nothing (was 1 then 1 at token 0, 2 then 2 above)", async () => {
        mocks.fetchJson.mockResolvedValue(panel.success)
        const show = mount(panel, token)
        await settle()
        expect(requestsTo(panel.url)).toHaveLength(1)

        await reopen(show)
        expect(requestsTo(panel.url)).toHaveLength(1)
      })

      it("a failing read is requested once per opening, not looped (was 1 then 1 at token 0, 2 then 2 above)", async () => {
        mocks.fetchJson.mockRejectedValue(new Error("Xero is unreachable"))
        const show = mount(panel, token)
        await settle()
        expect(requestsTo(panel.url)).toHaveLength(1)

        await reopen(show)
        expect(requestsTo(panel.url)).toHaveLength(2)
      })
    })

    it("a refresh-token change while open reloads once; one while closed loads once on the next opening", async () => {
      mocks.fetchJson.mockResolvedValue(panel.success)
      const show = mount(panel, 1)
      await settle()
      expect(requestsTo(panel.url)).toHaveLength(1)

      show(true, 2)
      await settle()
      expect(requestsTo(panel.url)).toHaveLength(2)

      show(false, 2)
      await settle()
      show(false, 3)
      show(false, 4)
      await settle()
      expect(requestsTo(panel.url)).toHaveLength(2)
      show(true, 4)
      await settle()
      expect(requestsTo(panel.url)).toHaveLength(3)

      // Nothing has changed since: what was loaded stands.
      await reopen(show, 4)
      expect(requestsTo(panel.url)).toHaveLength(3)
    })
  })
})

// The two lists are filtered: a filter change is "something changed", so it
// reloads once with the new query, and a reopen after it requests nothing.
describe.each([
  { panel: PANELS[0], localIdField: "xero-in-local-id" },
  { panel: PANELS[2], localIdField: "xero-op-local-id" },
])("$panel.name panel — a filter change reloads once (#5723)", ({ panel, localIdField }) => {
  it("with the refresh token above 0, one request per filter change and none on a reopen after it", async () => {
    mocks.fetchJson.mockResolvedValue(panel.success)
    const show = mount(panel, 1)
    await settle()
    expect(requestsTo(panel.url)).toHaveLength(1)

    fireEvent.change(document.getElementById(localIdField)!, { target: { value: "abc" } })
    await settle()
    const requests = requestsTo(panel.url)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("localId=abc")

    await reopen(show)
    expect(requestsTo(panel.url)).toHaveLength(2)
  })

  it("a filter change during a load waits for it, then loads the new query once", async () => {
    let finishFirst: (value: unknown) => void = noop
    mocks.fetchJson.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
    mocks.fetchJson.mockResolvedValue(panel.success)
    mount(panel, 1)
    await settle()
    expect(requestsTo(panel.url)).toHaveLength(1)

    fireEvent.change(document.getElementById(localIdField)!, { target: { value: "abc" } })
    await settle()
    expect(requestsTo(panel.url)).toHaveLength(1)

    await act(async () => finishFirst(panel.success))
    await settle()
    const requests = requestsTo(panel.url)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("localId=abc")
  })
})
