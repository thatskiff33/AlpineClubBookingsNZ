import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { hashActionToken } from "@/lib/action-tokens";
import {
  readPressedEmailLinkToken,
  redirectToEmailLinkPage,
  refuseEmailLink,
} from "@/lib/account-email-link";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";

/** Opening the link: hands it to the page with the button and spends nothing. */
export function GET(request: NextRequest) {
  return redirectToEmailLinkPage(request, "verify-email");
}

/**
 * The button on `/verify-email`: spends the token and verifies the address.
 * `redirectTo` is the page that shows the outcome.
 */
export async function POST(request: NextRequest) {
  const rateLimited = await applyRateLimit(rateLimiters.verificationToken, request);
  if (rateLimited) {
    return rateLimited;
  }

  const pressed = await readPressedEmailLinkToken(request, "verify-email");
  if ("response" in pressed) return pressed.response;

  try {
    const record = await prisma.emailVerificationToken.findUnique({
      where: { tokenHash: hashActionToken(pressed.token) },
      include: { member: { select: { id: true, emailVerified: true } } },
    });

    if (!record) {
      return refuseEmailLink("verify-email", "invalid");
    }

    if (record.expiresAt < new Date()) {
      // Clean up expired token
      await prisma.emailVerificationToken.delete({ where: { id: record.id } });
      return refuseEmailLink("verify-email", "expired");
    }

    if (record.member.emailVerified) {
      // Already verified - clean up token and redirect to login
      await prisma.emailVerificationToken.delete({ where: { id: record.id } });
      return NextResponse.json({ redirectTo: "/login?verified=true" });
    }

    // Verify the email and delete the token
    await prisma.$transaction([
      prisma.member.update({
        where: { id: record.memberId },
        data: { emailVerified: true },
      }),
      prisma.emailVerificationToken.delete({ where: { id: record.id } }),
    ]);

    return NextResponse.json({ redirectTo: "/login?verified=true" });
  } catch (err) {
    logger.error({ err }, "Error verifying email");
    return refuseEmailLink("verify-email", "error");
  }
}
