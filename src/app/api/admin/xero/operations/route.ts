import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireAdmin } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma";
import { resolveFailedXeroOperationStates } from "@/lib/xero-admin-failures";
import logger from "@/lib/logger";
import { applyXeroOrgShortCode, buildXeroObjectUrl } from "@/lib/xero-links";
import { getXeroOrgShortCode } from "@/lib/xero-link-short-code";
import { getXeroOperationRetryMeta } from "@/lib/xero-operation-retry";
import { heldCardNoteFields, readHeldCardNoteRows } from "@/lib/card-refund-void-retry";
import { buildLocalAdminUrl } from "@/lib/xero-record-links";
import { isStaleRunningXeroOperation } from "@/lib/xero-stale-operations";
import { resolveInvoicePrompt } from "@/lib/xero-resolve-invoice";
import { createMayBeInXero } from "@/lib/xero-unanswered-write";
import { findMemberCreditNotesOnRecord } from "@/lib/xero-resolve-member-credit-note";
import { refundNoteResolveShape, resolveCreditNotePrompt } from "@/lib/xero-resolve-refund-note";
import { readResolveReversalPrompts } from "@/lib/xero-resolve-reversal-invoice";
import { failuresToActOnWhere, readUnstatedReversalRowIds } from "@/lib/xero-card-refund-reversal-outbox";
import { findSupersededRefundNoteRowIds } from "@/lib/xero-operation-resolve-guards";
import {
  endOfClubDayInclusive,
  requireCalendarDate,
  startOfClubDay,
  type ClubTimeZone,
} from "@/lib/club-time";
import { clubTimeZone } from "@/lib/club-time/server";
import { xeroOperationsQuerySchema } from "@/lib/admin-xero-sync-schemas";
import { XERO_OPERATIONS_CONNECTION_SHAPE } from "@/lib/connection-shapes/finance-xero-sync";
import { connectionJson } from "@/lib/mcp-connection-request";


/**
 * An admin filter's `YYYY-MM-DD` bound as the instants that bracket that CLUB
 * day (CT-5, #2869).
 *
 * `XeroSyncOperation.createdAt` / `XeroInboundEvent.createdAt` are INSTANTS, and
 * the operator typing a date means the club's calendar day — so the window is
 * derived from the PERSISTED club timezone (`INV-CONFIG-002`), not from the
 * container's `TZ`. The zod schema has already refused anything but a real
 * calendar day (`dateOnlyStringSchema`), so `requireCalendarDate` cannot throw
 * on a bound that reached here.
 */
function startOfInputDate(date: string, zone: ClubTimeZone) {
  return startOfClubDay(requireCalendarDate(date), zone);
}

/** The last instant of that club day, INCLUSIVE — the filter uses `lte`. */
function endOfInputDate(date: string, zone: ClubTimeZone) {
  return endOfClubDayInclusive(requireCalendarDate(date), zone);
}

export async function GET(request: NextRequest) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const parsed = xeroOperationsQuerySchema.safeParse({
    status: request.nextUrl.searchParams.get("status") ?? undefined,
    entityType: request.nextUrl.searchParams.get("entityType") ?? undefined,
    direction: request.nextUrl.searchParams.get("direction") ?? undefined,
    localModel: request.nextUrl.searchParams.get("localModel") ?? undefined,
    localId: request.nextUrl.searchParams.get("localId") ?? undefined,
    operationType: request.nextUrl.searchParams.get("operationType") ?? undefined,
    resourceId: request.nextUrl.searchParams.get("resourceId") ?? undefined,
    createdFrom: request.nextUrl.searchParams.get("createdFrom") ?? undefined,
    createdTo: request.nextUrl.searchParams.get("createdTo") ?? undefined,
    failureState: request.nextUrl.searchParams.get("failureState") ?? undefined,
    limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    page: request.nextUrl.searchParams.get("page") ?? undefined,
    pageSize: request.nextUrl.searchParams.get("pageSize") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const {
    status,
    entityType,
    direction,
    localModel,
    localId,
    operationType,
    resourceId,
    createdFrom,
    createdTo,
    failureState,
    limit,
    page,
  } = parsed.data;
  const pageSize = parsed.data.pageSize ?? limit;

  try {
    const zone = await clubTimeZone();
    const createdAt: Prisma.DateTimeFilter = {};
    if (createdFrom) createdAt.gte = startOfInputDate(createdFrom, zone);
    if (createdTo) createdAt.lte = endOfInputDate(createdTo, zone);

    const where: Prisma.XeroSyncOperationWhereInput = {
      ...(status !== "all" ? { status } : {}),
      ...(entityType !== "all" ? { entityType } : {}),
      ...(direction !== "all" ? { direction } : {}),
      ...(localModel && localModel !== "all" ? { localModel } : {}),
      ...(localId ? { localId } : {}),
      ...(operationType !== "all" ? { operationType } : {}),
      ...(resourceId ? { xeroObjectId: resourceId } : {}),
      ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
    };

    let operations;
    let total: number;
    // #4220: FAILED rows (matching the other filters) that the failure-state
    // filter leaves out, so the panel can say "N hidden, show them". Always 0
    // when no failure-state filter is applied: nothing is hidden then.
    let hiddenFailedCount = 0;

    if (failureState !== "all") {
      // ALP-1102: a reversal resolved by hand that does not say whether its
      // invoice was made still needs an officer, so it stays on this list.
      const unstatedIds = await readUnstatedReversalRowIds(prisma);
      const failureCandidates = await prisma.xeroSyncOperation.findMany({
        where: {
          ...where,
          status: "FAILED",
          // Other manually-resolved operations are no longer active/repaired/superseded
          // failures, so keep them out of the failure-state filters entirely.
          ...failuresToActOnWhere(unstatedIds),
        },
        orderBy: { createdAt: "desc" },
      });
      const failureResolutions = await resolveFailedXeroOperationStates(failureCandidates);
      const filteredFailures = failureCandidates.filter(
        (operation) => failureResolutions.get(operation.id)?.state === failureState
      );
      total = filteredFailures.length;
      operations = filteredFailures.slice((page - 1) * pageSize, page * pageSize);
      // The candidate query above already drops manually-resolved rows, so
      // they are counted separately: both kinds are the rows the filter hides.
      const resolvedHidden = await prisma.xeroSyncOperation.count({
        where: { ...where, status: "FAILED", manuallyResolvedAt: { not: null }, id: { notIn: unstatedIds } },
      });
      hiddenFailedCount = failureCandidates.length - filteredFailures.length + resolvedHidden;
    } else {
      [operations, total] = await Promise.all([
        prisma.xeroSyncOperation.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        prisma.xeroSyncOperation.count({ where }),
      ]);
    }
    const failedOperations = operations.filter((operation) => operation.status === "FAILED");
    const failureResolutions = await resolveFailedXeroOperationStates(failedOperations);

    // #2314: `XeroSyncOperation.xeroObjectUrl` is stored organisation-AGNOSTIC
    // on purpose (a short code baked into a row is wrong the moment the club
    // reconnects to a different Xero organisation), so the short code is applied
    // here at render time — to the stored URL and the rebuilt fallback alike.
    // Null degrades every link to the generic go.xero.com form; it never hides
    // one.
    const shortCode = await getXeroOrgShortCode();
    const now = new Date();
    // #4421 review (round 2): a FAILED refund note a later run already
    // raised is refused on Resolve; the panel says so up front.
    const superseded = await findSupersededRefundNoteRowIds(
      operations.filter((operation) => refundNoteResolveShape(operation).kind === "asks-number"),
    );

    const creditNotesOnRecord = await findMemberCreditNotesOnRecord(operations);
    const reversalPrompt = await readResolveReversalPrompts(operations);

    // #6010 (`INV-ADDPAY-069`): a card note a voided note holds back waits for
    // an officer: neither finished nor broken, and not worth a Retry.
    const heldCardNotes = await readHeldCardNoteRows(operations, failureResolutions);

    return connectionJson(request, {
      data: operations.map((operation) => ({
        ...operation,
        ...getXeroOperationRetryMeta(operation),
        ...heldCardNoteFields(heldCardNotes.get(operation.id)),
        failureState: failureResolutions.get(operation.id)?.state ?? null,
        failureStateReason: failureResolutions.get(operation.id)?.reason ?? null,
        failureRootKey: failureResolutions.get(operation.id)?.rootKey ?? null,
        xeroObjectUrl: applyXeroOrgShortCode(
          operation.xeroObjectUrl ??
            (operation.xeroObjectType && operation.xeroObjectId
              ? buildXeroObjectUrl(
                  operation.xeroObjectType,
                  operation.xeroObjectId,
                )
              : null),
          { shortCode },
        ),
        localUrl: buildLocalAdminUrl(operation.localModel, operation.localId),
        // #3462: the server's clock decides "stale", so the panel's Mark failed
        // button agrees with the route that will accept it.
        staleRunning: isStaleRunningXeroOperation(operation, now),
        // #4421: the server decides whether "Resolve by hand" asks for the
        // note's number (and for what amount) or will be refused, so the
        // panel and the resolve route agree.
        ...resolveCreditNotePrompt(operation, superseded.has(operation.id), creditNotesOnRecord.has(operation.id)),
        ...resolveInvoicePrompt(operation),
        mayBeInXero: createMayBeInXero(operation),
        ...reversalPrompt(operation.id),
      })),
      total,
      hiddenFailedCount,
      page,
      pageSize,
    }, XERO_OPERATIONS_CONNECTION_SHAPE);
  } catch (err) {
    logger.error({ err }, "Failed to load Xero sync operations");
    return NextResponse.json(
      { error: "Failed to load Xero sync operations" },
      { status: 500 }
    );
  }
}
