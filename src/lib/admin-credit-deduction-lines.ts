/**
 * #5551: how a deduction correction's lines divide. The cancel and the
 * card that offers it both read it here (`INV-SSOT`), so the amount an
 * officer is shown is the amount the cancel gives back.
 */
export function splitCorrectionLines<Line extends { amountCents: number; completedAt: Date | null }>(lines: readonly Line[]) {
  const sum = (part: readonly Line[]) => part.reduce((cents, line) => cents + line.amountCents, 0);
  const completed = lines.filter((line) => line.completedAt !== null);
  const unfinished = lines.filter((line) => line.completedAt === null);
  return {
    /** Corrected in Xero: a cancel leaves these deducted. */
    completed,
    /** Not corrected: a cancel gives back these lines' cents. */
    unfinished,
    completedCents: sum(completed),
    unfinishedCents: sum(unfinished),
  };
}
