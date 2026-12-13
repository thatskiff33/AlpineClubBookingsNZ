/// <reference types="vite/client" />
import * as React from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "next-themes";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import "@/app/globals.css";

(window as unknown as { toast: typeof toast }).toast = toast;
const theme = new URLSearchParams(location.search).get("theme") ?? "light";
createRoot(document.getElementById("root")!).render(
  <ThemeProvider attribute="class" forcedTheme={theme}>
    <main className="p-6"><h1>Toast measurement</h1><a href="#x">Next</a></main>
    <Toaster richColors position="top-right" />
  </ThemeProvider>,
);
