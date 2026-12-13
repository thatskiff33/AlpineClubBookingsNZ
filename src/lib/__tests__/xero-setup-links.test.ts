import { describe, expect, it } from "vitest";
import { adminHref } from "@/lib/admin-hubs";
import { xeroMappingHref, xeroWebhooksHref } from "@/lib/admin-hubs/xero-setup";

/**
 * The Xero Setup wizard opens a step from `?step=<id>` (#4972). Every shortcut
 * to a step is built by one helper from the same constants the wizard reads;
 * these pin the resulting addresses: the page's address from the registry
 * (its hub URL since C18 #4815), the step by hand.
 */
describe("Xero Setup step shortcuts", () => {
  it("opens the Account mapping step on Xero Setup", () => {
    expect(xeroMappingHref()).toBe(`${adminHref("xero-setup")}?step=mapping`);
  });

  it("opens the Webhooks step on Xero Setup", () => {
    expect(xeroWebhooksHref()).toBe(`${adminHref("xero-setup")}?step=webhooks`);
  });
});
