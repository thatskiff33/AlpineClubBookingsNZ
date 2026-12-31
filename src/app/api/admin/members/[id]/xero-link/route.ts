import { NextRequest, NextResponse } from "next/server";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { isHostingCoverageParticipantRetry } from "@/lib/adult-member-hosting-queue-participants";
import { parseJsonRequestBody } from "@/lib/api-json";
import { requireAdmin } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import {
  flushMemberSubscriptionHistory,
  syncMemberSubscriptionHistoryForLinkedContact,
} from "@/lib/xero-membership-sync";
import { refreshXeroContactCachesFromContact } from "@/lib/xero-contact-cache";
import { logAudit } from "@/lib/audit";
import { getXeroApiErrorInfo } from "@/lib/xero-api-errors";
import logger from "@/lib/logger";
import { XERO_MEMBER_LINKED_CONNECTION_SHAPE } from "@/lib/connection-shapes/finance-xero-contacts";
import { connectionJson } from "@/lib/mcp-connection-request";
import { xeroMemberContactLinkBodySchema } from "@/lib/xero-member-contact-requests";
import { buildXeroContactUrl } from "@/lib/xero-links";
import { getXeroOrgShortCode } from "@/lib/xero-link-short-code";
import { clubTimeZone } from "@/lib/club-time/server";
import { clubCurrentSeasonYear } from "@/lib/financial-year-server";
import {
  linkedContactRecovery,
  xeroPartialSuccessBody,
} from "@/lib/xero-partial-success";
import {
  assertMemberAvailableForXeroContactChange,
  XERO_CONTACT_CREATE_IN_PROGRESS_CODE,
  XERO_MEMBER_UNAVAILABLE_CODE,
  XeroContactCreateInProgressError,
  XeroMemberUnavailableError,
} from "@/lib/xero-contact-create-recovery";
import { commitManualXeroContactLink } from "@/lib/xero-manual-contact-link";
import { findXeroContactLinkConflict } from "@/lib/xero-contact-home";

/**
 * POST /api/admin/members/[id]/xero-link
 * Link a member to an existing Xero contact.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdmin({
    permission: { area: "finance", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const { id } = await params;

  const member = await prisma.member.findUnique({
    where: { id },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      deletedAt: true,
      xeroContactId: true,
    },
  });
  if (!member) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }
  try {
    assertMemberAvailableForXeroContactChange(member);
  } catch (err) {
    if (err instanceof XeroMemberUnavailableError) {
      return NextResponse.json(
        { error: err.message, code: XERO_MEMBER_UNAVAILABLE_CODE },
        { status: err.statusCode },
      );
    }
    throw err;
  }

  let memberLinkCommitted = false;
  let subscriptionRefreshPending = false;
  const jsonBody = await parseJsonRequestBody(req, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = xeroMemberContactLinkBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "xeroContactId is required" }, { status: 400 });
  }

  try {
    // WHO ALREADY HOLDS IT — asked FIRST, of `INV-INT-018`'s own module. A
    // `member.findFirst` here, run after the provider call, let a school's
    // ORGANISATION-held contact through (#3058); the helper says the rest.
    const conflict = await findXeroContactLinkConflict(prisma, {
      xeroContactId: parsed.data.xeroContactId,
      claimingMemberId: id,
    });
    if (conflict) {
      return NextResponse.json({ error: conflict.message }, { status: 409 });
    }

    // Verify the Xero contact exists
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const contactRes = await callXeroApi(
      () => xero.accountingApi.getContact(tenantId, parsed.data.xeroContactId),
      {
        operation: "getContact",
        resourceType: "CONTACT",
        workflow: "adminLinkMemberToXeroContact",
        context: `verifyContact(${parsed.data.xeroContactId})`,
      }
    );
    const contact = contactRes.body.contacts?.[0];
    if (!contact) {
      return NextResponse.json({ error: "Xero contact not found" }, { status: 404 });
    }

    await refreshXeroContactCachesFromContact(contact);

    await commitManualXeroContactLink({
      memberId: id,
      xeroContactId: parsed.data.xeroContactId,
      contactName: contact.name ?? null,
    });
    memberLinkCommitted = true;
    subscriptionRefreshPending = true;

    const flushedSubscriptionHistory = await flushMemberSubscriptionHistory(id, { contactChanged: member.xeroContactId !== parsed.data.xeroContactId });
    let warning: string | undefined;
    try {
      const seasonYearsToRefresh =
        flushedSubscriptionHistory.seasonYears.length > 0
          ? [
              await clubCurrentSeasonYear(await clubTimeZone()),
              ...flushedSubscriptionHistory.seasonYears,
            ]
          : undefined;
      const subscriptionSync =
        await syncMemberSubscriptionHistoryForLinkedContact(id, {
          seasonYears: seasonYearsToRefresh,
          forceRefreshOnlineInvoiceUrl: true,
        });

      subscriptionRefreshPending = subscriptionSync.errors.length > 0;

      if (subscriptionSync.errors.length > 0) {
        warning =
          "Member linked, but subscription history refresh did not complete for every season. Run the Member Status Repair Backfill to retry.";
        logger.warn(
          {
            memberId: id,
            xeroContactId: parsed.data.xeroContactId,
            seasonYears: subscriptionSync.seasonYears,
            errors: subscriptionSync.errors,
          },
          "Subscription history refresh completed with errors after member relink"
        );
      }
    } catch (historyError) {
      if (isHostingCoverageParticipantRetry(historyError)) {
        throw historyError;
      }
      warning =
        "Member linked, but subscription history refresh did not complete. Run the Member Status Repair Backfill to retry.";
      subscriptionRefreshPending = true;
      logger.warn(
        {
          err: historyError,
          memberId: id,
          xeroContactId: parsed.data.xeroContactId,
          flushedSubscriptionHistory,
        },
        "Failed to refresh member subscription history after relink"
      );
    }

    await logAudit({
      action: "XERO_LINK",
      memberId: session.user.id,
      targetId: id,
      subjectMemberId: id,
      entityType: "Member",
      entityId: id,
      category: "xero",
      outcome: "success",
      summary: "Member linked to Xero contact",
      details: `Linked to Xero contact ${parsed.data.xeroContactId} (${contact.name})`,
      metadata: {
        xeroContactId: parsed.data.xeroContactId,
        contactName: contact.name ?? null,
        flushedSubscriptionHistoryCount:
          flushedSubscriptionHistory.deletedCount,
      },
    });

    logger.info({ memberId: id, xeroContactId: parsed.data.xeroContactId }, "Manually linked member to Xero contact");

    return connectionJson(req, {
      xeroContactId: parsed.data.xeroContactId,
      contactName: contact.name,
      // #2314: the RETURNED link carries the organisation short code so the
      // admin who just linked lands in this club's Xero. The link PERSISTED on
      // the XeroObjectLink row above deliberately does not — a stored short
      // code would be wrong after a reconnect to a different organisation, so
      // stored URLs stay generic and are scoped at render time.
      xeroLink: buildXeroContactUrl(parsed.data.xeroContactId, {
        shortCode: await getXeroOrgShortCode(),
      }),
      ...(warning ? { warning } : {}),
    }, XERO_MEMBER_LINKED_CONNECTION_SHAPE);
  } catch (err) {
    if (err instanceof XeroContactCreateInProgressError) {
      return NextResponse.json(
        { error: err.message, code: XERO_CONTACT_CREATE_IN_PROGRESS_CODE },
        { status: err.statusCode },
      );
    }
    if (err instanceof XeroMemberUnavailableError) {
      return NextResponse.json(
        { error: err.message, code: XERO_MEMBER_UNAVAILABLE_CODE },
        { status: err.statusCode },
      );
    }
    const recovery = memberLinkCommitted
      ? linkedContactRecovery(
          parsed.data.xeroContactId,
          subscriptionRefreshPending,
        )
      : null;
    const hostingRetry = hostingCoverageParticipantRetryResponse(
      err,
      recovery ? { ...recovery } : undefined,
    );
    if (hostingRetry) return hostingRetry;
    if (recovery) {
      logger.error(
        { err, memberId: id, recoveryKind: recovery.recoveryKind },
        "Xero contact link completed only in part",
      );
      return NextResponse.json(xeroPartialSuccessBody(recovery), {
        status: 409,
      });
    }
    const xeroError = getXeroApiErrorInfo(err, "Failed to link to Xero contact");
    if (!xeroError.handled) {
      logger.error(
        { err, memberId: id, xeroDiagnosticMessage: xeroError.diagnosticMessage },
        "Error linking member to Xero contact"
      );
    }
    return NextResponse.json({ error: xeroError.clientMessage }, { status: xeroError.status });
  }
}
