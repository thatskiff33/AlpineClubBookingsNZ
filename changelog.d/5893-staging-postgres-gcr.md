- **CI and the staging Compose file now pull the official Postgres, Node and
  Caddy images from Google's public mirror, at the same pinned digests
  (#5893).** Anonymous pulls from the previous public registry had started
  failing CI with "Data limit exceeded", so a job could go red before any test
  ran even though the change under test was fine.

  Staging's Compose file now names Postgres on `mirror.gcr.io`. CI's Postgres
  services, the Node base of the app image build, the first-install smoke and
  the Caddy proof use that same host. Production pulls are unchanged:
  `Dockerfile` and `docker-compose.yml` still name the original sources, and
  every image stays pinned by the digest it already had.
