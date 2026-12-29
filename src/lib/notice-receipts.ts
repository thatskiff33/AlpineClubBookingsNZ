import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Add a member's receipt for a notice unless they already have one, whose times
 * this never changes (ALP-1265). Safe against a double click or two tabs.
 *
 * One `INSERT ... ON CONFLICT DO NOTHING`, never an `upsert` with an empty
 * `update`: Prisma runs that as a read and then a separate insert, so a second
 * request at the same moment failed on the unique key (P2002).
 */
export async function ensureNoticeReceipt(
  receipt: Pick<Prisma.NoticeReadReceiptCreateManyInput, "noticeId" | "memberId" | "readAt" | "acknowledgedAt">,
): Promise<void> {
  await prisma.noticeReadReceipt.createMany({ data: [receipt], skipDuplicates: true });
}
