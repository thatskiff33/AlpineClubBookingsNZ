/**
 * ALP-1394: a Prisma double's answers for a member with no joining fee on record, so
 * a suite about the invoice itself meets the fee-has-no-row path, as it did before
 * the row existed. Spread into the double; `client` is what a transaction runs on.
 */
export const noJoiningFeeRecorded = (client: () => unknown) => ({
  memberJoiningFeeCharge: { findUnique: async () => null, findMany: async () => [], count: async () => 0 },
  memberMoneyEvent: { findMany: async () => [] },
  $transaction: async (run: (tx: unknown) => unknown) => run(client()),
});
