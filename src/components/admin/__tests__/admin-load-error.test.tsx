// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AdminLoadError } from "@/components/admin/admin-load-error";

/**
 * #4961 review: Try again must not strand a keyboard user. A `disabled` button
 * drops focus for the length of the retry, and a retry that fails again leaves
 * the alert's words unchanged, which a live region does not announce.
 */
afterEach(cleanup);

function deferred() {
  let settle!: () => void;
  const promise = new Promise<void>((resolve) => { settle = resolve; });
  return { promise, settle };
}

describe("AdminLoadError retry", () => {
  it("is an error alert with a Try again button that re-runs the page's read", () => {
    const onRetry = vi.fn();
    render(<AdminLoadError title="Things could not be loaded" message="Because." onRetry={onRetry} data-testid="load-error" />);
    const alert = screen.getByTestId("load-error");
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert).toHaveTextContent("Things could not be loaded");
    expect(alert).toHaveTextContent("Because.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps focus on the button while a retry runs, ignores a second click, and says so", async () => {
    const read = deferred();
    const onRetry = vi.fn(() => read.promise);
    render(<AdminLoadError title="Things could not be loaded" message="Because." onRetry={onRetry} />);
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);

    // Not `disabled`: a disabled button would lose focus here.
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Trying again.");
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // The retry fails again: the page leaves this mounted with the same words.
    await act(async () => { read.settle(); await read.promise; });
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Still could not be loaded.");

    // And it can be pressed again.
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("keeps the status region mounted but empty before any retry, so the first announcement is not dropped", () => {
    render(<AdminLoadError title="Things could not be loaded" message="Because." onRetry={() => undefined} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  // A successful retry unmounts the alert with the button that held focus.
  function Page({ read, children }: { read: Promise<void>; children?: React.ReactNode }) {
    const [failed, setFailed] = useState(true);
    return (
      <main>
        <h1>Queue</h1>
        {failed ? (
          <AdminLoadError
            title="Things could not be loaded"
            message="Because."
            onRetry={async () => {
              await read;
              setFailed(false);
            }}
          />
        ) : (
          <p>The list</p>
        )}
        {children}
      </main>
    );
  }

  it("hands focus back to the page's main region when a successful retry removes the button", async () => {
    const read = deferred();
    render(<Page read={read.promise} />);
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveFocus();

    await act(async () => { read.settle(); await read.promise; });
    expect(screen.getByText("The list")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("moves nothing when focus has gone somewhere else by the time the retry succeeds", async () => {
    const read = deferred();
    render(
      <Page read={read.promise}>
        <button type="button">Elsewhere</button>
      </Page>,
    );
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    screen.getByRole("button", { name: "Elsewhere" }).focus();

    await act(async () => { read.settle(); await read.promise; });
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });

  it("moves nothing when the alert goes without a retry (the officer moved page)", () => {
    const { unmount } = render(<Page read={Promise.resolve()} />);
    unmount();
    expect(document.body).toHaveFocus();
  });

  it("moves nothing when the alert goes after a retry that failed", async () => {
    const read = deferred();
    function StillFailing({ shown }: { shown: boolean }) {
      return (
        <main>
          {shown ? (
            <AdminLoadError
              title="Things could not be loaded"
              message="Because."
              onRetry={() => read.promise}
            />
          ) : null}
        </main>
      );
    }
    const { rerender } = render(<StillFailing shown />);
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    await act(async () => { read.settle(); await read.promise; });
    expect(screen.getByRole("status")).toHaveTextContent("Still could not be loaded.");

    // The officer clicks blank page: focus goes to the body. The alert then
    // goes (a page change), and no retry succeeded, so focus is not pulled.
    button.blur();
    expect(document.body).toHaveFocus();
    rerender(<StillFailing shown={false} />);
    expect(document.body).toHaveFocus();
    expect(screen.getByRole("main")).not.toHaveFocus();
  });
});
