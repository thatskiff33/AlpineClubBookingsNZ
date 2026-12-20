- **`robots.txt` names the club's own sitemap, and a path in `NEXTAUTH_URL` is
  reported.** `robots.txt` was a fixed file that pointed every deployment's
  crawlers at `https://example.org/sitemap.xml`. It is now generated on each
  request with the same rules, and names `sitemap.xml` at the site address in
  `NEXTAUTH_URL` (or no sitemap line while that is unset). The setup report
  now warns, without blocking, when `AUTH_URL` is unset and `NEXTAUTH_URL` has
  a path other than `/api/auth`: the sign-in library takes such a path as the
  base of its own routes, which moves sign-in away from where the app serves
  it. Nothing to do after upgrading unless the report shows the new warning;
  then remove the path from `NEXTAUTH_URL`.
