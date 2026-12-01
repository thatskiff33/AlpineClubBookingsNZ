/**
 * The links a saved email template is refused for (`unsafe_link`): anything
 * that is not a well-formed http or https address, or a mailto address on one
 * line. Read from the template's text with each `{{token}}` as sample text.
 */

// Full stops and semicolons that end a link are the sentence's, not the link's.
// The trim starts only at the start of a run of them, so a long run inside a
// link is read once instead of once from every character (#5598).
function normalizeLinkCandidate(value: string): string {
  return value.replace(/(?<![.;])[.;]+$/, "");
}

// What a template link candidate runs on to: anything up to a space, a quote or
// an angle bracket.
const LINK_BODY = String.raw`[^\s<>"']+`;

// A link the template validator reads. The `scheme://` branch starts only at
// the start of a run of scheme characters, so a long word with no link is
// scanned once instead of once from every letter (#5598). It still reports the
// link from the run's first letter, as before: `1ftp://x` yields `ftp://x`;
// group 1 holds it. The other branches match the link itself.
const TEMPLATE_LINK_PATTERN = new RegExp(
  String.raw`(?<![a-z0-9+.-])[0-9+.-]*([a-z][a-z0-9+.-]*:\/\/${LINK_BODY})` +
    String.raw`|(?:mailto:|javascript:|data:|vbscript:|www\.)${LINK_BODY}`,
  "gi",
);

export function findUnsafeTemplateLinks(values: string[]): string[] {
  const unsafe = new Set<string>();

  for (const value of values) {
    const sampleRendered = value.replace(/\{\{[^{}]+\}\}/g, "sample");
    for (const match of sampleRendered.matchAll(TEMPLATE_LINK_PATTERN)) {
      const link = normalizeLinkCandidate(match[1] ?? match[0]);
      const lower = link.toLowerCase();
      if (lower.startsWith("http://") || lower.startsWith("https://")) {
        try {
          new URL(link);
          continue;
        } catch {
          unsafe.add(link);
          continue;
        }
      }
      if (lower.startsWith("mailto:")) {
        if (!/[\r\n]/.test(link)) continue;
      }
      unsafe.add(link);
    }
  }

  return Array.from(unsafe);
}
