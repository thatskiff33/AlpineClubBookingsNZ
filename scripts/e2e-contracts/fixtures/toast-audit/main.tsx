// Vite types the global stylesheet import below; tsconfig.e2e.json loads only Node types.
/// <reference types="vite/client" />
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import "@/app/globals.css";

// The spec raises and dismisses toasts from inside the page, at the instant
// the audit has looked for movement, so it needs the library's own handle.
declare global {
  interface Window { toast: typeof toast }
}
window.toast = toast;

// The toaster as `app-providers-client.tsx` mounts it.
createRoot(document.getElementById("root")!).render(
  <>
    <main className="p-6"><h1>Toast audit regression</h1></main>
    <Toaster richColors position="top-right" />
  </>,
);
