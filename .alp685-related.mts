import base from './vitest.config.mts';
export default { ...base, test: { ...base.test, maxWorkers: 1, isolate: true, include: [
  'src/lib/__tests__/{member-money-receipts,member-money-applications,booking-ledger-group-settlement-sync,group-settlement-paid-invoice,stripe-balance-classification,stripe-clearing-report,stripe-provider-postings,stripe-provider-facts,xero-provider-date-boundary-census}.test.ts',
] } };
