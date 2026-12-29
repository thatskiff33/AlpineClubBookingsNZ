/**
 * Waits for `work`, but no longer than `limitMs`: past that the caller gets
 * what `whenLate` says instead. The work itself is not stopped, so whatever it
 * does afterwards still happens; a late failure is swallowed here, so work that
 * can fail must report that itself.
 */
export async function answerWithin<T, L>(work: Promise<T>, limitMs: number, whenLate: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<L>((resolve) => {
    timer = setTimeout(() => resolve(whenLate()), limitMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
