// @vitest-environment jsdom
/**
 * A preview matrix overrides the edit hooks immediately, including while the
 * session is still loading. No provider leaves those hooks on the session.
 */
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "loading" as const }),
}));

import { AdminPreviewFrame } from "@/components/admin/admin-preview-provider";
import {
  useAdminAreaEditAccess,
  useAdminAreaViewAccess,
  useFullAdminEditAccess,
} from "@/hooks/use-admin-area-edit-access";
import { getAdminPermissionMatrix } from "@/lib/admin-permissions";

const financeView = getAdminPermissionMatrix({
  canLogin: true,
  accessRoles: ["FINANCE_USER"],
});

function previewing(matrix: typeof financeView) {
  return function wrapper({ children }: { children: ReactNode }) {
    return <AdminPreviewFrame matrix={matrix}>{children}</AdminPreviewFrame>;
  };
}

describe("admin preview hooks", () => {
  it("keeps the loading session neutral when nothing is being previewed", () => {
    const edit = renderHook(() => useAdminAreaEditAccess("finance"));
    const full = renderHook(() => useFullAdminEditAccess());
    expect(edit.result.current).toBeUndefined();
    expect(full.result.current).toBeUndefined();
  });

  it("refuses every edit while a preview is on, before the session resolves", () => {
    const edit = renderHook(() => useAdminAreaEditAccess("finance"), {
      wrapper: previewing(financeView),
    });
    const full = renderHook(() => useFullAdminEditAccess(), {
      wrapper: previewing(financeView),
    });
    expect(edit.result.current).toBe(false);
    expect(full.result.current).toBe(false);
  });

  it("answers a view from the previewed matrix, not from the missing session", () => {
    const finance = renderHook(() => useAdminAreaViewAccess("finance"), {
      wrapper: previewing(financeView),
    });
    const bookings = renderHook(() => useAdminAreaViewAccess("bookings"), {
      wrapper: previewing(financeView),
    });
    expect(finance.result.current).toBe(true);
    expect(bookings.result.current).toBe(false);
  });
});
