import bcrypt from "bcryptjs";
import { expect, type Page } from "@playwright/test";
import { DEMO_MEMBER_DEFAULTS } from "../../prisma/demo-member-defaults";
import { ensureMemberAccessRoles } from "../../src/lib/member-access-role-writes";
import { submitLoginForm } from "./auth";
import { clearMailbox, waitForTwoFactorCode } from "./mailpit";
import { DEMO_PASSWORD } from "./personas";
import { e2eDatabaseClient } from "./setup-state";

/*
 * Dedicated accounts for officer sign-in states (#4620). No seeded officer can
 * be put in grace, past grace, reset or down to a passkey alone without the
 * specs that sign it in noticing, so these specs make their own account per
 * attempt and delete it at the end, the way two-factor-navigation.spec.ts does
 * (E2E_DATABASE_URL, exported by scripts/e2e-stack.sh).
 *
 * Only the account, its access roles and its grace stamp are written here. A
 * sign-in factor is never written from this file: the two-factor secret census
 * (scripts/audit/two-factor-secret-census.ts) pins every writer of those
 * columns, so a spec gets its factors through the product's own sign-in and
 * profile screens.
 */

export type DedicatedAccount = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
};

/** One account per scenario; the slug keeps the id and email apart. */
export function dedicatedAccount(slug: string, firstName: string): DedicatedAccount {
  return {
    id: `e2e-4620-${slug}`,
    email: `officer-${slug}@demo.alpineclub.test`,
    firstName,
    lastName: "Officer",
  };
}

// A Treasurer's bundle: finance edit makes the holder a required officer
// (isOfficerTwoFactorRequired), without the reach of a Full Admin.
const OFFICER_ROLES = ["USER", "FINANCE_ADMIN"] as const;

/**
 * Creates the account with the demo password, after deleting any account a
 * killed attempt left behind under the same id or email. `officer` adds the
 * Treasurer bundle now; `graceStartedAt` sets when the officer rule first
 * reached it (null leaves the first refresh to stamp it).
 */
export async function createDedicatedAccount(
  account: DedicatedAccount,
  options: {
    officer: boolean;
    graceStartedAt?: Date | null;
    /**
     * Write a complete, already-confirmed profile. The onboarding dialog
     * covers every page until then, and a spec that has to click through it
     * never reaches the control it came to use.
     */
    detailsConfirmed?: boolean;
  },
): Promise<void> {
  const prisma = e2eDatabaseClient();
  // A fixed instant, not the runner's clock: these are "already confirmed",
  // never a club calendar day.
  const confirmedAt = new Date("2026-01-15T00:00:00.000Z");
  try {
    // Deleting the member cascades its roles, factors and challenges.
    await prisma.member.deleteMany({
      where: { OR: [{ id: account.id }, { email: account.email }] },
    });
    await prisma.member.create({
      data: {
        ...DEMO_MEMBER_DEFAULTS,
        id: account.id,
        email: account.email,
        firstName: account.firstName,
        lastName: account.lastName,
        passwordHash: await bcrypt.hash(DEMO_PASSWORD, 12),
        financeAccessLevel: options.officer ? "MANAGER" : "NONE",
        twoFactorGraceStartedAt: options.graceStartedAt ?? null,
        ...(options.detailsConfirmed
          ? {
              phoneCountryCode: "64",
              phoneAreaCode: "27",
              phoneNumber: "5550199",
              dateOfBirth: new Date("1985-03-14T00:00:00.000Z"),
              streetAddressLine1: "12 Mountain Rd",
              streetCity: "Alpine Village",
              streetRegion: "Waikato",
              streetPostalCode: "3420",
              streetCountry: "New Zealand",
              postalAddressLine1: "12 Mountain Rd",
              postalCity: "Alpine Village",
              postalRegion: "Waikato",
              postalPostalCode: "3420",
              postalCountry: "New Zealand",
              profileCompletedAt: confirmedAt,
              detailsConfirmedAt: confirmedAt,
              onboardingConfirmedAt: confirmedAt,
            }
          : {}),
      },
    });
    if (options.detailsConfirmed) {
      // The self-reference cannot be set in the insert that creates the row.
      await prisma.member.update({
        where: { id: account.id },
        data: { detailsConfirmedByMemberId: account.id },
      });
    }
    await ensureMemberAccessRoles(prisma, {
      memberId: account.id,
      roles: options.officer ? OFFICER_ROLES : ["USER"],
      canLogin: true,
    });
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Makes an existing account a required officer (the Treasurer bundle) whose
 * grace began at `graceStartedAt`. A signed-in session picks it up on its next
 * request: the session refresh rereads the member every time.
 */
export async function makeOfficer(
  account: DedicatedAccount,
  graceStartedAt: Date,
): Promise<void> {
  const prisma = e2eDatabaseClient();
  try {
    await ensureMemberAccessRoles(prisma, {
      memberId: account.id,
      roles: OFFICER_ROLES,
      canLogin: true,
    });
    await prisma.member.update({
      where: { id: account.id },
      data: { financeAccessLevel: "MANAGER", twoFactorGraceStartedAt: graceStartedAt },
    });
    const roles = await prisma.memberAccessRole.findMany({
      where: { memberId: account.id },
      select: { role: true },
    });
    expect(roles.map(({ role }) => role)).toEqual(expect.arrayContaining([...OFFICER_ROLES]));
  } finally {
    await prisma.$disconnect();
  }
}

/** Moves when the officer rule first reached the account. */
export async function setGraceStartedAt(
  account: DedicatedAccount,
  graceStartedAt: Date,
): Promise<void> {
  const prisma = e2eDatabaseClient();
  try {
    await prisma.member.update({
      where: { id: account.id },
      data: { twoFactorGraceStartedAt: graceStartedAt },
    });
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * A login's sign-in factors and reset stamp, read back for assertions. Takes
 * any login by email, so a spec can ask about a seeded persona too.
 */
export async function readFactorState(account: Pick<DedicatedAccount, "email">) {
  const prisma = e2eDatabaseClient();
  try {
    return await prisma.member.findFirstOrThrow({
      where: { email: account.email, canLogin: true },
      select: {
        twoFactorEnabled: true,
        twoFactorMethod: true,
        factorsResetAt: true,
        _count: { select: { webAuthnCredentials: true } },
      },
    });
  } finally {
    await prisma.$disconnect();
  }
}

export async function deleteDedicatedAccount(account: DedicatedAccount): Promise<void> {
  const prisma = e2eDatabaseClient();
  try {
    await prisma.member.deleteMany({
      where: { OR: [{ id: account.id }, { email: account.email }] },
    });
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Whole days before now, for a grace stamp: an instant written to a row, never
 * a calendar date (the club-day census, e2e-club-day-census.test.ts).
 */
export function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * On the set-up panel the module shows at sign-in: choose the emailed code,
 * send it, enter it from mailpit and save the recovery codes. Leaves the
 * browser wherever Continue sends it.
 */
export async function enrolEmailCode(page: Page, account: DedicatedAccount): Promise<void> {
  await page.getByRole("button", { name: "Email", exact: true }).click();
  await clearMailbox();
  await page.getByRole("button", { name: "Send email code" }).click();
  await page.locator("#email-code").fill(await waitForTwoFactorCode(account.email));
  await page.getByRole("button", { name: "Enroll", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
}

/**
 * First sign-in of an account with no factor under the club-wide module:
 * password, then enrol an emailed code on /login/enroll, then on to the
 * account's landing page.
 */
export async function enrolEmailCodeAtSignIn(
  page: Page,
  account: DedicatedAccount,
  clientIp: string,
): Promise<void> {
  await submitLoginForm(page, account.email, DEMO_PASSWORD, clientIp);
  await expect(page).toHaveURL(/\/login\/enroll/);
  await enrolEmailCode(page, account);
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

/**
 * A later sign-in of an account whose factor is an emailed code: password,
 * then the code from mailpit on /login/verify. Leaves the browser wherever
 * the app sends it next.
 */
export async function signInWithEmailCode(
  page: Page,
  account: DedicatedAccount,
  clientIp: string,
): Promise<void> {
  await submitLoginForm(page, account.email, DEMO_PASSWORD, clientIp);
  await expect(page).toHaveURL(/\/login\/verify/);
  await clearMailbox();
  await page.getByRole("button", { name: "Send email code" }).click();
  await page.locator("#two-factor-code").fill(await waitForTwoFactorCode(account.email));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL((url) => url.pathname !== "/login/verify");
}
