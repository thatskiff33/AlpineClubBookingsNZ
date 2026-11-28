/**
 * Whether an email template carries a single-use link (sign-in, password
 * reset, verification, invitation, pay), read from the token-link table
 * (`INV-AUTH-014`). An AI app connection may not change such a template: its
 * body decides whether and how that link is offered, which is `sign-in-access`
 * and website-only (ALP-724).
 */
import { requiredTokenLinkValue } from "@/lib/email-token-links";

export function emailTemplateCarriesAccessToken(templateName: string): boolean {
  return requiredTokenLinkValue(templateName) !== null;
}
