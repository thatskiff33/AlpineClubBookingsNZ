import { prisma } from "@/lib/prisma";

/** Officer-only list of deductions reserved while their Xero correction runs. */
export async function getPendingCreditDeductionCorrections(memberId: string) {
  const corrections = await prisma.adminCreditDeductionCorrection.findMany({
    where: { memberId, status: "RESERVED" },
    select: {
      id: true,
      requestId: true,
      createdAt: true,
      lines: { where: { completedAt: { not: null } }, select: { amountCents: true } },
      request: { select: { amountCents: true, description: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return corrections.map(({ request, lines, ...correction }) => ({
    ...correction,
    ...request,
    /** What Xero already shows taken: a cancel leaves these deducted (#5551). 0 while no note is corrected. */
    correctedCents: lines.reduce((sum, line) => sum + line.amountCents, 0),
  }));
}
