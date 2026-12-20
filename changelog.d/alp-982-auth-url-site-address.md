- **`AUTH_URL` is documented and checked, and `sitemap.xml` names the live site
  address.** The sign-in library reads `AUTH_URL` in place of `NEXTAUTH_URL`
  when both are set, so `CONFIGURATION.md` now documents it (optional; leave it
  unset, or give it the same origin as `NEXTAUTH_URL`), and the setup report
  flags invalid values, unsupported paths and other differences that can
  break sign-in. `sitemap.xml` was built once at build time,
  where no site address is set, so it listed a placeholder address; it is now
  generated on each request from `NEXTAUTH_URL`. Nothing to do after upgrading.
