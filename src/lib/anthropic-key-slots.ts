/**
 * The two Anthropic API key slots (ALP-908): the AI help assistant's key and AI
 * Diagnostics' DEDICATED key. Client-safe — no prisma, no store — so the one key
 * card (`src/components/admin/anthropic-api-key-card.tsx`) and both server config
 * modules read the provider names, the credential key and the state type from
 * here, and a card can never name a provider its slot does not own (`INV-SSOT`).
 *
 * The two slots are distinct encrypted rows and never share a key: see
 * `ai-diagnostics-config.ts` for why Diagnostics has no fallback to the
 * assistant's key.
 */

import type { IntegrationCredentialNamespace } from "@/lib/integration-credential-namespaces";

/** Provider namespace for each slot in the encrypted credential store. */
export const ANTHROPIC_KEY_SLOTS = {
  assistant: "anthropic",
  diagnostics: "anthropic-diagnostics",
} as const satisfies Record<string, IntegrationCredentialNamespace>;

export type AnthropicKeySlot = keyof typeof ANTHROPIC_KEY_SLOTS;

/** The one credential key each slot stores. */
export const ANTHROPIC_API_KEY_CREDENTIAL_KEY = "api_key";

/** Metadata-only state of a stored key. Never carries the value. */
export type AnthropicKeyState = "not_configured" | "saved" | "needs_reentry";

/**
 * The key card's heading. Admin menu paths that send someone to the card name it
 * as their `within` step, so the path and the heading cannot drift apart.
 */
export const ANTHROPIC_API_KEY_CARD_HEADING = "Anthropic API key";

/**
 * Why a stored key needs entering again, in the one wording the key card's alert and the
 * Diagnostics status item share (ALP-947). It covers both real causes: the app's auth
 * secret being rotated, or a data-encryption key being removed or unset.
 */
export const ANTHROPIC_KEY_REENTRY_CAUSE = "the app's encryption settings changed";

/**
 * What each stored-key state is called on screen: the key card's pill and the
 * AI Diagnostics status row both read this, so a state is never shown as its raw
 * token (`not_configured`) in one place and a sentence in another (`INV-SSOT`).
 */
export const ANTHROPIC_KEY_STATE_LABELS: Record<AnthropicKeyState, string> = {
  saved: "Saved",
  needs_reentry: "Re-enter required",
  not_configured: "Not configured",
};
