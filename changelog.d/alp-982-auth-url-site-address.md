- **`AUTH_URL` is documented and checked, and `sitemap.xml` names the live site
  address.** The sign-in library reads `AUTH_URL` in place of `NEXTAUTH_URL`
  when both are set, so `CONFIGURATION.md` now documents it (optional; leave it
  unset, or give it the same origin as `NEXTAUTH_URL`; the shipped Compose
  files do not pass it to the app). The setup report warns, without blocking,
  about a blank or invalid value, an unsupported path or another origin.
  `sitemap.xml` was built once at build time, where no site address is set, so
  it listed a placeholder address; it is now generated on each request from
  `NEXTAUTH_URL`. It no longer sends `lastModified` dates, which had only
  ever been the time the sitemap was built. Nothing to do after upgrading.
