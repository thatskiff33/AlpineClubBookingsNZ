import { splitCorrectionLines } from "@/lib/admin-credit-deduction-lines";
import { deductionNotelessCents } from "@/lib/admin-credit-deduction-payload";
import { prisma } from "@/lib/prisma";

/** Officer-only list of deductions reserved while their Xero correction runs. */
export async function getPendingCreditDeductionCorrections(memberId: string) {
  const corrections = await prisma.adminCreditDeductionCorrection.findMany({
    where: { memberId, status: "RESERVED" },
    select: {
      id: true,
      requestId: true,
      createdAt: true,
      lines: { select: { amountCents: true, completedAt: true } },
      request: { select: { amountCents: true, description: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return corrections.map(({ request, lines, ...correction }) => {
    const { completedCents, unfinishedCents } = splitCorrectionLines(lines);
    // Once a note is corrected, a cancel gives back `unfinishedCents` and leaves the rest deducted (#5551).
    return { ...correction, ...request, correctedCents: completedCents, unfinishedCents, notelessCents: deductionNotelessCents(request, lines) };
  });
}
