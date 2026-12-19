## Who

operator

## What to do

The next `up` of an environment run from `docker-compose.staging.yml` pulls
Postgres from `mirror.gcr.io` at the same digest it already used. Because the
image reference changes, `docker compose up` stops and recreates the Postgres
container, so staging's database restarts briefly; its mounted data volume is
kept. There is
nothing to do unless that host cannot reach `mirror.gcr.io`. If the pull
fails, restore outbound access to that host and run the same Compose `up`
again; do not retag the image or point staging at another registry.

## How to check it worked

The staging Postgres container is running from
`mirror.gcr.io/library/postgres` at the digest already pinned in
`docker-compose.staging.yml`.
