import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { getAuditRequestContext } from "@/lib/audit";
import { enrolmentSessionIssuedAt } from "@/lib/two-factor-api";
import { verifyPasskeyRegistration } from "@/lib/webauthn";

import { guardPasskeyRequest, passkeyJsonError, registrationAllowed } from "../../guard";

const bodySchema = z
  .object({
    name: z.string().max(80).optional(),
    response: z.unknown(),
  })
  .strict();

export async function POST(request: NextRequest) {
  const guard = await guardPasskeyRequest(request);
  if (!guard.ok) return guard.response;
  const refused = await registrationAllowed(guard);
  if (refused) return refused;

  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON payload",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = await verifyPasskeyRegistration({
    memberId: guard.member.id,
    response: parsed.data.response,
    name: parsed.data.name,
    actor: { kind: "member", memberId: guard.member.id },
    request: getAuditRequestContext(request),
    sessionIssuedAt: enrolmentSessionIssuedAt(guard.session),
  });
  if (!result.ok) return passkeyJsonError(result.status, result.error);
  return NextResponse.json({ ok: true });
}
