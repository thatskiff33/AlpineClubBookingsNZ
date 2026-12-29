import "server-only";
import { prisma } from "@/lib/prisma";
import { isXeroConnected } from "@/lib/xero-token-store";
import { isEffectiveModuleEnabled } from "@/lib/admin-modules";

import { DEFAULT_SILENT_WEBHOOK_HOURS } from "@/lib/xero-webhook-policy";

export function isXeroWebhookSilent({ connected, lastReceivedAt, connectedAt, hours, now }: {
  connected: boolean; lastReceivedAt: Date | null; connectedAt: Date | null; hours: number; now: Date;
}) {
  if (!connected) return false;
  const since = lastReceivedAt ?? connectedAt;
  return since !== null && now.getTime() - since.getTime() > hours * 60 * 60 * 1000;
}

/**
 * One `INSERT ... ON CONFLICT DO NOTHING`, never an `upsert` with an empty
 * `update`: Prisma runs that as a read and then a separate insert, so a second
 * request at the same moment failed on the primary key (P2002).
 */
async function addMissingXeroInboundSettings() {
  await prisma.xeroInboundSettings.createMany({ data: [{ id: "default" }], skipDuplicates: true });
}

/** Signed, structurally valid receipt only; ITR verification remains separate. */
export async function recordXeroWebhookReceived(now = new Date()) {
  // Add the row without a stamp first, then advance monotonically: an older delivery
  // finishing later can never make the club look quieter than it is.
  await addMissingXeroInboundSettings();
  await prisma.xeroInboundSettings.updateMany({
    where: { id: "default", OR: [{ lastWebhookReceivedAt: null }, { lastWebhookReceivedAt: { lt: now } }] },
    data: { lastWebhookReceivedAt: now },
  });
}

export async function getXeroWebhookHealth(now = new Date()) {
  const [savedSettings, moduleEnabled] = await Promise.all([
    prisma.xeroInboundSettings.findUnique({ where: { id: "default" } }),
    isEffectiveModuleEnabled("xeroIntegration"),
  ]);
  // Persist the start of observation once, including on existing connections.
  // A NULL receipt means unknown, not silence since the original connection.
  if (!savedSettings) await addMissingXeroInboundSettings();
  const settings = savedSettings ?? await prisma.xeroInboundSettings.findUniqueOrThrow({ where: { id: "default" } });
  const connected = moduleEnabled && await isXeroConnected();
  const connection = connected ? await prisma.xeroConnection.findUnique({ where: { id: "default" }, select: { createdAt: true } }) : null;
  const hours = settings.silentWebhookHours ?? DEFAULT_SILENT_WEBHOOK_HOURS;
  const lastReceivedAt = settings.lastWebhookReceivedAt ?? null;
  // Reconnecting also gets a full observation window before a first receipt.
  const measuredFrom = connection && connection.createdAt > settings.createdAt
    ? connection.createdAt : settings.createdAt;
  const silent = isXeroWebhookSilent({ connected, lastReceivedAt, connectedAt: measuredFrom, hours, now });
  return { connected, silent, hours, lastReceivedAt: lastReceivedAt?.toISOString() ?? null };
}
