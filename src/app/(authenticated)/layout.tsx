import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AppProviders } from "@/components/app-providers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { NavBar } from "@/components/nav-bar";
import { SiteBanners } from "@/components/site-banners";
import { MemberOnboardingWizard } from "@/components/member-onboarding-wizard";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { getAiAssistantAvailability } from "@/lib/ai-assistant-config";
import { hasActiveHutLeaderAssignment } from "@/lib/hut-leader";
import { ReportIssueWidget } from "@/components/report-issue-widget";
import { HelpWidgetProvider } from "@/components/help-widget/help-widget-context";
import { HelpWidgetMember } from "@/components/help-widget/help-widget-member";
import { getCachedClubIdentity } from "@/lib/public-layout-config";
import { clubThemeFontVariableClassName } from "@/lib/club-theme-fonts";
import {
  hasAdminPortalAccess,
  hasFinanceViewerAccess,
} from "@/lib/admin-permissions";
import { hasAccessRole } from "@/lib/access-roles";
import { classifyAccountRecord } from "@/lib/member-roles";
import { addCalendarDays, dateOnlyInstantOf } from "@/lib/club-time";
import { clubTime } from "@/lib/club-time/server";
import { recordAuthBounce } from "@/lib/auth-diagnostics";
import { buildLoginPath } from "@/lib/auth-redirect";
import { REQUEST_PATH_HEADER } from "@/lib/internal-return-path";
import { CSP_NONCE_HEADER } from "@/lib/csp";
import { getDefaultLodgeCapacity } from "@/lib/lodge-capacity";
import {
  isOnboardingGateExemptPath,
  shouldShowMemberOnboarding,
} from "@/lib/member-onboarding";
import { loadSignedInMember } from "@/lib/signed-in-member";
import { getCurrentSiteBanners } from "@/lib/site-banners";
import { getWebsiteThemeRenderState } from "@/lib/club-theme";
import {
  factorGateRedirect,
  isOfficerInGrace,
  isOfficerSessionGated,
} from "@/lib/two-factor-gate";
import { OfficerGraceBanner } from "@/components/officer-grace-banner";
import { AdminPreviewNotice } from "@/components/admin/admin-preview-notice";
import { readPreviewNotice } from "@/lib/admin-preview-refusal";

export default async function AuthenticatedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  const requestHeaders = await headers();

  if (!session?.user) {
    // Send the visitor to login, preserving where they were headed so they
    // return there after signing in. recordAuthBounce (#1669) classifies WHY
    // auth() nulled and returns a reference code for durable bounces; it
    // never throws, and the extra .catch guarantees the redirect even if
    // that contract ever regresses.
    const requestedPath = requestHeaders.get(REQUEST_PATH_HEADER);
    const authBounceRef = await recordAuthBounce({
      layout: "authenticated",
      requestedPath,
    }).catch(() => null);
    redirect(buildLoginPath(requestedPath, authBounceRef));
  }

  // Check DB directly for force password change and active status (JWT may be
  // stale). Shared with the page beneath this layout for the render (#4938).
  const member = await loadSignedInMember(session.user.id);

  // Redirect deleted/deactivated accounts even if JWT is still valid, and a
  // member whose login is switched off (#3603): the token refresh already ends
  // such a session, and this is the same rule at the layout.
  if (!member || !member.active || member.canLogin === false) {
    redirect("/login");
  }

  if (member.forcePasswordChange) {
    redirect("/change-password");
  }

  const requestedPath = requestHeaders.get(REQUEST_PATH_HEADER);
  // One instant for the gate, the reminder and the wizard hold-back, so they
  // cannot disagree about whether grace has ended.
  const now = new Date();
  const factorGate = factorGateRedirect({
    sessionUser: session.user,
    member,
    callbackPath: requestedPath,
    pathname: requestedPath,
    now,
  });
  if (factorGate) {
    redirect(factorGate);
  }
  const officerGated = isOfficerSessionGated(session.user, now);
  const officerGraceReminder = isOfficerInGrace(session.user, now);

  // Lodge-only accounts can only access /lodge/* routes. Combined access-role
  // accounts continue to their requested member or finance workspace.
  if (
    hasAccessRole(member, "LODGE") &&
    !hasAccessRole(member, "USER") &&
    !hasFinanceViewerAccess(member)
  ) {
    redirect("/lodge/kiosk");
  }

  const isHutLeaderActive =
    hasAccessRole(member, "USER")
      ? await hasActiveHutLeaderAssignment(session.user.id)
      : false;

  // Check if the member is a staying guest (PAID booking where checkIn-1 <= today <= checkOut)
  //
  // `Booking.checkIn` and `Booking.checkOut` are `@db.Date`: an NZ calendar day
  // encoded at UTC midnight, and the pg driver adapter narrows whatever `Date`
  // is bound against them to its UTC calendar date. So both ends must be
  // date-only values from the club's own calendar (#2838; INV-DATE-013).
  // `new Date()` + `setHours(0, 0, 0, 0)` was NZ-LOCAL midnight — the PREVIOUS
  // UTC day under the `TZ=Pacific/Auckland` server pin — which narrowed to D-1
  // and ran this whole window a day behind.
  //
  // That decided which LINKS the nav bar offered, never what the member could
  // do: `getKioskAccessTier` (`src/lib/kiosk-access.ts:31-81`) is the gate on
  // `/lodge/kiosk` and already asked the club's calendar for the same
  // `[checkIn-1, checkOut]`. So the day-before nav link was missing while the
  // access behind it worked, and the day-after link was dead.
  //
  // NARROWER THAN THE DASHBOARD'S COPY OF THE SAME RULE, deliberately recorded
  // rather than assumed: this asks about `memberId` alone — the booking OWNER —
  // while `src/app/(authenticated)/dashboard/page.tsx` also admits a linked
  // member guest, and so does `getKioskAccessTier`. A member linked as somebody
  // else's guest therefore reaches the kiosk and sees the dashboard card, but
  // gets no nav link. Pre-existing and untouched by #2838, which changed only
  // the DAY this window asks about.
  //
  // AND FROM THE CLUB'S OWN CALENDAR RATHER THAN THE CONTAINER'S (CT-4, #2870;
  // INV-CONFIG-002): `getTodayDateOnly()` read `APP_TIME_ZONE`, so the nav bar
  // asked the machine what day it was. The step is `addCalendarDays`, whole
  // calendar days over the club's day, never 86 400 000 ms — one of these two
  // ends crosses a DST transition twice a year and a fixed-millisecond step
  // names the wrong day there. Both ends are re-encoded to UTC midnight because
  // that is the only shape a `@db.Date` bind accepts (INV-DATE-026).
  const club = await clubTime();
  const todayDate = club.today();
  const today = dateOnlyInstantOf(todayDate);
  const tomorrow = dateOnlyInstantOf(addCalendarDays(todayDate, 1));

  let isStayingGuest = false;
  if (
    hasAccessRole(member, "USER") &&
    !isHutLeaderActive
  ) {
    const stayingBooking = await prisma.booking.findFirst({
      where: {
        memberId: session.user.id,
        deletedAt: null,
        status: "PAID",
        checkIn: { lte: tomorrow },
        checkOut: { gte: today },
      },
      select: { id: true },
    });
    isStayingGuest = !!stayingBooking;
  }

  const user = {
    name: session.user.name ?? "Member",
    email: session.user.email ?? "",
    role: member.role,
    canAccessAdmin: hasAdminPortalAccess(member),
    canAccessFinance: hasFinanceViewerAccess(member),
    isHutLeader: isHutLeaderActive,
    isStayingGuest,
    isAdminOnlyAccount:
      classifyAccountRecord(member) === "admin" &&
      !hasAccessRole(member, "USER"),
  };
  // Single-action token routes (e.g. `/nominations/<token>`) are exempt from the
  // mandatory onboarding gate so a member can complete that action without first
  // being forced to supply their own profile details. The gate is unchanged for
  // every normal authenticated route. A gated officer (#4620) reaches only
  // their profile, to add a passkey: the wizard would cover that card and its
  // saves are refused until they enrol, so it waits until they have.
  const showOnboardingWizard =
    shouldShowMemberOnboarding(member) &&
    !isOnboardingGateExemptPath(requestedPath) &&
    !officerGated;
  const [effectiveModules, lodgeCapacity, siteBanners, theme, clubIdentity] = await Promise.all([
    loadEffectiveModuleFlags(),
    // Default lodge: this layout's capacity feeds club identity copy
    // (per-lodge figures come from lodge-scoped surfaces).
    getDefaultLodgeCapacity(),
    getCurrentSiteBanners(),
    getWebsiteThemeRenderState(),
    getCachedClubIdentity(),
  ]);
  const liveClubIdentity = { ...clubIdentity, lodgeCapacity };
  const nonce = requestHeaders.get(CSP_NONCE_HEADER) ?? undefined;

  // The paid AI free-text path renders only when the module is on AND a usable
  // Anthropic key is stored (getAiAssistantAvailability folds in both). The
  // module-off short-circuit avoids a needless credential read. Budget is NOT
  // checked here — a budget-exhausted deployment still shows the box and the
  // /api/help/chat route returns a structured "budget_exhausted" fallback.
  const llmEnabled =
    effectiveModules.aiAssistant &&
    (await getAiAssistantAvailability(effectiveModules));

  // #4812: a role preview refuses writes here too; the notice says why.
  const previewNotice = await readPreviewNotice(session.user.id);

  return (
    <AppProviders clubIdentity={liveClubIdentity} nonce={nonce}>
      <div
        className={`${clubThemeFontVariableClassName} app-theme-scope min-h-screen flex flex-col bg-background text-foreground`}
      >
        <style
          dangerouslySetInnerHTML={{ __html: theme.appCss }}
          data-site-style="club-theme"
        />
        <a
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-lg focus:ring-2 focus:ring-ring"
          href="#main-content"
        >
          Skip to main content
        </a>
        <SiteBanners banners={siteBanners} />
        {previewNotice ? (
          <AdminPreviewNotice
            label={previewNotice.label}
            endsAtLabel={previewNotice.endsAtLabel}
          />
        ) : null}
        {officerGraceReminder ? (
          <OfficerGraceBanner endsAt={session.user.officerTwoFactorGraceEndsAt ?? null} />
        ) : null}
        <NavBar user={user} features={effectiveModules} />
        <HelpWidgetProvider>
          <main
            id="main-content"
            tabIndex={-1}
            className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
          >
            {children}
          </main>
          <MemberOnboardingWizard initialShouldShow={showOnboardingWizard} />
          <ReportIssueWidget />
          <HelpWidgetMember
            llmEnabled={llmEnabled}
            chatEndpoint="/api/help/chat"
          />
        </HelpWidgetProvider>
      </div>
    </AppProviders>
  );
}
