import { randomUUID } from "node:crypto";

/**
 * Eight random characters for an id a real-database suite makes up, so two runs on
 * one database never share a row. They start with a letter on purpose: about one
 * eight-character start of a UUID in 43 is all digits, and after a hyphen the
 * redactor (`redactSensitiveText`) reads that as a phone number. It then blanks
 * every stored link and message that holds the id, and the suite fails at random.
 * A whole UUID, which is what a Xero id is, is never read so (#3535).
 */
export function randomTestTag(): string {
  return `x${randomUUID().slice(0, 8)}`;
}
