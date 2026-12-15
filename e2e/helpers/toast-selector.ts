// How the toast library (sonner) marks each toast it renders. The audit fixture
// (accessibility.ts) holds these elements still while axe measures, and
// `src/components/ui/__tests__/e2e-toast-selector.test.tsx` renders the app's
// real toaster to prove the mark is still the one the library ships. No
// Playwright import, so that unit test can read it.
export const TOAST_SELECTOR = "[data-sonner-toast]";
