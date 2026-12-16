FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npx ng build --configuration production

# nginx serves the built app and forwards /api to the API container. The current stable branch of
# nginx, which still gets its security fixes; a new one comes out every April, and the move to it
# is made by hand (.github/dependabot.yml says why).
FROM nginx:1.30-alpine
# The Alpine packages of the base image (busybox, openssl, libxml2…) can be older than their
# fixed versions until the next nginx image comes out. Docker reuses this layer while the base
# image does not change, so it runs again only in a build without cache, as the update of the
# README does ("Actualizar").
RUN apk upgrade --no-cache
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf /etc/nginx/snippets/security-headers.conf
# The entrypoint of the image runs it before nginx, if it may be executed: a checkout on Windows does
# not say so, and can give it CRLF line ends, which sh does not accept.
COPY limits.sh /docker-entrypoint.d/40-limits.sh
RUN sed -i 's/\r$//' /docker-entrypoint.d/40-limits.sh && chmod +x /docker-entrypoint.d/40-limits.sh
COPY --from=build /app/dist/web/browser /usr/share/nginx/html
EXPOSE 80
