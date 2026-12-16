#!/bin/sh
# Writes the limits nginx sets on each client address, from the variables of docker-compose.yml. The
# entrypoint of the nginx image runs it before nginx starts (/docker-entrypoint.d, see the Dockerfile).
#
# They stop a flood before it reaches the API, which has finer limits of its own, for each user
# (api/src/common/throttle.ts). A whole team may come from one address (an office, a school, every
# client of Docker Desktop), so the values without variables are for about 30 people with several tabs
# each: a change in a case makes every open tab ask for its lists again, all at once.
#
# Run with sh (busybox in the image): POSIX only.
set -eu

# decimal <text>: the text without the zeros in front of a number, with which the shell would calculate
# in octal: 0300 would be 192, and 08, an error.
decimal() {
  digits=$1
  while [ "${#digits}" -gt 1 ] && [ "${digits#0}" != "$digits" ]; do digits=${digits#0}; done
  echo "$digits"
}

# number <variable> <value> <default> <largest>: the value, or the default when it is empty. Anything
# else stops the container with the reason, as the API stops with its own limits (env-check.ts): a
# typo must not leave the web without a limit.
number() {
  value=$(printf '%s' "$2" | tr -d ' \t\r')
  case "$value" in
    '') value=$3 ;;
    *[!0-9]* | ????????*) value=0 ;;
  esac
  if [ "$value" -lt 1 ] || [ "$value" -gt "$4" ]; then
    echo "[web] ERROR: corrige $1 en el archivo .env: debe ser un número entero entre 1 y $4 (sin definirla, vale $3)." >&2
    exit 1
  fi
  decimal "$value"
}

api_rate=$(number NGINX_API_RATE_LIMIT "${NGINX_API_RATE_LIMIT:-}" 30000 1000000)
login_rate=$(number NGINX_LOGIN_RATE_LIMIT "${NGINX_LOGIN_RATE_LIMIT:-}" 120 1000000)
connections=$(number NGINX_MAX_CONNECTIONS "${NGINX_MAX_CONNECTIONS:-}" 500 65535)

# Whose address: the one of the connection or, behind the proxies TRUST_PROXY_HOPS counts besides this
# nginx (the one that adds HTTPS), the one the outermost of them wrote in X-Forwarded-For. The API takes
# the same one (`trust proxy`), and says what is wrong with a TRUST_PROXY_HOPS that is no number.
#
# The expression takes an address only from where one starts. Without that, nginx would try again from each
# character of a long X-Forwarded-For: a request with 8 KB in it would keep a worker busy for half a
# second, and no limit could stop it, because nginx needs the address before it counts the request.
hops=$(decimal "$(printf '%s' "${TRUST_PROXY_HOPS:-}" | tr -d ' \t\r')")
case "$hops" in
  '' | 0 | 1 | *[!0-9]*) forwarded='' ;;
  *) forwarded="\"~(?:^|[,\\s])(?<forwarded_client>[^,\\s]+)\\s*(?:,[^,]*){$((hops - 2))}\$\" \$forwarded_client;" ;;
esac

# How many requests may come at once, and not one after the other (burst): a tenth of the ones of a
# minute, enough for every tab of that team to load at the same time. Of logins, all the ones of the
# minute: they come together when the day, or the class, starts.
cat > /etc/nginx/conf.d/limits.conf <<CONF
# Written by limits.sh as the container starts.
map \$http_x_forwarded_for \$client_address {
  default \$remote_addr;
  $forwarded
}
# Empty for what is not of the API, and so not counted. In any case, as the API reads its routes.
map \$uri \$api_client {
  ~*^/api/ \$client_address;
}
map \$uri \$login_client {
  ~*^/api/auth/login/?\$ \$client_address;
}
limit_req_zone \$api_client zone=api:10m rate=${api_rate}r/m;
limit_req_zone \$login_client zone=login:10m rate=${login_rate}r/m;
limit_conn_zone \$client_address zone=connections:10m;

limit_req zone=api burst=$((api_rate / 10 + 1)) nodelay;
limit_req zone=login burst=$login_rate nodelay;
limit_conn connections $connections;
# Without these, a 503, which says that the server is down.
limit_req_status 429;
limit_conn_status 429;
CONF
