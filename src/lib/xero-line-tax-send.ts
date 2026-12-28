import type { LineItem } from "xero-node";
import type { XeroTaxOverrides } from "@/lib/member-money";
import type { EarlierXeroAttempt } from "@/lib/xero-line-tax-mismatches";
import { readEarlierXeroAttempts, readXeroTaxOverridePause } from "@/lib/xero-tax-override-safeguard";

/**
 * What a document carrying the journal's GST was sent with (#5208, #5473):
 * the lines, the overrides mode its plan was made under (null when no plan
 * could be made and the builders' lines went), and the earlier attempts under
 * its idempotency key: the lines each stored and how it ended. The recorder re-plans under that
 * mode and holds the result to what was sent and returned.
 */
export interface XeroLineTaxSend {
  lines: LineItem[];
  taxOverrides: XeroTaxOverrides | null;
  earlierAttempts: EarlierXeroAttempt[];
}

/**
 * Plan a supplementary invoice's or an edit credit note's lines before the
 * send (#5473). The pause is read outside any transaction (`INV-LOCK-004`), and
 * a read that fails throws, so the document is not sent this run. The earlier
 * attempts are read here, before this attempt stores its own request.
 */
export async function planXeroLineTaxSend(
  idempotencyKey: string,
  builtLines: LineItem[],
  plan: (taxOverrides: XeroTaxOverrides) => Promise<{ lines: LineItem[] } | null>,
): Promise<XeroLineTaxSend> {
  const taxOverrides = await readXeroTaxOverridePause();
  const planned = await plan(taxOverrides);
  return { lines: planned?.lines ?? builtLines, taxOverrides: planned ? taxOverrides : null, earlierAttempts: await readEarlierXeroAttempts(idempotencyKey) };
}

/**
 * ALP-1179: what a request sent again as it was stored carries. Its lines are the
 * stored ones and are never planned again, so they went under no overrides mode of
 * this attempt's.
 */
export async function storedXeroLineTaxSend(idempotencyKey: string, storedLines: LineItem[]): Promise<XeroLineTaxSend> {
  return { lines: storedLines, taxOverrides: null, earlierAttempts: await readEarlierXeroAttempts(idempotencyKey) };
}
