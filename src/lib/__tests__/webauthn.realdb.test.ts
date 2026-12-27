/**
 * Real-PostgreSQL proofs for a passkey (#4617).
 *
 * Two concurrent presents of one challenge: one deleteMany matches the row.
 * Two concurrent counter updates from the same stored value: one updateMany
 * matches. With a credential row present, a member read of the old columns
 * does not throw and twoFactorEnabled is unchanged.
 *
 * OFF unless `RUN_CONCURRENCY_RACE_TESTS=1`, and only against
 * `CONCURRENCY_RACE_DATABASE_URL` (loopback, port 55442+, the
 * `concurrency_race_1881` marker). The race harness imports this file.
 */
import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { issueActionToken } from "@/lib/action-tokens";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { backendPid, RACE_TRANSACTION_BUDGET, untilBlockedBy } from "@/lib/__tests__/support/race-lock-waits";
import { releaseOnDisconnect } from "./support/release-on-disconnect";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const LABEL = "WebAuthn passkey (#4617)";
const MEMBER = "race-4617-member";

let prisma: PrismaClient;
/** Sees lock waits. The holder client has one connection, so it cannot observe itself. */
let observer: PrismaClient;
let webauthn: typeof import("@/lib/webauthn");
let passkeySignIn: typeof import("@/lib/passkey-sign-in");

(RUN ? describe : describe.skip)(
  "passkey challenge and counter claims — real PostgreSQL (#4617)",
  { timeout: 20_000 },
  () => {
    const previousAuthUrl = process.env.NEXTAUTH_URL;
    const authUrlWasSet = Object.prototype.hasOwnProperty.call(process.env, "NEXTAUTH_URL");

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, LABEL);
      process.env.DATABASE_URL = RACE_DB_URL;
      process.env.NEXTAUTH_URL ??= "http://localhost:3000";

      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] =
        await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
      const url = new URL(RACE_DB_URL);
      url.searchParams.set("connection_limit", "1");
      const own = new URL(url.toString());
      own.searchParams.set("application_name", "race-4617");
      prisma = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(own.toString()) }));
      const watching = new URL(RACE_DB_URL);
      watching.searchParams.set("application_name", "race-4617-observer");
      observer = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({
        adapter: createPrismaPgAdapter(watching.toString()),
      }));
      await Promise.all([prisma.$connect(), observer.$connect()]);
      webauthn = await import("@/lib/webauthn");
      passkeySignIn = await import("@/lib/passkey-sign-in");

      await prisma.member.deleteMany({ where: { id: MEMBER } });
      await prisma.member.create({
        data: {
          id: MEMBER,
          email: "race-4617@example.invalid",
          firstName: "Race",
          lastName: "Passkey",
          passwordHash: "not-a-real-password",
          twoFactorEnabled: false,
        },
      });
    }, 60_000);

    afterAll(async () => {
      if (authUrlWasSet) process.env.NEXTAUTH_URL = previousAuthUrl;
      else delete process.env.NEXTAUTH_URL;
      if (prisma) {
        await prisma.member.deleteMany({ where: { id: MEMBER } }).catch(() => undefined);
        await prisma.$disconnect().catch(() => undefined);
      }
      if (observer) await observer.$disconnect().catch(() => undefined);
    });

    it("lets one of two concurrent challenge claims succeed", async () => {
      const challenge = `race-4617-challenge-${Date.now()}`;
      await prisma.webAuthnChallenge.create({
        data: {
          memberId: MEMBER,
          challenge,
          purpose: "authentication",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const [first, second] = await Promise.all([
        webauthn.consumeWebAuthnChallenge(MEMBER, challenge, "authentication"),
        webauthn.consumeWebAuthnChallenge(MEMBER, challenge, "authentication"),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
    });

    it("lets one of two concurrent counter updates succeed", async () => {
      const credential = await prisma.webAuthnCredential.create({
        data: {
          memberId: MEMBER,
          credentialId: `race-4617-cred-${Date.now()}`,
          publicKey: Buffer.from("not-a-key"),
          counter: 1,
        },
      });
      const [first, second] = await Promise.all([
        webauthn.claimWebAuthnCounter({
          id: credential.id,
          verifiedCounter: 1,
          newCounter: 2,
        }),
        webauthn.claimWebAuthnCounter({
          id: credential.id,
          verifiedCounter: 1,
          newCounter: 2,
        }),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      const stored = await prisma.webAuthnCredential.findUnique({
        where: { id: credential.id },
      });
      expect(stored?.counter).toBe(2);
    });

    it("leaves twoFactorEnabled unchanged and a member read does not throw", async () => {
      const before = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { id: true, twoFactorEnabled: true, email: true },
      });
      expect(before).toEqual({
        id: MEMBER,
        twoFactorEnabled: false,
        email: "race-4617@example.invalid",
      });
      const credentials = await prisma.webAuthnCredential.count({ where: { memberId: MEMBER } });
      expect(credentials).toBeGreaterThan(0);
    });

    it("lets one of two concurrent null-member challenge claims succeed", async () => {
      const challenge = `race-4614-null-${randomUUID()}`;
      await prisma.webAuthnChallenge.create({
        data: {
          memberId: null,
          challenge,
          purpose: "authentication",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const [first, second] = await Promise.all([
        webauthn.consumeWebAuthnChallenge(null, challenge, "authentication"),
        webauthn.consumeWebAuthnChallenge(null, challenge, "authentication"),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
    });

    it("does not let a member-bound claim delete a null-member challenge", async () => {
      const challenge = `race-4614-bound-${randomUUID()}`;
      await prisma.webAuthnChallenge.create({
        data: {
          memberId: null,
          challenge,
          purpose: "authentication",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      expect(
        await webauthn.consumeWebAuthnChallenge(MEMBER, challenge, "authentication"),
      ).toBe(false);
      const still = await prisma.webAuthnChallenge.findUnique({ where: { challenge } });
      expect(still?.memberId).toBeNull();
      await prisma.webAuthnChallenge.deleteMany({ where: { challenge } });
    });

    it("lets one of two concurrent ticket claims succeed", async () => {
      const credential = await prisma.webAuthnCredential.create({
        data: {
          memberId: MEMBER,
          credentialId: `race-4614-ticket-${randomUUID()}`,
          publicKey: Buffer.from("not-a-key"),
        },
      });
      const issued = issueActionToken();
      await prisma.webAuthnSignInTicket.create({
        data: {
          memberId: MEMBER,
          credentialId: credential.id,
          tokenHash: issued.tokenHash,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const [first, second] = await Promise.all([
        passkeySignIn.claimPasskeySignInTicket(issued.token),
        passkeySignIn.claimPasskeySignInTicket(issued.token),
      ]);
      expect([first, second].filter((row) => row?.memberId === MEMBER)).toHaveLength(1);
    });

    it("issues no ticket when a reset deletes the passkey while the member row is held", async () => {
      const credential = await prisma.webAuthnCredential.create({
        data: {
          memberId: MEMBER,
          credentialId: `race-4614-reset-${randomUUID()}`,
          publicKey: Buffer.from("not-a-key"),
        },
      });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markHeld: (pid: number) => void = () => undefined;
      const held = new Promise<number>((resolve) => {
        markHeld = resolve;
      });
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${MEMBER} FOR UPDATE`;
        markHeld(await backendPid(tx));
        await released;
        await tx.webAuthnCredential.delete({ where: { id: credential.id } });
      }, RACE_TRANSACTION_BUDGET);
      const holderPid = await held;
      const issued = passkeySignIn.issuePasskeySignInTicket({
        memberId: MEMBER,
        credentialRowId: credential.id,
      });
      let ticket: string | null = null;
      try {
        // The holder owns the one-connection client, so the wait is read elsewhere.
        await untilBlockedBy(observer, [holderPid]);
      } finally {
        release();
        await holder;
        ticket = await issued;
      }
      expect(ticket).toBeNull();
      expect(
        await prisma.webAuthnSignInTicket.count({ where: { credentialId: credential.id } }),
      ).toBe(0);
    });

    it("drops a ticket when its credential row is deleted", async () => {
      const credential = await prisma.webAuthnCredential.create({
        data: {
          memberId: MEMBER,
          credentialId: `race-4614-cascade-${randomUUID()}`,
          publicKey: Buffer.from("not-a-key"),
        },
      });
      const issued = issueActionToken();
      await prisma.webAuthnSignInTicket.create({
        data: {
          memberId: MEMBER,
          credentialId: credential.id,
          tokenHash: issued.tokenHash,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await prisma.webAuthnCredential.delete({ where: { id: credential.id } });
      expect(
        await prisma.webAuthnSignInTicket.count({ where: { memberId: MEMBER, credentialId: credential.id } }),
      ).toBe(0);
    });
  },
);
