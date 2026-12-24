import "server-only";

import { reportAiError } from "@/lib/observability-bridge";

import { loadKnowledgeBundle } from "./load";
import { renderSourceEvidenceBlock, retrieveExcerpts } from "./retrieve";

/** What the deployed code has to say about one question. */
export interface DeployedCodeEvidence {
  /** Absent when nothing in the bundle matched, or when there is no usable bundle. */
  sourceBlock?: string;
  codeEvidence: "available" | "unavailable";
}

/**
 * DEPLOYED-CODE EVIDENCE (AID-3), when this deployment carries a bundle. A missing
 * bundle is the expected "diagnostics not provisioned" case and is NOT a refusal: the
 * answer proceeds on runtime evidence alone, which is the issue's own "runtime evidence
 * available while deployed-code evidence is not" state seen from the other side.
 * `loadKnowledgeBundle` never throws.
 */
export async function gatherDeployedCodeEvidence(
  question: string,
): Promise<DeployedCodeEvidence> {
  const bundle = await loadKnowledgeBundle();
  if (bundle.ok) {
    const excerpts = retrieveExcerpts(bundle.bundle, question);
    return {
      sourceBlock:
        excerpts.length > 0 ? renderSourceEvidenceBlock(excerpts) : undefined,
      codeEvidence: "available",
    };
  }
  if (bundle.reason !== "missing") {
    // An unverifiable bundle (malformed, tampered, placeholder commit) is a FAULT, not
    // the expected "not provisioned" case, and it used to disappear without a trace:
    // code knowledge was dropped while the provenance still said the answer was based on
    // the deployed code (ALP-947). The answer's own line now says so (`codeEvidence`);
    // this makes it visible to whoever runs the deployment. Only the reason code, never
    // `detail`, which can carry a parser message.
    reportAiError({
      tag: "diagnostics-knowledge-bundle-unusable",
      message: "The AI Diagnostics knowledge bundle failed verification and was not used",
      context: { reason: bundle.reason },
    });
  }
  return { codeEvidence: "unavailable" };
}
