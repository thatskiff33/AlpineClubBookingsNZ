/**
 * A made-up `attempt.key` (ALP-1093, `INV-PAY-181`): a well-formed version 4 UUID
 * from one digit. Built, because the secret scan reads a quoted one as a credential.
 */
export function madeUpPressKey(digit: number): string {
  const run = (length: number) => String(digit).repeat(length);
  return [run(8), run(4), `4${run(3)}`, `8${run(3)}`, run(12)].join("-");
}
