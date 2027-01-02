/**
 * Share integer cents over integer weights, in weight order: each exact share is
 * total × weight / weights' sum, signed, floored, and the cents left over go one
 * each to the largest remainders, the earliest first on a tie. The shares sum to
 * the total exactly. Weights that sum to zero share nothing. BigInt throughout
 * (`INV-MONEY-003`). For a total from 0 to the weights' sum, over weights that
 * are not negative, no share exceeds its weight: a leftover cent only goes to a
 * share that was rounded down.
 */
export function allocateByLargestRemainder(totalCents: number, weights: readonly number[]): number[] {
  if (![totalCents, ...weights].every(Number.isSafeInteger)) throw new Error("A shared total and its weights must be integers.");
  const total = BigInt(totalCents);
  const sum = weights.reduce((running, weight) => running + BigInt(weight), 0n);
  if (sum === 0n) return weights.map(() => 0);
  if (sum < 0n) throw new Error("Weights must not sum to less than zero.");
  const shares = weights.map((weight, index) => {
    const scaled = total * BigInt(weight);
    // Floor division for a signed numerator over a positive sum.
    let floor = scaled / sum;
    if (scaled % sum < 0n) floor -= 1n;
    return { index, floor, remainder: scaled - floor * sum };
  });
  let left = total - shares.reduce((running, share) => running + share.floor, 0n);
  const byRemainder = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const share of byRemainder) {
    if (left === 0n) break;
    share.floor += 1n;
    left -= 1n;
  }
  return shares.map((share) => Number(share.floor));
}
