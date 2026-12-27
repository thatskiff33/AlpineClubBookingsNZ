// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithClubFormat } from "@/lib/__tests__/support/club-time-render";
import { UndoRetiredRefundNoteDialog } from "@/components/admin/undo-retired-refund-note-dialog";

const h = vi.hoisted(() => ({ fetch: vi.fn(), write: vi.fn(), edit: true as boolean | undefined }));
vi.mock("@/components/confirm-its-you", () => ({ fetchWithRecentAuth: h.write }));
vi.mock("@/hooks/use-admin-area-edit-access", async (original) => ({
  ...((await original()) as typeof import("@/hooks/use-admin-area-edit-access")), useAdminAreaEditAccess: () => h.edit,
}));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function mount(target: { linkId: string } | { taskId: string } = { linkId: "retired-link" }) {
  const onUndone = vi.fn(); const onClose = vi.fn();
  renderWithClubFormat(<UndoRetiredRefundNoteDialog target={target} number="CN-0123" amountCents={12000} onClose={onClose} onUndone={onUndone} />);
  return { onUndone, onClose };
}
async function confirm() {
  fireEvent.click(await screen.findByRole("checkbox", { name: /Xero is connected to Example Club/ }));
  fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "Wrong organisation when retired" } });
}
const submit = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Undo retirement" });
beforeEach(() => {
  h.edit = true;
  h.fetch.mockResolvedValue(json({ organisationName: "Example Club", tenantId: "tenant-test" }));
  vi.stubGlobal("fetch", h.fetch);
});
describe("undo retirement confirmation", () => {
  it.each([{ linkId: "retired-link" }, { taskId: "follow-up" }])("requires organisation and reason, then sends the server target %j through recent auth", async (target) => {
    h.write.mockResolvedValue(json({ message: "Restored CN-0123. Open item closed." }));
    const { onUndone } = mount(target);
    expect(submit()).toBeDisabled();
    expect(screen.getByRole("dialog")).toHaveTextContent("$120.00");
    expect(screen.getByRole("dialog")).toHaveTextContent("No money is sent and no new credit note is made.");
    // A reason alone is not enough once the organisation is read: the officer still has to confirm it.
    const organisation = await screen.findByRole("checkbox");
    fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "Wrong organisation when retired" } });
    expect(submit()).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "   " } });
    fireEvent.click(organisation);
    expect(submit()).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "Wrong organisation when retired" } });
    fireEvent.click(submit());
    await waitFor(() => expect(onUndone).toHaveBeenCalledWith("Restored CN-0123. Open item closed."));
    expect(h.fetch).toHaveBeenCalledWith("/api/admin/xero/refund-notes/retire-not-found");
    expect(h.write).toHaveBeenCalledWith("/api/admin/xero/refund-notes/undo-retirement", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(h.write.mock.calls[0]?.[1].body)).toEqual({ ...target, tenantId: "tenant-test", reason: "Wrong organisation when retired" });
  });
  it.each([false, undefined])("does not write when finance edit access is %s", async (edit) => {
    h.edit = edit; mount(); await confirm();
    expect(submit()).toBeDisabled(); fireEvent.click(submit()); expect(h.write).not.toHaveBeenCalled();
  });
  it("keeps the dialog open on a 409 and retains the reason", async () => {
    h.write.mockResolvedValue(json({ error: "The connected organisation does not hold this note." }, 409));
    const { onUndone } = mount(); await confirm(); fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent("The connected organisation does not hold this note.");
    expect(screen.getByLabelText("Why are you undoing it? (required)")).toHaveValue("Wrong organisation when retired");
    expect(onUndone).not.toHaveBeenCalled();
  });
  it("cannot submit if the organisation read fails", async () => {
    h.fetch.mockResolvedValue(json({ error: "Xero is disconnected." }, 409)); mount();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Xero is disconnected."));
    expect(submit()).toBeDisabled(); expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });
  it("blocks double submissions and dismissal while the undo is in flight", async () => {
    let complete!: (response: Response) => void;
    h.write.mockReturnValue(new Promise<Response>((resolve) => { complete = resolve; }));
    const { onClose, onUndone } = mount(); await confirm(); fireEvent.click(submit());
    expect(screen.getByRole("button", { name: "Undoing…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }); expect(onClose).not.toHaveBeenCalled();
    expect(h.write).toHaveBeenCalledOnce(); complete(json({ message: "Restored." }));
    await waitFor(() => expect(onUndone).toHaveBeenCalledWith("Restored."));
  });
  it("sends one undo when a second click lands before the button is drawn disabled", async () => {
    h.write.mockResolvedValue(json({ message: "Restored." }));
    const { onUndone } = mount(); await confirm();
    const button = submit();
    await act(async () => { button.click(); button.click(); });
    await waitFor(() => expect(onUndone).toHaveBeenCalledOnce());
    expect(h.write).toHaveBeenCalledOnce();
  });
  it.each(["network", "server", "invalid reply"])("does not claim nothing changed after %s uncertainty", async (failure) => {
    if (failure === "network") h.write.mockRejectedValue(new TypeError("Failed to fetch"));
    else h.write.mockResolvedValue(failure === "server" ? new Response("Bad gateway", { status: 502 }) : json({}));
    const { onUndone } = mount(); await confirm(); fireEvent.click(submit());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Check the note and refund list before trying again"));
    expect(onUndone).not.toHaveBeenCalled();
  });
});
