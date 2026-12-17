#!/bin/sh
# Backs up the support app into /backups, a folder of the machine that runs Docker:
#   soporte-YYYY-MM-DD.dump  the database as it stood at the last backup of that day
#   adjuntos/<space>/        a copy of every attachment, in the folder of its space, as the API keeps
#                            them (UPLOAD_DIR/<spaceId>/, docs/multi-tenant.md 3.8)
#   adjuntos/<file>          the copies the backups of v1 made, all in one folder: kept, for going
#                            back to v1, and linked into adjuntos/1/ (see link_v1_copies)
#
# Runs for ever: one backup when the container starts, once the API answers (wait_for_api), so a
# machine that was off catches up, then one every BACKUP_INTERVAL_HOURS. "backup.sh once" makes a
# single backup and ends, without waiting for the API.
#
# The connection comes from the PG* variables set in docker-compose.yml.
set -u

DIR=/backups
UPLOADS=/data/uploads
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-6}"
# Where the API answers its health check. A knob for the tests only (`stack:backup-check` points it at
# an address that never answers): docker-compose.yml does not pass it, so the service always waits for
# the api service of the project. Set and empty, no wait. An operator who needs a backup while the API
# does not answer runs `backup.sh once`, which never waits.
API_HEALTH="${BACKUP_API_HEALTH_URL-http://api:3000/api/health}"
# An attachment being copied, until it is whole: a copy cut short never takes the name of one.
PART="$DIR/.adjunto-en-copia"

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*"
}

# Waits until the API answers its health check. The API starts by applying the pending migrations,
# and a dump taken meanwhile holds a lock on every table that the ALTERs of a migration wait for: an
# update could take longer than the API is given to start, or fail (docs/multi-tenant.md 6.3). No
# limit: while the API does not answer, nothing can change the data, and the backups already made
# stay as they are.
wait_for_api() {
  [ -n "$API_HEALTH" ] || return 0
  waited=0
  until wget -q -T 5 -O /dev/null "$API_HEALTH" 2> /dev/null; do
    # Said once, and again every 10 minutes.
    if [ $((waited % 600)) -eq 0 ]; then
      log "Esperando a que el API responda en $API_HEALTH antes del primer respaldo."
    fi
    # In the background and waited for, as the pause between backups.
    sleep 5 &
    wait $!
    waited=$((waited + 5))
  done
  if [ "$waited" -gt 0 ]; then
    log "El API responde: empieza el primer respaldo."
  fi
}

# Copies the files under the folder $1 of the volume that the folder $2 of the backups does not have
# yet, each to the same place under $2; the arguments after them limit the search (-maxdepth 1). An
# attachment never changes once stored, so one already there is left as it is, and one deleted in
# the app stays: a backup that forgot what was deleted could not bring it back. A file is copied
# whole to PART first and then takes its name.
copy_new() {
  from=$1
  to=$2
  shift 2
  mkdir -p "$to" || return 1
  find "$from" "$@" -type f -exec sh -c '
    from=$1 to=$2 part=$3
    shift 3
    for file do
      dest="$to/${file#"$from"/}"
      [ -e "$dest" ] && continue
      mkdir -p "${dest%/*}" && cp "$file" "$part" && mv -f "$part" "$dest" || exit 1
    done' sh "$from" "$to" "$PART" {} +
}

# The backups of v1 copied every attachment into adjuntos/ itself. Since phase 1B the API keeps the
# files of each space in a folder of its own, and moved the files of v1 into the one of space 1, the
# space the update made (docs/multi-tenant.md 3.8 and 6.1). Each copy of v1 also takes its name in
# adjuntos/1/, as a hard link (cp -l): the same file on disk under two names, so it is not copied
# again from the volume, nor takes twice the space. The copy at the root stays: going back to v1
# restores the root of adjuntos/ (docs/multi-tenant.md 6.3). Where the folder of the backups takes no
# hard links (some network folders), a whole copy, and the log says so. Not when the folder of space 1
# of the volume has another file with that name (the API left its copy of v1 at the root): adjuntos/1/
# then takes that file, the one the app serves, from copy_new.
link_v1_copies() {
  find "$DIR/adjuntos" -maxdepth 1 -type f -exec sh -c '
    to=$1 part=$2 live=$3
    shift 3
    copied=0
    for file do
      name=${file##*/}
      dest="$to/$name"
      [ -e "$dest" ] && continue
      [ -e "$live/$name" ] && ! cmp -s "$file" "$live/$name" && continue
      mkdir -p "$to" || exit 1
      cp -l "$file" "$dest" 2> /dev/null && continue
      cp "$file" "$part" && mv -f "$part" "$dest" || exit 1
      copied=$((copied + 1))
    done
    if [ "$copied" -gt 0 ]; then
      echo "$(date "+%Y-%m-%d %H:%M:%S") AVISO: la carpeta de respaldos no admite enlaces: $copied copia(s) de adjuntos de la versión anterior se duplicaron en $to en lugar de enlazarse."
    fi' sh "$DIR/adjuntos/1" "$PART" "$UPLOADS/1" {} +
}

# The attachments: what the folder of each space has (its name is its id, only digits), with the
# folders under it, and the files still at the root of the volume (those of v1 the API has not moved
# yet: it moves them as it starts). Never its folders that begin with a dot: .incoming holds uploads
# still arriving, which are no attachment yet and may never be one; .exports and .imports, the packages
# of spaces that the console makes and reads, which the API takes away by itself.
copy_attachments() {
  mkdir -p "$DIR/adjuntos" || return 1
  link_v1_copies || return 1
  copy_new "$UPLOADS" "$DIR/adjuntos" -maxdepth 1 || return 1
  for space in "$UPLOADS"/*; do
    id=${space##*/}
    case $id in
      '' | *[!0-9]*) continue ;;
    esac
    [ -d "$space" ] || continue
    copy_new "$space" "$DIR/adjuntos/$id" || return 1
  done
  # The files just copied from the root of the volume, into adjuntos/1/ too.
  link_v1_copies
}

backup() {
  day=$(date +%F)
  file="$DIR/soporte-$day.dump"
  tmp="$file.tmp"

  # Written beside its final name and moved there once complete: a dump cut short never takes
  # the place of a good one. Without owners or grants: they name the roles of this server (the
  # one the API connects as among them), which the server a backup is restored on may not have.
  # The start of the API gives that role its grants again (api/src/db-roles.ts). Nor revokes: a
  # function restored from it lets PUBLIC run it again, so once the schema has functions the start
  # has to take that away too (docs/multi-tenant.md, 3.6, Permisos).
  if ! pg_dump --format=custom --no-owner --no-privileges --file="$tmp"; then
    rm -f "$tmp"
    log "ERROR: no se pudo leer la base de datos. Los respaldos anteriores se conservan."
    return 1
  fi
  # A dump that cannot be listed cannot be restored.
  if ! pg_restore --list "$tmp" > /dev/null; then
    rm -f "$tmp"
    log "ERROR: el respaldo de la base de datos salió dañado. Los respaldos anteriores se conservan."
    return 1
  fi
  mv -f "$tmp" "$file"

  if ! copy_attachments; then
    rm -f "$PART"
    log "ERROR: no se pudieron copiar los adjuntos. La base de datos sí quedó respaldada en $(basename "$file")."
    return 1
  fi

  # Old dumps go only now, with a new one safely in place.
  find "$DIR" -maxdepth 1 -name 'soporte-*.dump' -mtime +"$KEEP_DAYS" -exec rm -f {} +

  # Counted in the folders of the spaces, where each attachment is once: the copies of v1 at the root
  # are the same files.
  log "Respaldo listo: $(basename "$file") ($(du -h "$file" | cut -f1)). Adjuntos copiados: $(find "$DIR/adjuntos" -mindepth 2 -type f | wc -l). Días con respaldo: $(find "$DIR" -maxdepth 1 -name 'soporte-*.dump' | wc -l)."
}

if [ "${1:-}" = "once" ]; then
  backup
  exit $?
fi

# The shell is process 1 of the container and would ignore the stop signal of `docker stop`.
trap 'exit 0' TERM INT

log "Respaldos en la carpeta de respaldos: uno cuando el API responda y luego cada $INTERVAL_HOURS h. Se conservan $KEEP_DAYS días."
wait_for_api
while true; do
  if backup; then
    pause=$((INTERVAL_HOURS * 3600))
  else
    # Tried again soon: the database may have been restarting.
    pause=600
  fi
  # In the background and waited for, so the stop signal is not held until the pause ends.
  sleep "$pause" &
  wait $!
done
