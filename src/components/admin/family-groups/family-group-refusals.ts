/**
 * What the family group editor and the request review section say when a
 * request is refused (#5347). Every family group route needs Membership access:
 * view for a read, edit for a write, so a bare 403 on a read names Membership
 * view access and a bare 403 on a write shows the shared save reason.
 */
export const GROUP_LOAD_FALLBACK = "Failed to load family group";
export const GROUP_SAVE_FALLBACK = "Failed to save family group";
export const GROUP_DELETE_FALLBACK = "Failed to delete family group";
export const SETUP_INVITE_FALLBACK = "Password setup email could not be sent.";
export const LOGIN_HOLDER_FALLBACK = "Failed to save login holder.";
export const MEMBER_SEARCH_FALLBACK = "Failed to search member records.";
export const GROUP_VIEW_FORBIDDEN =
  "Your admin role cannot view this family group. Membership view access is required. Refresh the page to see the latest permissions.";
// The member search's bare-403 sentence is the one shared Membership-view search sentence (INV-SSOT).
export { MEMBER_SEARCH_FORBIDDEN_REASON as MEMBER_SEARCH_FORBIDDEN } from "@/components/admin/induction-template-refusal-copy";
