// Scratch: measure the real toaster's settled colours and what axe reports mid-exit.
import { resolve } from "node:path";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const server = await createServer({
  configFile: false,
  root: resolve("scripts/e2e-contracts/fixtures/zz-toast-scratch"),
  resolve: { alias: { "@": resolve("src") } },
  esbuild: { jsx: "automatic" },
  server: { host: "127.0.0.1", port: 0 },
  logLevel: "error",
});
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox"] });

const contrastIn = (page) => page.evaluate(() => {
  const toRgb = (css) => {
    const c = document.createElement("canvas"); c.width = c.height = 1;
    const ctx = c.getContext("2d", { colorSpace: "srgb" });
    ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
  return [...document.querySelectorAll("[data-sonner-toast]")].map((li) => {
    const title = li.querySelector("[data-title]");
    const fg = toRgb(getComputedStyle(title).color), bg = toRgb(getComputedStyle(li).backgroundColor);
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return { type: li.dataset.type, fg: hex(fg), bg: hex(bg), ratio: +((hi + 0.05) / (lo + 0.05)).toFixed(2),
      fontSize: getComputedStyle(title).fontSize, fontWeight: getComputedStyle(title).fontWeight, opacity: getComputedStyle(li).opacity };
  });
});
const axeContrast = async (page) => {
  const r = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
  return { violations: r.violations.flatMap((v) => v.nodes.map((n) => n.any[0]?.message ?? n.failureSummary)),
    passes: r.passes.flatMap((v) => v.nodes.map((n) => n.html.slice(0, 60))),
    incomplete: r.incomplete.flatMap((v) => v.nodes.map((n) => n.html.slice(0, 60) + " :: " + (n.any[0]?.message ?? ""))) };
};

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${url}?theme=${theme}`);
  await page.waitForFunction(() => window.toast);
  console.log(theme, "page bg", await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
  for (const type of ["success", "error", "warning", "info"]) {
    const id = await page.evaluate((t) => window.toast[t](`Details ${t}`, { duration: Infinity }), type);
    await page.waitForFunction(() => document.querySelectorAll("[data-sonner-toast][data-mounted=true]").length === 1);
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    console.log(JSON.stringify(await contrastIn(page)), JSON.stringify(await axeContrast(page)));
    if (theme === "light" && type === "success") {
      for (const opacity of ["0.78", "0"]) {
        await page.evaluate((o) => document.querySelectorAll("[data-sonner-toast]").forEach((li) => { li.style.transition = "none"; li.style.opacity = o; }), opacity);
        console.log("forced opacity", opacity, JSON.stringify(await axeContrast(page)));
      }
    }
    await page.evaluate((i) => window.toast.dismiss(i), id);
    await page.waitForFunction(() => document.querySelectorAll("[data-sonner-toast]").length === 0);
  }
  await context.close();
}
await browser.close();
await server.close();
