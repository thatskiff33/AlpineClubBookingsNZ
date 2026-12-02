## Who

operator

## What to do

Only if you open a staging stack's app from another computer by the staging
machine's network address (not through Caddy and not on the machine itself):
add `STAGING_HTTP_BIND=0.0.0.0`, or the one interface address you browse to, to
that machine's `.env.staging`, then recreate the staging app container with the
usual `docker compose --env-file .env.staging -p tacbookings-staging -f
docker-compose.yml -f docker-compose.staging.yml up -d app`.

## How to check it worked

The staging app's login page opens from the other computer again, or you never
reach staging that way and there was nothing to do.
