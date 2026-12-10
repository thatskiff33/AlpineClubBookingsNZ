-- #4614: a discoverable passkey sign-in does not know the member when the
-- challenge is stored, so WebAuthnChallenge.memberId may be null. Existing
-- rows stay bound to their member. The one-minute sign-in ticket is a new
-- table. The ticket names the credential that signed; deleting that
-- credential cascades the ticket. No credential rows are read or written.
-- McpGrant.passkeyCredentialId is nullable and has no foreign key, so a
-- connection approved from a passkey still names that credential after the
-- row is deleted. Existing grants stay null. No credential rows are written.

-- AlterTable
ALTER TABLE "WebAuthnChallenge" ALTER COLUMN "memberId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "WebAuthnSignInTicket" (
    "id" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebAuthnSignInTicket_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WebAuthnSignInTicket_tokenHash_key" ON "WebAuthnSignInTicket"("tokenHash");

CREATE INDEX "WebAuthnSignInTicket_memberId_idx" ON "WebAuthnSignInTicket"("memberId");

CREATE INDEX "WebAuthnSignInTicket_credentialId_idx" ON "WebAuthnSignInTicket"("credentialId");

CREATE INDEX "WebAuthnSignInTicket_expiresAt_idx" ON "WebAuthnSignInTicket"("expiresAt");

ALTER TABLE "WebAuthnSignInTicket" ADD CONSTRAINT "WebAuthnSignInTicket_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WebAuthnSignInTicket" ADD CONSTRAINT "WebAuthnSignInTicket_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "WebAuthnCredential"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A passkey approval remembers the credential row. No foreign key: the id
-- stays after that row is deleted, which is how the connection ends.
ALTER TABLE "McpGrant" ADD COLUMN "passkeyCredentialId" TEXT;
