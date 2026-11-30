// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useState } from "react";
import { useConfirm } from "@/components/confirm-dialog";

function Harness() {
  const { confirm, prompt, confirmDialog } = useConfirm();
  const [result, setResult] = useState<string>("none");

  return (
    <div>
      {confirmDialog}
      <button
        type="button"
        onClick={async () => {
          const confirmed = await confirm({
            title: "Delete this thing?",
            description: "This cannot be undone.",
            confirmLabel: "Delete",
            destructive: true,
          });
          setResult(confirmed ? "confirmed" : "cancelled");
        }}
      >
        Trigger
      </button>
      <button
        type="button"
        onClick={async () => {
          const reason = await prompt({
            title: "Archive this thing?",
            inputLabel: "Reason",
            defaultValue: "Routine review",
            confirmLabel: "Archive",
          });
          setResult(reason === null ? "prompt-cancelled" : `reason:${reason}`);
        }}
      >
        TriggerPrompt
      </button>
      <output>{result}</output>
    </div>
  );
}

describe("useConfirm", () => {
  it("resolves true when the user confirms", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    expect(screen.getByText("Delete this thing?")).not.toBeNull();
    expect(screen.getByText("This cannot be undone.")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(screen.getByText("confirmed")).not.toBeNull(),
    );
    expect(screen.queryByText("Delete this thing?")).toBeNull();
  });

  it("resolves false when the user cancels", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.getByText("cancelled")).not.toBeNull(),
    );
    expect(screen.queryByText("Delete this thing?")).toBeNull();
  });
});

describe("useConfirm prompt", () => {
  it("resolves the edited value on confirm", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "TriggerPrompt" }));
    const input = screen.getByLabelText("Reason") as HTMLInputElement;
    expect(input.value).toBe("Routine review");

    fireEvent.change(input, { target: { value: "Custom reason" } });
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));

    await waitFor(() =>
      expect(screen.getByText("reason:Custom reason")).not.toBeNull(),
    );
  });

  it("resolves null on cancel", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "TriggerPrompt" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.getByText("prompt-cancelled")).not.toBeNull(),
    );
  });
});

function focusAndActivate(name: string) {
  const trigger = screen.getByRole("button", { name });
  trigger.focus();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  return trigger;
}

async function expectFocusReturned(trigger: HTMLElement) {
  await waitFor(() => expect(document.activeElement).toBe(trigger));
}

describe("useConfirm focus return", () => {
  it("returns focus to the opener when cancelled", async () => {
    render(<Harness />);
    const trigger = focusAndActivate("Trigger");

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await expectFocusReturned(trigger);
  });

  it("returns focus to the opener when confirmed", async () => {
    render(<Harness />);
    const trigger = focusAndActivate("Trigger");

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await expectFocusReturned(trigger);
  });

  it("returns focus to the opener when dismissed with Escape", async () => {
    render(<Harness />);
    const trigger = focusAndActivate("Trigger");
    await screen.findByRole("dialog", { name: "Delete this thing?" });

    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });

    await expectFocusReturned(trigger);
  });

  it("returns focus to the opener when a prompt is cancelled", async () => {
    render(<Harness />);
    const trigger = focusAndActivate("TriggerPrompt");

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await expectFocusReturned(trigger);
  });

  it("does not focus an opener that left the page while the dialog was closing", async () => {
    function Removable() {
      const { confirm, confirmDialog } = useConfirm();
      const [show, setShow] = useState(true);
      return (
        <div>
          {confirmDialog}
          {show ? (
            <button
              type="button"
              onClick={async () => {
                const confirmed = await confirm({ title: "Delete this thing?" });
                if (!confirmed) setShow(false);
              }}
            >
              Trigger
            </button>
          ) : (
            <p>Gone</p>
          )}
        </div>
      );
    }

    render(<Removable />);
    const trigger = focusAndActivate("Trigger");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.getByText("Gone")).not.toBeNull());
    await waitFor(() => {
      expect(trigger.isConnected).toBe(false);
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("leaves focus inside a confirmation opened while the previous one is closing", async () => {
    function Chained() {
      const { confirm, confirmDialog } = useConfirm();
      return (
        <div>
          {confirmDialog}
          <button
            type="button"
            onClick={async () => {
              const first = await confirm({ title: "First?" });
              if (!first) await confirm({ title: "Second?" });
            }}
          >
            Trigger
          </button>
        </div>
      );
    }

    render(<Chained />);
    focusAndActivate("Trigger");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    const second = await screen.findByRole("dialog", { name: "Second?" });
    await waitFor(() => expect(second.contains(document.activeElement)).toBe(true));
  });
});
