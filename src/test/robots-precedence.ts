import robots from "@/app/robots";

/**
 * Whether `src/app/robots.ts` lets a crawler fetch `path`, decided the way a
 * crawler decides it (RFC 9309 §2.2.2): every rule is a path prefix, the
 * longest matching rule wins, and an `allow` wins a tie. A path no rule matches
 * may be fetched.
 *
 * A substring check of the rules cannot answer this: `/book` names no
 * `/booking-requests` URL, yet disallows every one of them.
 */
export function crawlerMayFetch(path: string): boolean {
  const { rules } = robots();
  if (Array.isArray(rules)) {
    throw new Error("robots.ts now has several rule groups; teach crawlerMayFetch to pick one");
  }
  const allow = [rules.allow ?? []].flat();
  const disallow = [rules.disallow ?? []].flat();
  for (const rule of [...allow, ...disallow]) {
    // `*` and `$` would make these plain prefix matches wrong.
    if (/[*$]/.test(rule)) {
      throw new Error(`robots.ts rule ${rule} uses a wildcard; teach crawlerMayFetch to match it`);
    }
  }

  const longest = (prefixes: string[]) =>
    Math.max(-1, ...prefixes.filter((prefix) => path.startsWith(prefix)).map((prefix) => prefix.length));
  return longest(allow) >= longest(disallow);
}
