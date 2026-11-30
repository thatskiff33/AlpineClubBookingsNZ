/**
 * `INV-AUTH-015`: the send path judges a saved token-link override by the rich
 * body the renderer will actually send, so it reads the body after the same
 * sanitising pass. Stored HTML that never went through the editor (the only
 * writer, the template PUT route, sanitises before saving) must not get a
 * link past the standalone rule because a stray tag reads as a line break
 * before sanitising and disappears after it.
 */
import { describe, expect, it } from "vitest";

import { savedOverrideTokenLinkProblems } from "@/lib/email-message-renderer";

describe("a saved token-link override is checked as the renderer will send it", () => {
  it("sets aside stored HTML whose stray closing tag is all that keeps the link alone", () => {
    const problems = savedOverrideTokenLinkProblems({
      templateName: "password-reset",
      subject: "Reset your password",
      bodyText: null,
      bodyHtml: "<p>Reset it here</div>{{resetUrl}}</p>",
    });
    expect(problems).toContain("token_link_not_alone");
  });

  it("keeps a properly separated link", () => {
    const problems = savedOverrideTokenLinkProblems({
      templateName: "password-reset",
      subject: "Reset your password",
      bodyText: null,
      bodyHtml: "<p>Reset it here:</p><p>{{resetUrl}}</p>",
    });
    expect(problems).not.toContain("token_link_not_alone");
  });
});
