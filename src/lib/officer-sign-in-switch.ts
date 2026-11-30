/**
 * Officer sign-in (#4615) stays off on main until #4620 flips this.
 * Not a club setting. Listed destructive routes call `requireRecentAuth`,
 * which reads this constant and does nothing while it is false.
 *
 * The officer two-factor requirement (#4618) reads it too: while it is false
 * nobody is required, no grace is stamped and the officer card and report are
 * hidden. The policy's database default is already on, so flipping this is
 * the only edit #4620 makes for #4618; do not also change that column default.
 *
 * The lost-factor reset (the Full Admin route, its button and the break-glass
 * command) is not keyed on this constant alone: it is also open whenever the
 * club-wide two-factor module is on (`factorResetAvailable`, owner decision
 * 30 Nov 2026 on #4620).
 *
 * #4620's composed review (ALP-638) kept it off: an enrolled officer is not
 * yet challenged at sign-in while the club-wide module is off, and adding a
 * new factor can satisfy "Confirm it's you". Both are fixed first.
 */
export const OFFICER_SIGN_IN_ENFORCED = false;
