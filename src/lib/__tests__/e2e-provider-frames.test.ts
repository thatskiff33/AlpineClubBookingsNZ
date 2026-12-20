// @vitest-environment jsdom
/**
 * The accessibility fixture (e2e/helpers/accessibility.ts) leaves out of every
 * audit the frames a payment provider's script injects, because the club cannot
 * fix them (Sekreton ALP-1045). The exclusion must never reach the app's own
 * frames: an untitled frame the app renders is still a failure.
 */
import { describe, expect, it } from "vitest";
import { PROVIDER_FRAME_ORIGINS, PROVIDER_FRAME_SELECTOR } from "../../../e2e/helpers/provider-frames";

const STRIPE_HOSTS = ["stripe.com", "stripe.network"];

function frameMatches(src: string) {
  document.body.innerHTML = "";
  const frame = document.createElement("iframe");
  frame.setAttribute("src", src);
  document.body.append(frame);
  return frame.matches(PROVIDER_FRAME_SELECTOR);
}

describe("provider frames the axe audit leaves out", () => {
  it.each(PROVIDER_FRAME_ORIGINS)("%s is a bare https origin on a Stripe host", (origin) => {
    const url = new URL(origin);
    expect(url.origin).toBe(origin);
    expect(url.protocol).toBe("https:");
    expect(STRIPE_HOSTS.some((host) => url.hostname.endsWith(`.${host}`))).toBe(true);
  });

  it.each([
    "https://m.stripe.network/inner.html#url=https%3A%2F%2Fclub.test%2Fbookings%2F1",
    "https://js.stripe.com/v3/elements-inner-card.html",
  ])("excludes Stripe's frame %s", (src) => {
    expect(frameMatches(src)).toBe(true);
  });

  it.each([
    "/bookings/1/receipt",
    "https://club.test/embed",
    "about:blank",
    "https://js.stripe.com.example/v3/",
    "http://js.stripe.com/v3/",
    "https://evil.test/?next=https://js.stripe.com/",
  ])("still audits the frame %s", (src) => {
    expect(frameMatches(src)).toBe(false);
  });
});
