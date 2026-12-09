#!/bin/sh
# Start of the API container: the CMD of api/Dockerfile (docs/multi-tenant.md, 3.6).
#   1. checks the URLs and their pool, without connecting, and applies the pending migrations, as
#      the owner of the tables (DIRECT_DATABASE_URL);
#   2. prepares the role the API connects as, and gets its URL (src/db-roles.ts);
#   3. starts the API with that URL only.
# A CMD and not an ENTRYPOINT: `docker compose run --rm api <command>` runs the command instead of
# this, as the README asks of it (the owner of the attachments as root).
#
# `sh docker-entrypoint.sh --migrate-only` stops after step 1: the migrations by hand of the README.
# The Prisma CLI alone wants both DATABASE_URL and DIRECT_DATABASE_URL (P1012 without either), and a
# docker-compose.yml gives the api service only one of them: DATABASE_URL one from before these two
# URLs, DIRECT_DATABASE_URL the one of this repository. Through here, it runs with either.
#
# DIRECT_DATABASE_URL is the owner of the tables. Without it, DATABASE_URL is taken: an installation
# from before the two URLs, which connects as the owner. DATABASE_URL, when set, is the role of the
# API; otherwise db-roles makes one (APP_DB_USER, support_app by default) on the server of
# DIRECT_DATABASE_URL, with APP_DB_PASSWORD or a password derived from APP_SECRET.
#
# Run with sh (busybox in the image): POSIX only. No secret goes on a command line, where the list of
# processes would show it (/proc/<pid>/cmdline, which any user of the host may read): nothing here
# derives a password (APP_SECRET would be an argument; db-roles does it in Node), and the URLs reach
# each program through its environment.
set -eu

if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != "--migrate-only" ]; }; then
  echo "[arranque] Opción no reconocida: $*. Uso: sh docker-entrypoint.sh [--migrate-only]" >&2
  exit 1
fi

if [ -z "${DIRECT_DATABASE_URL:-}" ]; then
  if [ -z "${DATABASE_URL:-}" ]; then
    echo "[arranque] Falta DIRECT_DATABASE_URL (o DATABASE_URL): la conexión a la base de datos del usuario dueño de las tablas. La API no se inició." >&2
    exit 1
  fi
  DIRECT_DATABASE_URL="$DATABASE_URL"
fi
export DIRECT_DATABASE_URL

# Before the migrations, without connecting: the URLs and the parameters of their pool
# (src/db-roles.ts, checkUrls), as db-roles checks them later. docker-compose.yml writes
# DB_CONNECTION_LIMIT and DB_POOL_TIMEOUT into DIRECT_DATABASE_URL as they come, and `migrate deploy`
# would stop on a value it cannot read (connection_limit=diez) with a P1013 that says neither which
# parameter nor where it comes from. This stops on it (set -e) with a line "[db-roles] ERROR: …" that
# says both, before anything changes. The URLs reach it through the environment, as they reach Prisma.
node dist/db-roles.js --check-urls

# `migrate` connects only through directUrl, but refuses to run while DATABASE_URL is unset or empty
# (P1012), as it is on an installation whose docker-compose.yml gives only DIRECT_DATABASE_URL: for
# this command alone it gets the owner's. The Prisma CLI is run with Node directly: the image has no
# npx. CHECKPOINT_DISABLE=1 turns off the check for a newer version of Prisma: the CLI leaves it to a
# child process that outlives it, and the API, process 1 after the exec below, never waits for that
# child, so each start left a zombie node process in the container. It also spares the container a
# call to a server of Prisma on the Internet.
CHECKPOINT_DISABLE=1 DATABASE_URL="${DATABASE_URL:-$DIRECT_DATABASE_URL}" node node_modules/prisma/build/index.js migrate deploy
if [ "$#" -eq 1 ]; then
  exit 0
fi

# The URL of the API comes on stdout; what db-roles did, or why it could not, goes to the log
# (stderr). A failure stops the start here (set -e), before the API.
APP_DATABASE_URL="$(node dist/db-roles.js)"
if [ -z "$APP_DATABASE_URL" ]; then
  echo "[arranque] db-roles no devolvió la URL de la API. La API no se inició." >&2
  exit 1
fi

# The API gets the URL of its role in both variables, and never the owner's: DIRECT_DATABASE_URL is
# only there so that a command of the Prisma CLI run by the API would still find it. APP_DB_PASSWORD
# goes too. Set in this shell and exported, not given to `env` as arguments: the URL has the password
# of the role, and an argument shows in the list of processes for as long as env runs. `docker exec`
# and `docker inspect` still show the configuration of the container, owner included; the process of
# the API does not have it. exec puts Node in the place of this shell, as process 1, so the stop
# signal of `docker stop` reaches the API.
DATABASE_URL="$APP_DATABASE_URL"
DIRECT_DATABASE_URL="$APP_DATABASE_URL"
export DATABASE_URL DIRECT_DATABASE_URL
unset APP_DB_PASSWORD APP_DATABASE_URL
exec node dist/main.js
