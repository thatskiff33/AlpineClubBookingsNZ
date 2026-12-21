// Frames a payment provider's script injects into the app's pages. The club
// cannot title or otherwise fix them, and whether one is in the DOM when axe
// looks depends on how fast the provider's script loaded: Stripe.js's untitled
// metrics frame from m.stripe.network failed `frame-title` on the member
// booking page in 1 of 16 multi-lodge runs (Sekreton ALP-1045). So the audit
// leaves them out. Only a provider's own origins belong here, never the app's:
// `e2e-provider-frames.test.ts` refuses anything that is not Stripe's.
export const PROVIDER_FRAME_ORIGINS = ["https://m.stripe.network", "https://js.stripe.com"] as const;

// The trailing slash keeps a lookalike host (`https://js.stripe.com.example`)
// from matching.
export const PROVIDER_FRAME_SELECTOR = PROVIDER_FRAME_ORIGINS
  .map((origin) => `iframe[src^="${origin}/"]`)
  .join(", ");
