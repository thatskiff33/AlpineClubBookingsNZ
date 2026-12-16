import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_MUTED_FOREGROUND_DARK_SURFACE_TOKENS,
  APP_MUTED_FOREGROUND_EXCLUDED_SURFACES,
  APP_MUTED_FOREGROUND_LIGHT_SURFACE_TOKENS,
  DEFAULT_CLUB_THEME_VALUES,
  contrastRatio,
  deriveAppMutedForeground,
  themeSeedsFromValues,
  buildClubThemeCss,
} from "@/lib/club-theme-schema";
import {
  buildAppThemeTokens,
  CARD_SHADOW,
  defaultAppRoleFallbacks,
  defaultWebsiteRoleFallbacks,
  serializeWebsiteRoleTokens,
  WEBSITE_ROLE_ALIASES,
} from "@/lib/theme/app-tokens";
import { G5A_CARD_SEPARATION } from "@/lib/theme/guarantees";
import { balancedBrackets } from "./support/balanced-brackets";
import { blankLiterals, stripComments, stripCssComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

function readRepoFile(path: string) {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function listSourceFiles(path: string): string[] {
  return readdirSync(join(process.cwd(), path)).flatMap((entry) => {
    const child = join(path, entry);
    return statSync(join(process.cwd(), child)).isDirectory()
      ? listSourceFiles(child)
      : /\.(?:css|tsx?)$/.test(entry)
        ? [child]
        : [];
  });
}

/** Every quoted string literal in a source file, unescaped body only. */
const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;

/**
 * The source text of every `cn(…)` call, paren-balanced.
 *
 * Calls are found over masked text, so a `cn(` named in a comment or string is
 * not a call, and a bracket inside a string cannot end a region early. The
 * returned text is the original, because the caller reads its string literals.
 */
function cnCallRegions(source: string): string[] {
  if (!source.includes("cn(")) return [];
  const structure = blankLiterals(source);
  return [...structure.matchAll(/\bcn\(/g)].map(
    (match) => balancedBrackets(source, match.index + match[0].length - 1, structure).text,
  );
}

/**
 * Every CLASS-STRING CONTEXT in a source file: each string literal on its own,
 * plus the concatenation of all literals inside each `cn(…)` call.
 *
 * Anchoring on `className=` — the obvious approach — misses the house idiom
 * `cn("…", cond && "…")` entirely, including the case where both classes sit in
 * a single literal that happens to be a `cn()` argument. Scanning literals and
 * `cn()` argument lists instead sees both shapes. Pinned by the probe test
 * beside the neutral-200 scan that uses it.
 */
function classStringContexts(source: string): string[] {
  const literals = (text: string) =>
    [...text.matchAll(STRING_LITERAL)].map((match) => match[2]);

  return [
    ...literals(source),
    ...cnCallRegions(source).map((region) => literals(region).join(" ")),
  ];
}

describe("database theme app-shell contract", () => {
  it.each([
    ["src/app/(public)/layout.tsx", "getCachedWebsiteThemeRenderState()"],
    ["src/app/(authenticated)/layout.tsx", "getWebsiteThemeRenderState()"],
    ["src/app/(admin)/layout.tsx", "getWebsiteThemeRenderState()"],
    ["src/app/(finance)/finance/layout.tsx", "getWebsiteThemeRenderState()"],
    ["src/app/(lodge)/layout.tsx", "getWebsiteThemeRenderState()"],
  ])(
    "injects the sanitized ClubTheme CSS in %s",
    (path, themeLoader) => {
      const layout = readRepoFile(path);

      expect(layout).toContain(themeLoader);
      expect(layout).toContain('data-site-style="club-theme"');
      expect(layout).toContain(
        "dangerouslySetInnerHTML={{ __html: theme.appCss }}",
      );
    },
  );

  it("loads configured font variables in the public utility layout", () => {
    const layout = readRepoFile("src/app/(public)/layout.tsx");

    expect(layout).toContain("clubThemeFontVariableClassName");
    expect(layout).not.toContain('from "next/font/google"');
  });

  it.each([
    "src/app/(authenticated)/layout.tsx",
    "src/app/(admin)/layout.tsx",
    "src/app/(finance)/finance/layout.tsx",
    "src/app/(lodge)/layout.tsx",
  ])("applies the configured font-variable class to the app shell in %s", (path) => {
    const layout = readRepoFile(path);

    expect(layout).toContain("clubThemeFontVariableClassName");
  });

  it("passes the configured public logo to public utility shell chrome", () => {
    const layout = readRepoFile("src/app/(public)/layout.tsx");

    expect(layout).toMatch(
      /<WebsiteHeader[\s\S]*?logoUrl=\{theme\.logoUrl\}[\s\S]*?logoDataUrl=\{theme\.logoDataUrl\}[\s\S]*?\/>/,
    );
    expect(layout).toMatch(
      /<WebsiteFooter[\s\S]*?logoUrl=\{theme\.logoUrl\}[\s\S]*?logoDataUrl=\{theme\.logoDataUrl\}[\s\S]*?\/>/,
    );
  });

  // Every `<main>` tag a file draws, attributes included. Found in the source
  // with comments and string contents blanked, so text in a comment or a string
  // is not a tag; read back from the source at the same place for its
  // attributes. The one reader both rules below use (`INV-SSOT-004`).
  function drawnMainTags(path: string): string[] {
    const source = readRepoFile(path);
    const blanked = blankLiterals(source);
    expect(blanked.length, `blankLiterals changed the length of ${path}`).toBe(source.length);
    return [...blanked.matchAll(/<main(?![\w-])[^>]*>/g)].map((tag) =>
      source.slice(tag.index, tag.index + tag[0].length),
    );
  }

  // Every layout with a skip link draws the one shared link first and moves
  // keyboard focus into its `<main>` (ALP-897: /finance had neither; ALP-910:
  // the public layout and website chrome had the id but no `tabIndex`). Read
  // from the code with comments removed, so a comment cannot satisfy it.
  function skipLinkLayout(path: string) {
    const code = stripComments(readRepoFile(path));
    // The link is the first thing a keyboard user reaches: before the top bar,
    // any banner or notice the layout draws, the site header and the skip
    // target.
    const chrome = [
      "<SiteBanners",
      "<AdminPreviewNotice",
      "<OfficerGraceBanner",
      "<NavBar",
      "<WebsiteHeader",
    ].filter((token) => code.includes(token));
    // The tag's own attributes, not any `id` or `tabIndex` elsewhere in the file.
    const mains = drawnMainTags(path);
    const targets = mains.filter((tag) => tag.includes('id="main-content"'));
    const earlier = [...chrome, ...targets].map((token) => ({
      token,
      index: code.indexOf(token),
    }));
    return { link: code.indexOf("<SkipToMainLink />"), chrome, mains, targets, earlier };
  }

  // `mains` is every `<main>` the file draws. The website chrome has a second
  // one, in its pre-setup holding screen, which draws no link and is not a
  // skip target.
  const SKIP_LINK_LAYOUTS = [
    { path: "src/app/(authenticated)/layout.tsx", topBar: "<NavBar", mains: 1 },
    { path: "src/app/(admin)/layout.tsx", topBar: "<NavBar", mains: 1 },
    { path: "src/app/(finance)/finance/layout.tsx", topBar: "<NavBar", mains: 1 },
    { path: "src/app/(public)/layout.tsx", topBar: "<WebsiteHeader", mains: 1 },
    { path: "src/components/website/website-chrome.tsx", topBar: "<WebsiteHeader", mains: 2 },
  ];

  it.each(SKIP_LINK_LAYOUTS)("moves keyboard focus to the skip-link target in $path", ({ path, topBar, mains }) => {
    const layout = skipLinkLayout(path);

    expect(layout.link).toBeGreaterThanOrEqual(0);
    expect(layout.chrome).toContain(topBar);
    for (const { token, index } of layout.earlier) {
      expect(layout.link, `the link must come before ${token}`).toBeLessThan(index);
    }
    // One skip target, with the id and the focusable `tabIndex` on that very tag.
    expect(layout.mains).toHaveLength(mains);
    expect(layout.targets).toHaveLength(1);
    expect(layout.targets[0]).toContain("tabIndex={-1}");
  });

  // Reviewed surfaces that draw their own `<main>` and no skip link: pages
  // drawn outside every layout in the table above, whose own header and
  // footer the main must not swallow (ALP-912). `mains` counts every return
  // that draws one: the kiosk's loading, misconfigured and ordinary screens,
  // and the roster wizard's loading and ordinary screens. A browser check
  // (`e2e/lodge-main-landmark.spec.ts`) proves each draws exactly one. Never
  // list a not-found file here without a browser showing where it is drawn.
  const MAIN_WITHOUT_SKIP_LINK = [
    { path: "src/app/(lodge)/lodge/kiosk/page.tsx", mains: 3 },
    { path: "src/app/(lodge)/lodge/roster/[date]/setup/page.tsx", mains: 2 },
  ];

  it.each(MAIN_WITHOUT_SKIP_LINK)("draws a main landmark in each screen of $path", ({ path, mains }) => {
    const tags = drawnMainTags(path);

    expect(tags).toHaveLength(mains);
    // Not a skip-link target: that id belongs to the layouts above alone.
    expect(tags.filter((tag) => tag.includes('id="main-content"'))).toEqual([]);
  });

  // The table above is every file that draws the link: a new layout that adds
  // it must be added there, and so held to the same rule. Found by the module
  // path as well as the tag, so a file that imports the component under another
  // name, loads it lazily, re-exports it or wraps it is found too.
  it("holds every file that draws the skip link to the rule above", () => {
    const drawing = listSourceFiles("src").filter((file) => {
      if (file.includes("__tests__")) return false;
      const code = stripComments(readRepoFile(file));
      return (
        code.includes("<SkipToMainLink") ||
        /["'][^"']*\/skip-to-main-link(?:\.tsx?)?["']/.test(code)
      );
    });

    expect(drawing.sort()).toEqual(SKIP_LINK_LAYOUTS.map(({ path }) => path).sort());
  }, CENSUS_TIMEOUT_MS);

  // Those same files are the only `.tsx` source files that draw a `<main>`
  // element, or give another element `role="main"`, so a page or component
  // rendered inside one of those layouts does not nest a second main landmark
  // in the layout's (ALP-912: the guest chores page did). Not read here: the
  // two standalone HTML documents built as strings in `.ts` files, which have
  // no layout around them, and HTML an officer writes, which is data: the
  // sanitiser turns an authored `<main>` into a `<div>` everywhere but a
  // lobby display layout's body (ALP-913, `page-content-html.test.ts`). A
  // surface outside those layouts that wants a `<main>` with no skip link
  // joins `MAIN_WITHOUT_SKIP_LINK`, not the table above.
  it("lets only the reviewed surfaces draw a main landmark", () => {
    const drawing = listSourceFiles("src").filter(
      (file) =>
        /\.tsx$/.test(file) &&
        !file.includes("__tests__") &&
        (drawnMainTags(file).length > 0 ||
          /\brole=\{?["']main["']/.test(stripComments(readRepoFile(file)))),
    );

    expect(drawing.sort()).toEqual(
      [...SKIP_LINK_LAYOUTS, ...MAIN_WITHOUT_SKIP_LINK].map(({ path }) => path).sort(),
    );
  }, CENSUS_TIMEOUT_MS);

  it("keeps the skip link's markup in one component, not copied into a layout", () => {
    const drawn = listSourceFiles("src").filter(
      (file) =>
        !file.includes("__tests__") &&
        readRepoFile(file).includes("Skip to main content"),
    );

    expect(drawn).toEqual(["src/components/skip-to-main-link.tsx"]);
  }, CENSUS_TIMEOUT_MS);

  it("keeps the shared error Alert on the AA danger pair", () => {
    const alert = readRepoFile("src/components/ui/alert.tsx");

    expect(alert).toContain(
      'error: "border-danger/20 bg-danger-muted text-danger"',
    );
    expect(alert).not.toMatch(/error:.*destructive/);
  });

  // #2187 P1 — the RESTYLE wire-up. The app core tokens no longer alias the
  // `--brand-*` shims: each resolves from the GENERATED substrate that
  // `buildClubThemeAppCss` emits at render time (`--gen-<token>` light /
  // `--gen-<token>-dark` dark), with a static default-palette fallback for the
  // no-stylesheet case. The fallback literals are derived from the same
  // substrate here so the CSS and the code cannot drift (F1: no `var(--brand-*)`
  // in the dark block; the #2144 split: `--accent`=neutral-4 ≠ `--muted`/
  // `--secondary`=neutral-3).
  it("resolves app presentation tokens from the generated substrate without remapping semantic status", () => {
    const globals = readRepoFile("src/app/globals.css");
    const start = globals.indexOf(".app-theme-scope {");
    const end = globals.indexOf("/* App headings pick up", start);
    const appThemeRules = globals.slice(start, end);
    const darkStart = appThemeRules.indexOf(".dark .app-theme-scope {");
    const lightRules = appThemeRules.slice(0, darkStart);
    // The dark CORE-token block only (up to its closing brace) — the F1 target.
    // Rules AFTER it (e.g. the `.bg-primary` charcoal outline) legitimately keep
    // brand refs and must not fall inside the grep-proof slice.
    const darkRules = appThemeRules.slice(
      darkStart,
      appThemeRules.indexOf("}", darkStart) + 1,
    );

    const fb = defaultAppRoleFallbacks(
      themeSeedsFromValues(DEFAULT_CLUB_THEME_VALUES),
    );

    const roleTokens = [
      "background",
      "foreground",
      "card",
      "card-foreground",
      "popover",
      "popover-foreground",
      "primary",
      "primary-foreground",
      "secondary",
      "secondary-foreground",
      "muted",
      "accent",
      "accent-foreground",
      "app-accent-text",
      "border",
      "input",
      "ring",
      "chart-1",
      "chart-2",
      "chart-3",
      "chart-4",
      "chart-5",
      "sidebar",
      "sidebar-foreground",
      "sidebar-primary",
      "sidebar-primary-foreground",
      "sidebar-accent",
      "sidebar-accent-foreground",
      "sidebar-border",
      "sidebar-ring",
    ];

    // Every role token wires to its generated prop with the derived fallback.
    for (const token of roleTokens) {
      expect(
        lightRules,
        `light --${token} must consume the generated substrate prop`,
      ).toContain(`--${token}: var(--gen-${token}, ${fb.light[token]});`);
      expect(
        darkRules,
        `dark --${token} must consume the generated substrate prop`,
      ).toContain(`--${token}: var(--gen-${token}-dark, ${fb.dark[token]});`);
    }

    // F1 grep-proof: no `var(--brand-*)` survives in the dark core block
    // (comments stripped, so this measures declarations, not prose).
    const darkDeclarations = stripCssComments(darkRules);
    expect(darkDeclarations).not.toMatch(/var\(--brand-/);

    // The #2144 hover fix: `--accent` (neutral-4) is one band off
    // `--muted`/`--secondary` (neutral-3) in BOTH modes — distinct hexes.
    expect(fb.light.accent).not.toBe(fb.light.muted);
    expect(fb.light.muted).toBe(fb.light.secondary);
    expect(fb.dark.accent).not.toBe(fb.dark.muted);
    expect(fb.dark.muted).toBe(fb.dark.secondary);

    // `--muted-foreground` is deliberately NOT routed through the substrate
    // (#2145): it stays a measured-AA derived tone, not a raw neutral step.
    expect(lightRules).toContain(
      "--muted-foreground: var(--app-muted-foreground,",
    );
    expect(darkRules).toContain(
      "--muted-foreground: var(--app-muted-foreground-dark,",
    );
    expect(lightRules).not.toContain("--muted-foreground: var(--gen-");
    expect(darkRules).not.toContain("--muted-foreground: var(--gen-");

    // No core token is expressed as an unmeasurable color-mix.
    expect(appThemeRules).not.toMatch(
      /--(?:background|foreground|card|card-foreground|popover|popover-foreground|secondary|secondary-foreground|muted|muted-foreground|accent|accent-foreground|sidebar|sidebar-foreground|sidebar-accent|sidebar-accent-foreground):\s*color-mix/,
    );
    expect(appThemeRules).toContain('[class~="hover:text-primary"]:hover');
    expect(appThemeRules).toContain(
      '.group:hover [class~="group-hover:text-primary"]',
    );
    expect(appThemeRules.match(/:not\(\.website-theme \*\)/g)).toHaveLength(4);
    expect(appThemeRules).toContain(":focus-visible:not(.website-theme *)");
    expect(appThemeRules).toContain("outline: 2px solid var(--ring) !important");
    expect(appThemeRules).toContain("outline-offset: 2px !important");
    expect(appThemeRules).toContain("--font-website-body");
    expect(appThemeRules).toContain("--font-website-heading");
    // The app block still declares no LEGACY 3-value semantic status tokens
    // (#1808): `--success`/`--success-muted`/`--success-foreground` (and the
    // warning/info/danger equivalents) stay curated on `:root`/`.dark`. The NEW
    // generated 12-step scales (`--success-1..12`, #2188 P2) ARE declared here on
    // purpose — they follow the club theme — so the guard is narrowed to the
    // 3-value forms only, never the numbered steps.
    expect(appThemeRules).not.toMatch(
      /--(?:success|warning|info|danger)(?::|-muted|-foreground)/,
    );
  });

  // #2188 P2 — the generated SEMANTIC + CATEGORICAL 12-step scales exposed as
  // consumable utilities (completing the plan-lock "numbered steps stay exposed"
  // clause). Same wiring shape as the role tokens above: each `--<scale>-<step>`
  // consumes `--gen-<scale>-<step>` (light) / `--gen-<scale>-<step>-dark` (dark)
  // with the shipped default seed's derived value as the static fallback, and is
  // surfaced to Tailwind via a `--color-<scale>-<step>` @theme entry. Fallbacks
  // are COMPUTED from buildAppThemeTokens, never copied literals (R9).
  it("exposes the generated semantic + categorical step scales with derived fallbacks", () => {
    const globals = readRepoFile("src/app/globals.css");
    const start = globals.indexOf(".app-theme-scope {");
    const end = globals.indexOf("/* App headings pick up", start);
    const appThemeRules = globals.slice(start, end);
    const darkStart = appThemeRules.indexOf(".dark .app-theme-scope {");
    const lightRules = appThemeRules.slice(0, darkStart);
    const darkRules = appThemeRules.slice(
      darkStart,
      appThemeRules.indexOf("}", darkStart) + 1,
    );

    const { tokens } = buildAppThemeTokens(
      themeSeedsFromValues(DEFAULT_CLUB_THEME_VALUES),
    );
    const EXPOSED_SCALES = [
      "success",
      "warning",
      "info",
      "danger",
      "cat1",
      "cat2",
      "cat3",
      "cat4",
      "cat5",
    ];

    for (const scale of EXPOSED_SCALES) {
      for (let step = 1; step <= 12; step++) {
        const light = tokens[`--gen-${scale}-${step}`];
        const dark = tokens[`--gen-${scale}-dark-${step}`];
        expect(light, `${scale}-${step} light gen token`).toMatch(
          /^#[0-9a-f]{6}$/,
        );
        expect(dark, `${scale}-${step} dark gen token`).toMatch(
          /^#[0-9a-f]{6}$/,
        );
        expect(
          lightRules,
          `light --${scale}-${step} must consume the generated substrate prop`,
        ).toContain(`--${scale}-${step}: var(--gen-${scale}-${step}, ${light});`);
        expect(
          darkRules,
          `dark --${scale}-${step} must consume the generated substrate prop`,
        ).toContain(
          `--${scale}-${step}: var(--gen-${scale}-${step}-dark, ${dark});`,
        );
        // #2188 P2 — the @theme token carries a STATIC default-seed fallback so a
        // scope with no injected step vars (or no sheet at all) never falls
        // through to transparent. The fallback equals the light gen value (R9).
        expect(
          globals,
          `@theme must surface bg/text/border-${scale}-${step} with its default fallback`,
        ).toContain(`--color-${scale}-${step}: var(--${scale}-${step}, ${light});`);
      }
    }
  });

  // #2188 P2 (lens BLOCKER-2) — the website scope (`.website-theme`) consumes the
  // step utilities (form callouts etc.) but sits OUTSIDE `.app-theme-scope`, so
  // it gets its own generated step vars from `buildClubThemeCss`. Without them a
  // `bg-danger-3` public-page callout would resolve to nothing. Pinned against
  // the same generator, mutation-proof.
  it("resolves the step scales in the website scope from the club stylesheet", () => {
    const css = buildClubThemeCss(DEFAULT_CLUB_THEME_VALUES);
    // A `.website-theme` block declares the exposed step vars.
    expect(css).toMatch(/\.website-theme\{[^}]*--success-3:/);
    const { tokens } = buildAppThemeTokens(
      themeSeedsFromValues(DEFAULT_CLUB_THEME_VALUES),
    );
    for (const scale of ["success", "warning", "info", "danger", "cat1", "cat5"]) {
      for (const step of [3, 9, 11]) {
        expect(
          css,
          `website scope must declare --${scale}-${step}`,
        ).toContain(`--${scale}-${step}:${tokens[`--gen-${scale}-${step}`]};`);
      }
    }
    // Mutation guard: a scope that DROPPED the step vars would fail the above.
    expect(css).not.toMatch(/\.website-theme\{\}/);
  });

  // #2217 (theme burndown ITEM A) — the website SEMANTIC ROLE tokens are migrated
  // OFF the `--brand-*` shims and `color-mix()` recipes ONTO the generated
  // substrate steps. `buildClubThemeCss` injects them (per-club override), and the
  // globals.css `.website-theme` static block carries the DEFAULT palette's
  // resolved hexes as the no-stylesheet fallback. This pins BOTH halves against the
  // resolver so the CSS literals and the derivation cannot drift, and guards the
  // preserved branded look (gold primary/ring, dark charcoal nav).
  it("resolves the website role tokens from the substrate (no brand shims / mixes)", () => {
    const seeds = themeSeedsFromValues(DEFAULT_CLUB_THEME_VALUES);
    const css = buildClubThemeCss(DEFAULT_CLUB_THEME_VALUES);
    const roles = defaultWebsiteRoleFallbacks(seeds);

    // The injected `.website-theme` block carries every resolved role token, so a
    // per-club sheet overrides the static fallback by source order.
    const injected = serializeWebsiteRoleTokens(seeds);
    expect(css).toContain(injected);
    for (const role of Object.keys(WEBSITE_ROLE_ALIASES)) {
      expect(css, `injected --${role}`).toContain(`--${role}:${roles[role]};`);
    }

    // The globals.css static `.website-theme { … }` block declares each role with
    // the DEFAULT resolved hex, names no brand shim, and carries no `color-mix`.
    const globals = readRepoFile("src/app/globals.css");
    const start = globals.indexOf(".website-theme {");
    const block = globals.slice(start, globals.indexOf("}", start));
    expect(start).toBeGreaterThan(0);
    expect(block).not.toContain("var(--brand-");
    expect(block).not.toContain("color-mix");
    for (const role of Object.keys(WEBSITE_ROLE_ALIASES)) {
      expect(block, `static --${role} fallback`).toContain(
        `--${role}: ${roles[role]};`,
      );
    }

    // The BRANDED look is preserved: the accent (gold) is the primary/action, the
    // focus ring, and the sidebar action; the nav surface stays the darkest ink.
    const light = buildAppThemeTokens(seeds).tokens;
    const gold = light["--gen-accent-9"];
    const darkInk = light["--gen-neutral-12"];
    const lightPage = light["--gen-neutral-1"];
    expect(roles.primary).toBe(gold);
    expect(roles.ring).toBe(gold);
    expect(roles["sidebar-primary"]).toBe(gold);
    expect(roles.sidebar).toBe(darkInk);
    expect(roles.background).toBe(lightPage);
    expect(roles["sidebar-foreground"]).toBe(lightPage);
  });

  // #2145 — the CSS half of the derived muted role. The value itself is derived
  // and gated in `club-theme-schema.test.ts`; this pins the wiring in
  // `globals.css` that makes the derived value reach the token, and the static
  // fallback that stands in when no ClubTheme stylesheet has been injected.
  it("wires the derived app muted role to the injected tokens", () => {
    const globals = readRepoFile("src/app/globals.css");
    const start = globals.indexOf(".app-theme-scope {");
    const end = globals.indexOf("/* App headings pick up", start);
    const appThemeRules = globals.slice(start, end);
    const darkStart = appThemeRules.indexOf(".dark .app-theme-scope {");
    const lightRules = appThemeRules.slice(0, darkStart);
    const darkRules = appThemeRules.slice(darkStart);
    const fallback = deriveAppMutedForeground(DEFAULT_CLUB_THEME_VALUES);

    // The literal fallbacks are the derivation of the shipped default palette.
    // Hardcoding them in CSS is unavoidable (the static sheet cannot run the
    // derivation), so this is the pin that stops the two drifting apart.
    expect(lightRules).toContain(
      `--muted-foreground: var(--app-muted-foreground, ${fallback.light});`,
    );
    expect(darkRules).toContain(
      `--muted-foreground: var(--app-muted-foreground-dark, ${fallback.dark});`,
    );

    // The fallback must be a solid colour, not a color-mix: a mix is
    // unmeasurable from the contrast gate, which is the same reason every other
    // app text token in this block stays a solid brand endpoint.
    expect(fallback.light).toMatch(/^#[0-9a-f]{6}$/);
    expect(fallback.dark).toMatch(/^#[0-9a-f]{6}$/);

    // #2146 print pairing: BOTH blocks must declare `--muted-foreground`, so
    // excluding the dark block from print media leaves the light derived tone
    // standing on paper. `print-light-palette-contract.test.ts` derives its
    // healed-token set from exactly this pairing.
    expect(lightRules).toContain("--muted-foreground:");
    expect(darkRules).toContain("--muted-foreground:");
  });

  // #2187 J8 — the A6 candidate-ii card treatment is tint (neutral-1 card on
  // neutral-2 page, already wired via `--card`) PLUS the pinned J8 elevation
  // shadow. The shadow variables `--gen-card-shadow` / `--gen-card-shadow-dark`
  // are emitted by `buildClubThemeAppCss`; without a consumer they render nothing.
  // This pins the `globals.css` wiring that makes them reach the shadcn Card
  // surface, and the static fallback that stands in with no ClubTheme injected,
  // so the treatment cannot silently vanish.
  it("wires the J8 card shadow onto the app Card surface", () => {
    const globals = readRepoFile("src/app/globals.css");

    // The light rule applies on screen AND print; it is keyed on `.bg-card.shadow`
    // so popovers/dialogs (bg-popover/bg-background, shadow-md/-lg) are untouched.
    expect(globals).toContain(
      ".app-theme-scope .bg-card.shadow:not(.website-theme *) {",
    );
    expect(globals).toContain(
      `box-shadow: var(--gen-card-shadow, ${CARD_SHADOW.light});`,
    );

    // The dark rule is screen-only (@media not print) so a printed card keeps the
    // light J8 shadow, mirroring the #2146 dark-shadow handling.
    expect(globals).toContain(
      ".dark .app-theme-scope .bg-card.shadow:not(.website-theme *) {",
    );
    expect(globals).toContain(
      `box-shadow: var(--gen-card-shadow-dark, ${CARD_SHADOW.dark});`,
    );

    // `box-shadow` is set OUTRIGHT (not via `--tw-shadow-color`), which replaces
    // Tailwind's `.shadow` composite so exactly ONE shadow — the J8 one — renders.
    // The light fallback is the same J8 value the guarantee sweep pins for G5a.
    expect(CARD_SHADOW.light).toBe(G5A_CARD_SEPARATION.boxShadow);

    // The Card component emits the base `shadow` utility that this rule overrides;
    // if it ever switched to a non-`shadow` elevation the selector would miss it.
    const card = readRepoFile("src/components/ui/card.tsx");
    expect(card).toMatch(/bg-card[^"]*\bshadow\b/);
  });

  // The fallback above is only ever used when NO ClubTheme sheet is injected —
  // and in that case the surrounding surfaces come from the `:root`/`.dark`
  // literals, not from `DEFAULT_CLUB_THEME_VALUES`. Deriving the fallback from
  // the default palette is therefore only correct because those two agree.
  // Nothing asserted that until now, so a `:root` retune would have left the
  // un-themed app pairing a tone derived from one palette against surfaces from
  // another, with every existing test still green.
  //
  // #2187: the club theme contracted from seven stored brand columns to three
  // seeds (`brandGold`/`brandDeep`/`brandSafety`). Those three are the only
  // values `DEFAULT_CLUB_THEME_VALUES` still carries, and the globals.css `:root`
  // comment requires them to stay in lockstep with it "so the static app chrome
  // and the DB default agree for a fresh fork". The four former-column surfaces
  // (charcoal/ridge/mist/snow) are no longer stored — they are derived at render
  // time from the substrate neutral ramp (see `deriveBrandShims`) — so they are
  // dropped from this byte-identity pin. Their static `:root` fallbacks are a
  // separate globals.css concern, not a `DEFAULT_CLUB_THEME_VALUES` mirror.
  it("keeps the un-themed :root seed surfaces byte-identical to the default palette", () => {
    const globals = readRepoFile("src/app/globals.css");
    const rootRules = globals.slice(
      globals.indexOf(":root {"),
      globals.indexOf("@media not print {"),
    );

    expect(rootRules).toContain(":root {");

    for (const [variable, value] of [
      ["--brand-gold", DEFAULT_CLUB_THEME_VALUES.brandGold],
      ["--brand-deep", DEFAULT_CLUB_THEME_VALUES.brandDeep],
      ["--brand-safety", DEFAULT_CLUB_THEME_VALUES.brandSafety],
    ] as const) {
      expect(rootRules).toContain(`${variable}: ${value};`);
    }
  });

  // #2145 — the clamp checks the curated semantic `*-muted` panel fills, which
  // #1808 deliberately leaves OUT of `app-theme-scope`. That means the values
  // live in `globals.css` and are copied into `club-theme-schema.ts`, so this
  // is the pin that stops a retune of one silently invalidating the other.
  it("keeps the semantic muted surfaces the clamp checks in step with globals.css", () => {
    const globals = readRepoFile("src/app/globals.css");
    const schema = readRepoFile("src/lib/club-theme-schema.ts");
    const darkStart = globals.indexOf("@media not print {");
    const rootRules = globals.slice(globals.indexOf(":root {"), darkStart);
    const darkRules = globals.slice(
      darkStart,
      globals.indexOf(".website-theme {", darkStart),
    );

    expect(darkStart).toBeGreaterThan(0);

    for (const token of ["warning", "info", "success", "danger"] as const) {
      const light = new RegExp(`--${token}-muted:\\s*(#[0-9a-f]{6});`).exec(
        rootRules,
      );
      const dark = new RegExp(`--${token}-muted:\\s*(oklch\\([^)]*\\));`).exec(
        darkRules,
      );

      expect(light, `light --${token}-muted in globals.css`).not.toBeNull();
      expect(dark, `dark --${token}-muted in globals.css`).not.toBeNull();
      expect(schema).toContain(`"${light![1]}", // --${token}-muted`);
      expect(schema).toContain(`"${dark![1]}", // --${token}-muted`);
    }
  });

  // #2145 — `--border` is deliberately NOT in the clamp set, on the grounds
  // that a hairline colour is not a text background. Dark mode remaps
  // `bg-{neutral}-200` onto `--border`, so that reasoning only holds while no
  // `bg-{neutral}-200` element carries de-emphasised text. It did: a
  // `bg-slate-200 text-slate-500` badge in `page-content-panel.tsx` resolved to
  // muted-on-border at 3.74:1 (default) and 3.54:1 (Tokoroa) in dark mode. It
  // now uses `bg-muted text-muted-foreground`. This keeps the exclusion honest.
  //
  // The scan deliberately does NOT anchor on `className=`. The house idiom is
  // `cn("…", cond && "…")`, so an anchored scan skips exactly the files this
  // issue had to fix (`allocation-chip.tsx`, `bucket-board.tsx`) and would not
  // have caught the original `page-content-panel.tsx` offender had it been
  // written the house way. Instead every quoted string literal is a context in
  // its own right, and every `cn(…)` argument list is a context too — so a pair
  // split across two arguments of one `cn()` call is still seen as one class
  // set.
  it("keeps de-emphasised text off the neutral-200 surfaces that remap to --border", () => {
    const hasBorderSurface = (classes: string) =>
      /(?:^|\s)bg-(?:slate|gray|zinc|neutral|stone)-200(?:\s|$)/.test(classes);
    const hasMutedText = (classes: string) =>
      /(?:^|\s)text-(?:muted-foreground|(?:slate|gray|zinc|neutral|stone)-(?:300|400|500|600|700))(?:\s|$)/.test(
        classes,
      );

    const offenders = listSourceFiles("src")
      // `.ts` as well as `.tsx`: class strings live in plain modules too
      // (`chip-tones.ts` is a whole file of them). Test files are excluded —
      // they render nothing, and the probe test below deliberately contains
      // offending strings.
      .filter((path) => /\.tsx?$/.test(path) && !path.includes("__tests__"))
      .flatMap((path) =>
        classStringContexts(readRepoFile(path))
          .filter(
            (classes) => hasBorderSurface(classes) && hasMutedText(classes),
          )
          .map((classes) => `${path}: ${classes}`),
      );

    expect(offenders).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  // The widened scan above is only worth anything if it actually sees the house
  // idiom, so its reach is pinned directly rather than assumed. The three probes
  // are the shapes the previous `className=`-anchored regex missed: the second
  // and third both come straight from files this PR touches.
  it("sees neutral-200 pairings through cn(), not just className=", () => {
    const probes = [
      '<span className="bg-slate-200 px-1 text-slate-500" />',
      '<span className={cn("rounded bg-slate-200 px-1", "text-slate-500")} />',
      '<span className={cn("rounded bg-slate-200 px-1 text-slate-500", x && "z")} />',
    ];

    for (const probe of probes) {
      const contexts = classStringContexts(probe);
      expect(
        contexts.some(
          (classes) =>
            /(?:^|\s)bg-slate-200(?:\s|$)/.test(classes) &&
            /(?:^|\s)text-slate-500(?:\s|$)/.test(classes),
        ),
        `the neutral-200 scan cannot see: ${probe}`,
      ).toBe(true);
    }

    // …and it must not fire on a pairing that is split across two SEPARATE
    // elements, which is not a pairing at all.
    expect(
      classStringContexts(
        '<span className="bg-slate-200" /><span className="text-slate-500" />',
      ).some(
        (classes) =>
          /bg-slate-200/.test(classes) && /text-slate-500/.test(classes),
      ),
    ).toBe(false);
  });

  // #2145 — the prose in ARCHITECTURE.md previously claimed the derived tone was
  // guaranteed "on any app surface", which was never true: the guarantee is
  // over a finite, named list. Docs overclaiming what the code delivers has been
  // the recurring defect across this branch family, so the list is pinned rather
  // than trusted. Every checked surface must be NAMED in the doc section, and
  // every excluded one must be named as excluded.
  it("keeps the documented clamp surfaces in step with the ones the code checks", () => {
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    const start = architecture.indexOf(
      "**`--muted-foreground` is a DERIVED tone",
    );
    const section = architecture.slice(
      start,
      architecture.indexOf("Two contract tests in", start),
    );

    expect(start).toBeGreaterThan(0);
    expect(section).not.toHaveLength(0);

    for (const token of [
      ...APP_MUTED_FOREGROUND_LIGHT_SURFACE_TOKENS,
      ...APP_MUTED_FOREGROUND_DARK_SURFACE_TOKENS,
    ]) {
      expect(section, `${token} is checked but never named in the docs`).toContain(
        `\`${token}\``,
      );
    }

    const excluded = section.slice(section.indexOf("Deliberately **not** in"));
    for (const token of APP_MUTED_FOREGROUND_EXCLUDED_SURFACES) {
      expect(
        excluded,
        `${token} is excluded but the docs never say so`,
      ).toContain(`\`${token}\``);
      expect(
        APP_MUTED_FOREGROUND_LIGHT_SURFACE_TOKENS as readonly string[],
      ).not.toContain(token);
      expect(
        APP_MUTED_FOREGROUND_DARK_SURFACE_TOKENS as readonly string[],
      ).not.toContain(token);
    }

    // Whitespace-normalised, so a claim that happens to wrap across lines is
    // still caught. The un-normalised `toContain` this replaced would have
    // missed a wrapped occurrence of its own two banned phrases.
    const flat = section.replace(/\s+/g, " ");

    // The doc must not restate a claim the code does not deliver. The first two
    // are the absolute claims this section originally made. The rest are PARITY
    // claims, which are false BY CONSTRUCTION: the derived tone carries 0.41-0.59
    // of `--foreground`'s ratio on the shipped palettes, and being less readable
    // than `--foreground` is the entire point of the role. Re-wording an
    // overclaim rather than repeating one is what got past the first version of
    // this pin, so the positive shape assertions below matter more than this
    // list.
    for (const claim of [
      /on any app surface/i,
      /every background it can appear on/i,
      /never less readable than/i,
      /no less readable than/i,
      /at least as readable as/i,
      /as readable as `--foreground`/i,
      /never worse than `--foreground` on any surface/i,
    ]) {
      expect(flat, `docs restate an overclaim matching ${claim}`).not.toMatch(
        claim,
      );
    }

    // …and it must state the guarantee in its actual TWO-BRANCH shape, plus the
    // fact that the tone is deliberately weaker than `--foreground`. A future
    // edit that deletes the qualifications and leaves a bare claim fails here
    // even if it invents wording no ban above anticipates.
    expect(flat, "the AA branch of the guarantee is not stated").toMatch(
      /where `--foreground` itself clears 4\.5:1/i,
    );
    expect(flat, "the inherited-failure branch is not stated").toMatch(
      /where `--foreground` itself fails AA/i,
    );
    expect(flat, "the surfaces the guarantee covers are not bounded").toMatch(
      /in the table above/i,
    );
    expect(
      flat,
      "the docs do not say the tone is deliberately less readable than --foreground",
    ).toMatch(/deliberately LESS readable than `--foreground`/);
  });

  // #2145 — the site-style wizard preview overlays inline `--brand-*` values on
  // `app-theme-scope`. `--muted-foreground` does NOT resolve from those: it
  // resolves from the injected `--app-muted-foreground*` pair, so without these
  // two the preview paints the STATIC fallback (the DEFAULT palette's tone)
  // regardless of the palette being edited — on the one screen where an admin
  // evaluates the feature.
  it("feeds the derived muted tones into the site-style wizard preview", () => {
    const wizard = readRepoFile(
      "src/app/(admin)/admin/website/site-style/site-style-wizard.tsx",
    );
    const preview = wizard.slice(
      wizard.indexOf("function previewStyle("),
      wizard.indexOf("export function SiteStyleWizard"),
    );

    expect(preview).toContain("deriveAppMutedForeground(values)");
    expect(preview).toContain('"--app-muted-foreground": muted.light');
    expect(preview).toContain('"--app-muted-foreground-dark": muted.dark');
    // The preview is applied to the element whose sample label is muted, so the
    // two must not drift apart.
    expect(wizard).toContain("previewStyle(values)");
    expect(wizard).toContain("text-muted-foreground");
  });

  it("keeps app brand utilities on solid gated text/background pairs", () => {
    const globals = readRepoFile("src/app/globals.css");
    const componentRules = globals.slice(
      globals.indexOf("@layer components"),
      globals.indexOf(".app-theme-scope {"),
    );

    for (const utility of [
      "app-brand-mark",
      "app-nav-link-active",
      "app-step-active",
      "app-chip-brand",
    ]) {
      const start = componentRules.indexOf(`.${utility} {`);
      const end = componentRules.indexOf("}", start);
      const rule = componentRules.slice(start, end);
      expect(rule).toContain("bg-brand-gold");
      expect(rule).toContain("text-brand-charcoal");
      expect(rule).not.toMatch(/bg-brand-gold\//);
      expect(rule).not.toContain("dark:text-brand-gold");
    }

    const calloutStart = componentRules.indexOf(".app-callout-brand {");
    const calloutEnd = componentRules.indexOf("}", calloutStart);
    const calloutRule = componentRules.slice(calloutStart, calloutEnd);
    expect(calloutRule).toContain("bg-card");
    expect(calloutRule).toContain("text-card-foreground");
    expect(calloutRule).not.toMatch(/bg-brand-gold\//);
  });

  it("uses semantic app text roles across admin navigation and setup surfaces", () => {
    const semanticTextFiles = [
      "src/app/(admin)/admin/rules/booking-policies/page.tsx",
      "src/app/(admin)/admin/messages/notifications/page.tsx",
      "src/app/(admin)/admin/lodge-ops/roster/[date]/print/page.tsx",
      "src/app/(admin)/admin/settings/setup/finance/page.tsx",
      "src/app/(admin)/admin/settings/setup/setup-page-client.tsx",
      "src/app/(admin)/admin/website/site-style/page.tsx",
      "src/app/(admin)/admin/finance/xero/page.tsx",
      // The Xero setup surface's markup moved to the client body when its page
      // became a thin server wrapper for the guided wizard (#2080); the semantic
      // text-role contract follows the markup.
      "src/app/(admin)/admin/finance/xero/_components/xero-setup-page-client.tsx",
      "src/components/admin-hub-page.tsx",
      "src/components/admin/back-link.tsx",
    ];

    for (const path of semanticTextFiles) {
      const source = readRepoFile(path);
      expect(source, path).toContain("text-foreground");
      expect(source, path).not.toContain("text-brand-charcoal");
      expect(source, path).not.toContain("dark:text-brand-gold");
    }

    const wizard = readRepoFile(
      "src/app/(admin)/admin/website/site-style/site-style-wizard.tsx",
    );
    expect(wizard).toContain(
      '"border-brand-gold bg-brand-gold text-brand-charcoal"',
    );
    expect(wizard).toContain(
      '<ActiveStepIcon className="h-5 w-5 text-foreground" />',
    );
    expect(wizard).not.toContain("bg-brand-gold/20 text-brand-charcoal");

    // This section's two Save buttons used to be raw <button> elements painted
    // with `bg-brand-charcoal text-brand-snow`, and the pin here existed to keep
    // the foreground on `text-brand-snow` rather than raw `text-white`. #2142
    // moved them onto the shared `ViewOnlyActionButton`/`Button`, whose default
    // variant is `bg-primary text-primary-foreground` — semantic tokens that
    // follow the club theme, which is strictly what the old pin was reaching
    // for. The pin is therefore restated as the stronger property: no raw brand
    // fill is hand-painted onto a control in this file at all.
    const publicRequests = readRepoFile(
      "src/components/admin/booking-policies/public-booking-requests-section.tsx",
    );
    expect(publicRequests).not.toMatch(/bg-brand-charcoal/);
    expect(publicRequests).not.toMatch(/text-white/);
    // Deliberately NOT a count of `<ViewOnlyActionButton`: how many gated
    // controls this section happens to have is not a theme contract, and pinning
    // it here would fail the day a third one is legitimately added. The
    // behaviour — that every Save in this section is gated — is covered where it
    // belongs, in `save-view-only-gating.test.tsx` (#2142 review).
  });

  it("keeps text-bearing calendar states off interpolated brand fills", () => {
    for (const path of [
      "src/components/admin/occupancy-calendar.tsx",
      "src/components/booking-calendar.tsx",
    ]) {
      const source = readRepoFile(path);
      expect(source, path).not.toMatch(
        /bg-brand-gold\/(?:10|15|20|25)[^"\n]*(?:text-|font-)/,
      );
      expect(source, path).not.toContain("dark:text-brand-gold");
    }
  });

  it("rejects endpoint-crossing opacity variants on app text surfaces", () => {
    // Both endpoint palettes pass the save gate, but Tailwind's transparent
    // composites cross back toward the foreground and fail AA.
    expect(contrastRatio("#757575", "#1a1a1a") ?? 21).toBeLessThan(4.5);
    expect(contrastRatio("#767676", "#737373") ?? 21).toBeLessThan(4.5);
    expect(contrastRatio("#767676", "#0c0c0c") ?? 21).toBeLessThan(4.5);
    expect(contrastRatio("#767676", "#726d6d") ?? 21).toBeLessThan(4.5);

    const appSources = [
      ...listSourceFiles("src/app/(admin)"),
      ...listSourceFiles("src/app/(authenticated)"),
      ...listSourceFiles("src/components"),
    ].filter((path) => {
      const normalized = path.replaceAll("\\", "/");
      return (
        !normalized.includes("/__tests__/") &&
        !normalized.includes("/website") &&
        normalized !== "src/components/ui/skeleton.tsx"
      );
    });
    const transparentAppBackground =
      /(?:^|[\s"'`])(?:hover:|active:|focus:|dark:|data-\[[^\]]+\]:)*bg-(?:background|foreground|card|popover|primary|secondary|muted|accent|brand-(?:gold|charcoal|deep|mist|snow))\/\d+/m;

    for (const path of appSources) {
      const source = readRepoFile(path);
      expect(source, path).not.toMatch(transparentAppBackground);
    }

    const button = readRepoFile("src/components/ui/button.tsx");
    const globals = readRepoFile("src/app/globals.css");
    const wizard = readRepoFile(
      "src/app/(admin)/admin/website/site-style/site-style-wizard.tsx",
    );
    const themeSwitcher = readRepoFile("src/components/theme-switcher.tsx");
    expect(button).not.toContain("hover:bg-primary/90");
    expect(globals).not.toContain("hover:bg-brand-gold/90");
    expect(wizard).not.toContain("bg-muted/45");
    expect(themeSwitcher).not.toContain("text-foreground/75");

    const bedAllocationSources = listSourceFiles(
      "src/app/(admin)/admin/booking-desk/bed-allocation/_components",
    ).map(readRepoFile);
    expect(bedAllocationSources.join("\n")).not.toContain("tintClassName");
    expect(bedAllocationSources.join("\n")).not.toMatch(
      /bg-[a-z]+-50\/45|dark:bg-[a-z]+-950\/20/,
    );
  }, CENSUS_TIMEOUT_MS);

  it("keeps Site Style app chrome semantic while fixed code previews stay isolated", () => {
    const page = readRepoFile("src/app/(admin)/admin/website/site-style/page.tsx");
    const wizard = readRepoFile(
      "src/app/(admin)/admin/website/site-style/site-style-wizard.tsx",
    );

    expect(page).not.toMatch(/text-slate-(?:500|900)/);
    expect(wizard).not.toContain('className="text-lg font-semibold text-slate-900"');
    expect(wizard).not.toMatch(/text-sm (?:font-medium )?text-slate-(?:600|900)/);
    expect(wizard).not.toContain("text-xs font-medium text-slate-700");
    expect(wizard).toContain(
      "bg-slate-950 p-3 text-xs text-slate-100",
    );
    expect(wizard).toContain(
      "border border-slate-300 bg-white p-3 font-mono text-xs text-slate-900",
    );
  });
});
