import { adminMenuPath } from "@/lib/admin-menu-path";
import { cache } from "react";
import type { PrismaClient } from "@prisma/client";
import {
  CLUB_MODULE_SETTINGS_ID,
  DEFAULT_MODULE_SETTINGS,
  MODULE_DEFINITIONS,
  MODULE_KEYS,
  getEffectiveModuleFlags,
  readClubModuleSettingsRecord,
  resolveModuleDependencies,
  type ClubModuleSettingsRecord,
  type ModuleKey,
  type ModuleSettingsValues,
} from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import type { ClubFormat } from "@/lib/club-format";

// Re-exported from its home beside the canonical select (#2996); the importers
// that reached it here keep working.
export { CLUB_MODULE_SETTINGS_ID };

type ModuleReadinessStatus =
  | "ready"
  | "admin_disabled"
  // MG1 (#2306) added a fourth state, `not_available_yet`, for a module whose
  // flag existed before its behaviour did. `memberGuests` was its only producer
  // and MG2 (#2307) shipped that behaviour, so the state is gone with it rather
  // than left as an unreachable branch a reader has to reason about.
  | "credentials_missing";

interface ModuleStatus {
  key: ModuleKey;
  label: string;
  description: string;
  adminEnabled: boolean;
  effectiveEnabled: boolean;
  readiness: {
    status: ModuleReadinessStatus;
    message: string;
    dependencies: string[];
  };
}

export interface ClubModuleSettingsPayload {
  settings: ModuleSettingsValues;
  modules: ModuleStatus[];
  updatedAt: string | null;
  updatedByMemberId: string | null;
}

export function normalizeClubModuleSettings(
  record?: Partial<ClubModuleSettingsRecord> | null,
): ModuleSettingsValues {
  return Object.fromEntries(
    MODULE_KEYS.map((key) => [key, record?.[key] ?? DEFAULT_MODULE_SETTINGS[key]]),
  ) as ModuleSettingsValues;
}

function readinessMessage(params: {
  key: ModuleKey;
  label: string;
  adminEnabled: boolean;
  /**
   * Whether the Google Analytics integration has a valid measurement ID saved
   * (#2573). Resolved by the CALLER, because it is a database read and this
   * function is synchronous — and left `undefined` when the caller had no reason
   * to resolve it, which reads as "not configured" and so keeps the readiness
   * message fail-closed.
   */
  analyticsConfigured?: boolean;
  /**
   * Whether the Alpine Central Server (ServerNZ) API key is stored. Resolved by
   * the CALLER (a DB read of the encrypted credential store); `undefined` reads
   * as "not configured" so readiness stays fail-closed.
   */
  alpineServerConfigured?: boolean;
}): { status: ModuleReadinessStatus; message: string } {
  if (!params.adminEnabled) {
    return {
      status: "admin_disabled",
      message: `${params.label} is turned off in the admin Modules settings.`,
    };
  }

  // MG1's `memberGuests` "not available yet" branch stood here for exactly one
  // release and is deleted by MG2 (#2307), in the same change that turns the
  // widening on — as MG1's own comment instructed. The module now gates real
  // behaviour, so it reports itself ready like any other credential-free module,
  // and `member-guest-widening.test.ts` asserts both that it does and that no
  // `not_available_yet` state survives anywhere in this file.

  if (
    params.key === "addressAutocomplete" &&
    (!process.env.ADDY_API_KEY?.trim() || !process.env.ADDY_API_SECRET?.trim())
  ) {
    return {
      status: "credentials_missing",
      message:
        "Address autocomplete is enabled, but ADDY_API_KEY and ADDY_API_SECRET are not both configured.",
    };
  }

  // Google sign-in credentials are DB-only now (#2087) and the module cannot be
  // enabled until a real OAuth verify passes (the enable-gate in
  // PUT /api/admin/modules), so an ENABLED googleLogin is already configured +
  // verified — there is no env var to check here. Setup + verification live on
  // the in-app Google sign-in setup wizard.

  // Google Analytics configuration is DB-only since #2573 (measurement ID, consent
  // banner mode and message), and `NEXT_PUBLIC_GA_MEASUREMENT_ID` was removed from
  // runtime entirely in the same change — there is no environment variable left to
  // check here, and no fallback to it. So an enabled-but-unconfigured module points
  // the admin at the in-app setup instead of at a deploy-time variable.
  if (params.key === "analytics" && !params.analyticsConfigured) {
    return {
      status: "credentials_missing",
      message:
        `Google Analytics is enabled, but no valid GA4 measurement ID has been saved. Complete the setup under ${adminMenuPath("integrations", { within: ["Google Analytics"] })}.`,
    };
  }

  // The ServerNZ integration is enabled but has no API key stored yet — point
  // the admin at the setup on the Integrations hub.
  if (params.key === "alpineCentralServer" && !params.alpineServerConfigured) {
    return {
      status: "credentials_missing",
      message:
        `Alpine Central Server is enabled, but no API key has been saved. Complete the setup under ${adminMenuPath("alpine-server-setup")}.`,
    };
  }

  return {
    status: "ready",
    message: `${params.label} is enabled.`,
  };
}

function buildModuleStatusList(
  settings: ModuleSettingsValues,
  format: ClubFormat,
  context?: ModuleStatusContext,
): ModuleStatus[] {
  return MODULE_KEYS.map((key) => {
    const definition = MODULE_DEFINITIONS[key];
    const adminEnabled = settings[key];
    const readiness = readinessMessage({
      key,
      label: definition.label,
      adminEnabled,
      analyticsConfigured: context?.analyticsConfigured,
      alpineServerConfigured: context?.alpineServerConfigured,
    });

    return {
      key,
      label: definition.label,
      description: definition.description,
      adminEnabled,
      effectiveEnabled: adminEnabled,
      readiness: {
        ...readiness,
        dependencies: resolveModuleDependencies(definition, format, adminMenuPath),
      },
    };
  });
}

/**
 * Readiness facts a caller has already resolved. Optional throughout: a caller that
 * omits one gets the fail-closed reading of it (#2573).
 */
export interface ModuleStatusContext {
  analyticsConfigured?: boolean;
  alpineServerConfigured?: boolean;
}

export function buildClubModuleSettingsPayload(
  format: ClubFormat,
  record?: Partial<ClubModuleSettingsRecord> | null,
  context?: ModuleStatusContext,
): ClubModuleSettingsPayload {
  const settings = normalizeClubModuleSettings(record);

  return {
    settings,
    modules: buildModuleStatusList(settings, format, context),
    updatedAt: record?.updatedAt?.toISOString() ?? null,
    updatedByMemberId: record?.updatedByMemberId ?? null,
  };
}

export async function loadClubModuleSettings(
  format: ClubFormat,
): Promise<ClubModuleSettingsPayload> {
  // Keep this server-only dependency behind the one admin-read path that needs it.
  // `loadEffectiveModuleFlags()` is also imported by Node-side maintenance and E2E
  // seed scripts; a top-level import would evaluate the bare `server-only` package
  // in `tsx` before those scripts can run (#2573).
  const analyticsConfiguredPromise = import("@/lib/analytics-settings").then(
    ({ isAnalyticsIntegrationConfigured }) =>
      isAnalyticsIntegrationConfigured(),
  );
  // Same lazy-import discipline: keep this server-only credential read off the
  // module graph that maintenance/E2E scripts evaluate.
  const alpineServerConfiguredPromise = import("@/lib/servernz-config").then(
    ({ isServerNzConfigured }) => isServerNzConfigured(),
  );
  const [record, analyticsConfigured, alpineServerConfigured] =
    await Promise.all([
      readClubModuleSettingsRecord(prisma),
      // Never throws: a read failure reports "not configured", which shows the
      // "complete the setup" readiness message rather than failing the whole page.
      analyticsConfiguredPromise,
      alpineServerConfiguredPromise,
    ]);

  return buildClubModuleSettingsPayload(format, record, {
    analyticsConfigured,
    alpineServerConfigured,
  });
}

const DISABLED_MODULE_FLAGS: FeatureFlags = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, false]),
) as FeatureFlags;

/**
 * THE SAME FLAGS, WITHOUT THE FALLBACK — for evidence, not for product paths.
 *
 * `loadEffectiveModuleFlags` below logs a failed read and returns
 * `DISABLED_MODULE_FLAGS`, which is the right product behaviour: a module whose
 * settings cannot be read is treated as off, and a club sees a smaller
 * application rather than an error.
 *
 * IT IS WRONG FOR AN EVIDENCE PATH. "Xero is off" is a real answer this platform
 * gives, and it is the answer that makes the subscription lockout `NO_BLOCK` — so a
 * transient database failure turns an enforcing club's diagnostic into a confident
 * "nothing is blocking this member", with no marker that anything failed. The
 * absence of an answer must be reported as an absence (`evidence_unavailable`),
 * never as the safest-looking answer.
 *
 * A genuinely ABSENT settings row still resolves through
 * `normalizeClubModuleSettings(null)`, because that is the platform's documented
 * default for a club that has never saved the panel — an observation, not a
 * fallback.
 *
 * SOME CALLERS REPORT THE ABSENCE DIFFERENTLY, and they are no exception to
 * the rule above. `readDiagnosticsModuleFlag` (`ai-diagnostics-config.ts`) calls this
 * strict loader and catches, because AI Diagnostics readiness must still return a row
 * when the application database is unreachable — that is the one moment it exists for,
 * so `evidence_unavailable` would be the wrong answer there. It still reports the
 * absence AS an absence rather than as "off": `moduleEnabled: null` with a distinct
 * `module_flags_unreadable` blocker (#2803). `readApprovalPaymentModules`
 * (`approval-payment-modules.ts`, ALP-1143) catches too, because a booking approval must
 * not fail on this read, and answers `xero_unreadable`. What is forbidden either way is the
 * tolerant loader's answer — every flag `false`, indistinguishable from a real setting.
 */
export async function loadEffectiveModuleFlagsStrict(
  db: Pick<PrismaClient, "clubModuleSettings"> = prisma,
): Promise<FeatureFlags> {
  const record = await readClubModuleSettingsRecord(db);
  return getEffectiveModuleFlags(normalizeClubModuleSettings(record));
}

/**
 * Read the club's module flags, treating any failure as "optional modules off".
 *
 * An EVIDENCE caller must use `loadEffectiveModuleFlagsStrict` above instead.
 *
 * Memoised per server-component render with React `cache()` (#4938): the
 * authenticated layout, the page beneath it and the session refresh inside
 * `auth()` share one read of the settings row. Nothing is cached across
 * requests, so a saved change reaches the very next one. Outside a render —
 * route handlers, server actions, the proxy, cron — `cache()` memoises nothing
 * and each call reads afresh. The strict loader above stays un-memoised.
 */
export const loadEffectiveModuleFlags = cache(
  async (): Promise<FeatureFlags> => {
    try {
      const record = await readClubModuleSettingsRecord(prisma);

      return getEffectiveModuleFlags(normalizeClubModuleSettings(record));
    } catch (err) {
      logger.error(
        { err },
        "Failed to load club module settings; disabling optional modules",
      );
      return DISABLED_MODULE_FLAGS;
    }
  },
);
