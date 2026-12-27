/** The lists beside the hand-back queue that the route answered but could not read, each said in a line of its own. */
export function ManualRefundTaskReadFailures({ autoRefunded, dismissed }: { autoRefunded: boolean; dismissed: boolean }) {
  return (
    <>
      {/*
        The route answered but could not read this list. Said in one line instead
        of an empty card: an empty card asserts that no money was refunded
        automatically, and a query that failed has not earned the right to
        assert that.
      */}
      {autoRefunded ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="automatic-refund-notices-unavailable"
        >
          The record of automatic refunds could not be loaded, so this page
          cannot say whether any payment was refunded automatically. The
          hand-back queue above is unaffected. Reload the page.
        </p>
      ) : null}
      {/*
        #3498: the read failed, said in a line of its own rather than by showing
        an empty card. "Nothing was dismissed lately" is a claim about money
        decisions, and a failed query is not entitled to make it.
      */}
      {dismissed ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="dismissed-manual-refund-tasks-unavailable"
        >
          We could not read the money tasks that were closed recently, so they
          are not listed. Reload the page to try again; nothing about them has
          changed.
        </p>
      ) : null}
    </>
  );
}
