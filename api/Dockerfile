# Build stage: needs dev dependencies (Nest CLI, TypeScript).
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache openssl
# The Prisma schema goes in before the install: installing generates the database client from it
# (the "postinstall" script of package.json).
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci
COPY nest-cli.json tsconfig*.json ./
COPY src ./src
RUN npm run build

# Production dependencies, in a stage of their own: what npm and Prisma download and keep in
# their caches (about 180 MB) stays here, and only node_modules goes on to the final image.
FROM node:22-alpine AS deps
WORKDIR /app
# Prisma looks for OpenSSL to choose the engine it generates the client for.
RUN apk add --no-cache openssl
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev
# Source maps are only read by a debugger.
RUN find node_modules -name "*.map" -type f -delete

# Runtime stage.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Prisma's query engine needs OpenSSL. The package managers that come with the Node image (npm,
# npx, corepack, yarn) are removed: nothing runs them here, and the packages npm brings inside
# it get vulnerabilities that only a new base image fixes.
# pg_restore, of the client of PostgreSQL, reads the rows of a backup of v1 that somebody imports
# (src/spaces/import/pg-restore.ts): of the same major version as the database of docker-compose.yml,
# which is the one that made those backups.
RUN apk add --no-cache openssl postgresql17-client \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY package*.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY prisma ./prisma
COPY --from=build /app/dist ./dist
# Writing guide for client messages, read at run time.
COPY assets ./assets
# The start of the container (see the CMD below).
COPY docker-entrypoint.sh ./
# Attachments go to a volume mounted here. The folder exists in the image with the owner the API
# runs as, and a new volume takes that owner from it. The script gets LF line ends whatever the
# checkout gave it: sh does not take CRLF.
RUN mkdir -p /data/uploads && chown node:node /data/uploads \
 && sed -i 's/\r$//' docker-entrypoint.sh
# Not root: the API only reads its code and writes attachments.
USER node
EXPOSE 3000
# Applies the pending migrations as the owner of the tables, prepares the role of the database the
# API connects as, then starts the API as that role (see docker-entrypoint.sh). The first start also
# creates the initial user. A CMD and not an ENTRYPOINT: `docker compose run --rm api <command>` runs
# that command and not the API (the README runs the migrations and the chown of the attachments so).
CMD ["sh", "docker-entrypoint.sh"]
