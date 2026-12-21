export function subscriptionResetMessage(count: number): string {
  return `${count} "Not required" ${count === 1 ? "record was" : "records were"} reset to Not Invoiced.`;
}

export function YearEndOverrideWarning() {
  return (
    <div className="rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11">
      Changing the financial year-end month changes how every existing and future
      subscription season is calculated. Only set an override if your membership
      year genuinely differs from your Xero accounting year. Records stay in their
      original seasons. If a liability rule is chosen, saving resets stale
      &ldquo;Not required&rdquo; records to Not Invoiced in the current season
      under the new month.
    </div>
  );
}
