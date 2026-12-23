import { headers } from "next/headers";
import { AppProviders } from "@/components/app-providers";
import { Badge } from "@/components/ui/badge";
import { NavBar } from "@/components/nav-bar";
import { SkipToMainLink } from "@/components/skip-to-main-link";
import { ReportIssueWidget } from "@/components/report-issue-widget";
import { HelpWidgetProvider } from "@/components/help-widget/help-widget-context";
import { HelpWidgetAdmin } from "@/components/help-widget/help-widget-admin";
import { getCachedClubIdentity } from "@/lib/public-layout-config";
import { clubThemeFontVariableClassName } from "@/lib/club-theme-fonts";
import { getWebsiteThemeRenderState } from "@/lib/club-theme";
import { CSP_NONCE_HEADER } from "@/lib/csp";
import { getDefaultLodgeCapacity } from "@/lib/lodge-capacity";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { getAiAssistantAvailability } from "@/lib/ai-assistant-config";
import { requireFinanceViewer } from "@/lib/finance-auth";
import { AdminSidebar } from "@/components/admin-sidebar";
import { AdminCommandPalette } from "@/components/admin-command-palette";
import { isFullAdmin } from "@/lib/access-roles";
import { resolveMemberAdminNavPanels } from "@/lib/admin-nav-panels";
import {
  getAdminPermissionMatrix,
  hasAdminPortalAccess,
  hasFinanceManagerAccess,
} from "@/lib/admin-permissions";
import {
  ADMIN_PREVIEW_LIVE,
  loadAdminPreviewOptions,
  previewPermissionInput,
  readHonouredAdminPreview,
} from "@/lib/admin-preview";
import { AdminPreviewBar } from "@/components/admin/admin-preview-bar";
import { AdminPreviewFrame } from "@/components/admin/admin-preview-provider";
import { clubTime } from "@/lib/club-time/server";
import { loadAdminSidebarMenu } from "@/lib/admin-sidebar-menu";

export default async function FinanceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const member = await requireFinanceViewer("/finance");
  const fullName = `${member.firstName} ${member.lastName}`.trim() || "Member";
  const preview = await readHonouredAdminPreview(member.id);
  const subject = preview ? previewPermissionInput(preview) : null;
  const effective = subject ?? member;
  const isManager = hasFinanceManagerAccess(effective);
  // The admin sidebar draws exactly the menu /admin draws (#108, C18 #4815):
  // the hub menu while the hubs are on, by the one rule both layouts share,
  // and the role panels after a rollback, filtered item by item. Menu display
  // only: every page still runs its own guard. A preview shows the previewed
  // role's menu.
  const permissionMatrix = preview ? preview.matrix : getAdminPermissionMatrix(member);
  const showingAsFullAdmin = preview ? false : isFullAdmin(member);
  const actorIsFullAdmin = isFullAdmin(member);
  const adminNavPanels = resolveMemberAdminNavPanels(effective);
  const previewOptions =
    ADMIN_PREVIEW_LIVE && actorIsFullAdmin ? await loadAdminPreviewOptions() : [];
  const endsAtLabel = preview ? (await clubTime()).instantTime(preview.endsAt) : null;
  const sidebarMenu = await loadAdminSidebarMenu(member, preview ? permissionMatrix : null);
  const [effectiveModules, lodgeCapacity, theme, clubIdentity] = await Promise.all([
    loadEffectiveModuleFlags(),
    getDefaultLodgeCapacity(),
    getWebsiteThemeRenderState(),
    getCachedClubIdentity(),
  ]);
  const liveClubIdentity = { ...clubIdentity, lodgeCapacity };
  const nonce = (await headers()).get(CSP_NONCE_HEADER) ?? undefined;

  // Paid AI free-text path: module on AND a usable Anthropic key stored. Budget
  // is deliberately not checked at render (runtime fallback handles it).
  const llmEnabled =
    effectiveModules.aiAssistant &&
    (await getAiAssistantAvailability(effectiveModules));

  return (
    <AppProviders clubIdentity={liveClubIdentity} nonce={nonce}>
      <div
        className={`${clubThemeFontVariableClassName} app-theme-scope min-h-screen flex flex-col bg-background text-foreground`}
      >
        <style
          dangerouslySetInnerHTML={{ __html: theme.appCss }}
          data-site-style="club-theme"
        />
        <SkipToMainLink />
        <NavBar
          features={effectiveModules}
          user={{
            name: fullName,
            email: member.email,
            role: member.role,
            canAccessAdmin: hasAdminPortalAccess(member),
            canAccessFinance: true,
          }}
          surface="staff"
        />
        <HelpWidgetProvider>
        <AdminPreviewFrame matrix={preview ? permissionMatrix : null}>
        <div className="flex flex-1 flex-col md:flex-row">
        <AdminSidebar
          features={effectiveModules}
          permissionMatrix={permissionMatrix}
          isFullAdmin={showingAsFullAdmin}
          panels={adminNavPanels}
          hutLeaderLabel={liveClubIdentity.hutLeaderLabel}
          {...sidebarMenu}
        />
        <AdminCommandPalette
          features={effectiveModules}
          permissionMatrix={permissionMatrix}
          isFullAdmin={showingAsFullAdmin}
          hutLeaderLabel={liveClubIdentity.hutLeaderLabel}
        />
        <main
          id="main-content"
          tabIndex={-1}
          className="reports-print-root min-w-0 flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
        >
          {ADMIN_PREVIEW_LIVE && actorIsFullAdmin ? (
            <AdminPreviewBar
              options={previewOptions}
              active={
                preview && endsAtLabel
                  ? {
                      token: preview.token,
                      label: preview.label,
                      endsAtLabel,
                      endsAtMs: preview.endsAt.getTime(),
                    }
                  : null
              }
            />
          ) : null}
          <div className="mb-8 flex flex-col gap-3 rounded-2xl border bg-card p-6 text-card-foreground shadow-sm sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="text-sm font-medium uppercase tracking-[0.2em] text-muted-foreground">
                Finance
              </p>
              <h1 className="text-3xl font-semibold text-foreground">
                {liveClubIdentity.name} finance workspace
              </h1>
              <p className="text-sm text-muted-foreground">
                Review finance reports, booking performance, and sync status in
                one place.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant={isManager ? "default" : "secondary"}>
                {isManager ? "Finance manager" : "Finance viewer"}
              </Badge>
            </div>
          </div>
          {children}
        </main>
        </div>
        <ReportIssueWidget avoidDesktopSidebar />
        {/* ALP-947: the Diagnostics tab rides in this Help bubble too, so a finance
            officer on /finance can ask the same question the admin screens answer.
            The gate is the one the admin layout's is: `requireFinanceViewer` above
            admits only a member holding `finance:view`, and holding any one area is
            exactly the admission `POST /api/admin/ai-diagnostics/ask` applies
            (`permission: "any-admin"`), so everyone who sees the tab here is someone
            the route would let ask. The route still re-checks on every question. */}
        <HelpWidgetAdmin
          scope="finance"
          llmEnabled={llmEnabled}
          chatEndpoint="/api/help/chat"
          diagnostics={{ moduleEnabled: effectiveModules.aiDiagnostics }}
        />
        </AdminPreviewFrame>
        </HelpWidgetProvider>
      </div>
    </AppProviders>
  );
}
