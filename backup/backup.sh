#!/bin/sh
# shellcheck shell=busybox
# Backs up the support app into /backups, a folder of the machine that runs Docker:
#   soporte-YYYY-MM-DD.dump  the database as it stood at the last backup of that day
#   adjuntos/<space>/        a copy of every attachment, in the folder of its space, as the API keeps
#                            them (UPLOAD_DIR/<spaceId>/, docs/multi-tenant.md 3.8)
#   adjuntos/<file>          the copies the backups of v1 made, all in one folder: kept, for going
#                            back to v1, and linked into adjuntos/1/ (see link_v1_copies)
# With BACKUP_AGE_RECIPIENT, a public key of age, each of them is written encrypted to it, with .age
# after its name. The private key is never here: only its owner reads what the folder has.
#
#   backup.sh                 for ever: one backup when the container starts, once the API answers
#                             (wait_for_api), so a machine that was off catches up, then one every
#                             BACKUP_INTERVAL_HOURS
#   backup.sh once            a single backup, without waiting for the API
#   backup.sh encrypt         encrypts what the folder still has in clear, from before the key
#   backup.sh decrypt <dump>  leaves in /descifrado, a folder given with -v, that dump and every
#                             attachment in clear, under their names without .age. Asks for the private
#                             key, or reads it from its standard input
#
# The connection comes from the PG* variables set in docker-compose.yml.
set -u
# A dump or a copy goes through pipes here: the failure of any part of one is the failure of the whole.
set -o pipefail

DIR=/backups
UPLOADS=/data/uploads
# Where `decrypt` leaves what it reads. Never /backups: that folder may be synced to other places.
CLEAR=/descifrado
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-6}"
# The public key, without the blank space a .env may leave around it. Empty: backups in clear.
RECIPIENT=$(printf '%s' "${BACKUP_AGE_RECIPIENT:-}" | tr -d '[:space:]')
# Where the API answers its health check. A knob for the tests only (`stack:backup-check` points it at
# an address that never answers): docker-compose.yml does not pass it, so the service always waits for
# the api service of the project. Set and empty, no wait. An operator who needs a backup while the API
# does not answer runs `backup.sh once`, which never waits.
API_HEALTH="${BACKUP_API_HEALTH_URL-http://api:3000/api/health}"
# An attachment being copied, until it is whole: a copy cut short never takes the name of one.
PART="$DIR/.adjunto-en-copia"
# The public key in use, and the ones before it, one per line (see note_key). Public: nothing to hide.
KEY_NOTE="$DIR/.clave-publica"
OLD_KEYS="$DIR/.claves-publicas-anteriores"
# The dump on its way to age, for the check that reads it meanwhile. In the container: never on disk.
PIPE=/tmp/respaldo.fifo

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

# Whether BACKUP_AGE_RECIPIENT, when it has a value, is a key age encrypts to. With one that is not,
# there is no backup at all: one in clear is not what the operator asked for. Never shows the value,
# nor what age says of it, which repeats it: it may be the private key, pasted by mistake.
check_recipient() {
  case $RECIPIENT in
    '') return 0 ;;
    *-[Ss][Ee][Cc][Rr][Ee][Tt]-*)
      log "ERROR: BACKUP_AGE_RECIPIENT tiene la clave privada, y aquí va la pública, que empieza por «age1». No se hizo ningún respaldo, y los anteriores se conservan. Quita la privada del .env: con ella en esta máquina, cifrar no protege de nada."
      return 1
      ;;
    age1*) age -r "$RECIPIENT" < /dev/null > /dev/null 2>&1 && return 0 ;;
  esac
  log "ERROR: el valor de BACKUP_AGE_RECIPIENT no es una clave pública de age (empieza por «age1» y va completa). No se hizo ningún respaldo, ni cifrado ni sin cifrar, y los anteriores se conservan. Corrígelo en el .env y ejecuta: docker compose up -d backup"
  return 1
}

# Writes the copy of the file $1 that takes the name $2, or $2.age, encrypted, when there is a key.
# Whole to PART first, and only then under its name. What age writes is shown only when it fails: it warns
# of a key that is not post-quantum in each file, and the one of the dump is enough for a backup.
store() {
  if [ -n "$RECIPIENT" ]; then
    said=$(age -r "$RECIPIENT" "$1" 2>&1 > "$PART") && mv -f "$PART" "$2.age" && return 0
    [ -z "$said" ] || printf '%s\n' "$said" >&2
  else
    cp "$1" "$PART" && mv -f "$PART" "$2" && return 0
  fi
  rm -f "$PART"
  return 1
}

# Whether the folder already has the copy named $1, in clear or encrypted.
stored() {
  [ -e "$1" ] || [ -e "$1.age" ]
}

# What every file age encrypted begins with.
AGE_HEADER='age-encryption.org/v1'

# Whether the file $1 of adjuntos/ was encrypted here. The API keeps an attachment under its id and one
# extension at most, so the .age of `<id>.png.age` is always of this script. The one of `<id>.age` may be of
# a file that somebody attached with that name, and then what it begins with tells.
encrypted() {
  case ${1##*/} in
    *.*.age) return 0 ;;
    *.age) ;;
    *) return 1 ;;
  esac
  start=
  IFS= read -r -n "${#AGE_HEADER}" start < "$1"
  [ "$start" = "$AGE_HEADER" ]
}

# Copies the files under the folder $1 of the volume that the folder $2 of the backups does not have
# yet, each to the same place under $2; the arguments after them limit the search (-maxdepth 1). An
# attachment never changes once stored, so one already there is left as it is, and one deleted in
# the app stays: a backup that forgot what was deleted could not bring it back.
copy_new() {
  from=$1
  to=$2
  shift 2
  mkdir -p "$to" || return 1
  find "$from" "$@" -type f | while IFS= read -r file; do
    dest="$to/${file#"$from"/}"
    stored "$dest" && continue
    # Deleted in the app since the search: nothing to copy.
    mkdir -p "${dest%/*}" && store "$file" "$dest" || [ ! -e "$file" ] || exit 1
  done
}

# The backups of v1 copied every attachment into adjuntos/ itself. Since phase 1B the API keeps the
# files of each space in a folder of its own, and moved the files of v1 into the one of space 1, the
# space the update made (docs/multi-tenant.md 3.8 and 6.1). Each copy of v1 also takes its name in
# adjuntos/1/, as a hard link (cp -l): the same file on disk under two names, so it is not copied
# again from the volume, nor takes twice the space. The copy at the root stays: going back to v1
# restores the root of adjuntos/ (docs/multi-tenant.md 6.3). Where the folder of the backups takes no
# hard links (some network folders), a whole copy, and the log says so. Not when the folder of space 1
# of the volume has another file with that name (the API left its copy of v1 at the root): adjuntos/1/
# then takes that file, the one the app serves, from copy_new. Nor when the one at the root is
# encrypted and cannot be compared with it.
link_v1_copies() {
  to="$DIR/adjuntos/1"
  find "$DIR/adjuntos" -maxdepth 1 -type f ! -name '.*' | {
    copied=0
    while IFS= read -r file; do
      name=${file##*/}
      stored "$to/$name" && continue
      live="$UPLOADS/1/$name"
      encrypted "$file" && live=${live%.age}
      [ -e "$live" ] && ! cmp -s "$file" "$live" && continue
      mkdir -p "$to" || exit 1
      cp -l "$file" "$to/$name" 2> /dev/null && continue
      if encrypted "$file"; then
        cp "$file" "$PART" && mv -f "$PART" "$to/$name"
      else
        store "$file" "$to/$name"
      fi || exit 1
      copied=$((copied + 1))
    done
    if [ "$copied" -gt 0 ]; then
      log "AVISO: la carpeta de respaldos no admite enlaces: $copied copia(s) de adjuntos de la versión anterior se duplicaron en $to en lugar de enlazarse."
    fi
  }
}

# An attachment is encrypted once, to the key of that day, and not again: what the folder had before a
# change of key only opens with the one before. KEY_NOTE has the key in use: a new machine takes it from
# there (README, «En otra máquina»). The ones before it go to OLD_KEYS, and the log says so in each backup,
# until whoever runs the app starts adjuntos/ again.
note_key() {
  [ -n "$RECIPIENT" ] || return 0
  noted=$(cat "$KEY_NOTE" 2> /dev/null)
  if [ "$noted" != "$RECIPIENT" ]; then
    # The one before first: cut short between the two, the next backup does both again.
    [ -z "$noted" ] || printf '%s\n' "$noted" >> "$OLD_KEYS" || return 1
    printf '%s\n' "$RECIPIENT" > "$KEY_NOTE" || return 1
  fi
  [ -e "$OLD_KEYS" ] || return 0
  if [ -z "$(find "$DIR/adjuntos" -type f -name '*.age' 2> /dev/null | head -n 1)" ]; then
    rm -f "$OLD_KEYS"
    return 0
  fi
  before=$(grep -vxF "$RECIPIENT" "$OLD_KEYS" | sort -u | awk '{ printf "%s%s…", (NR > 1 ? ", " : ""), substr($0, 1, 20) }')
  [ -z "$before" ] || log "AVISO: la clave pública cambió, y adjuntos/ conserva lo que se cifró con la anterior ($before): se abre solo con su clave privada, no con la de ahora. El README dice qué hacer, en «Cambiar de clave»."
}

# The attachments: what the folder of each space has (its name is its id, only digits), with the
# folders under it, and the files still at the root of the volume (those of v1 the API has not moved
# yet: it moves them as it starts). Never its folders that begin with a dot: .incoming holds uploads
# still arriving, which are no attachment yet and may never be one; .exports and .imports, the packages
# of spaces that the console makes and reads, which the API takes away by itself.
copy_attachments() {
  mkdir -p "$DIR/adjuntos" || return 1
  note_key || return 1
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

# Writes the dump of the database in $1, encrypted when there is a key. 1: it could not be read, or
# encrypted. 2: what came out cannot be listed, so it could not be restored.
#
# Without owners or grants: they name the roles of this server (the one the API connects as among
# them), which the server a backup is restored on may not have. The start of the API gives that role
# its grants again (api/src/db-roles.ts). Nor revokes: a function restored from it lets PUBLIC run it
# again, so once the schema has functions the start has to take that away too (docs/multi-tenant.md,
# 3.6, Permisos).
dump_database() {
  if [ -z "$RECIPIENT" ]; then
    pg_dump --format=custom --no-owner --no-privileges --file="$1" || return 1
    pg_restore --list "$1" > /dev/null || return 2
    return 0
  fi
  # Nobody here can open it once encrypted, so pg_restore lists it on its way to age. The dump is never
  # on disk in clear. The reader takes all of it, or the dump would stop where pg_restore stops reading.
  rm -f "$PIPE"
  mkfifo "$PIPE" || return 1
  { pg_restore --list > /dev/null; listed=$?; cat > /dev/null; exit "$listed"; } < "$PIPE" &
  pg_dump --format=custom --no-owner --no-privileges | tee "$PIPE" | age -r "$RECIPIENT" > "$1"
  dumped=$?
  wait $!
  listed=$?
  rm -f "$PIPE"
  [ "$dumped" -eq 0 ] || return 1
  [ "$listed" -eq 0 ] || return 2
}

# The dumps of the days, in clear and encrypted. The arguments after them go to find.
day_dumps() {
  find "$DIR" -maxdepth 1 -type f \( -name 'soporte-*.dump' -o -name 'soporte-*.dump.age' \) "$@"
}

# The attachments the folder has in clear. The arguments go to find.
clear_attachments() {
  [ -d "$DIR/adjuntos" ] || return 0
  find "$DIR/adjuntos" "$@" -type f ! -name '.*' | while IFS= read -r file; do
    encrypted "$file" || printf '%s\n' "$file"
  done
}

# What the folder has in clear: every dump at its root, also the copy made before an update
# (antes-de-actualizar-*.dump), and the attachments.
clear_files() {
  find "$DIR" -maxdepth 1 -type f -name '*.dump'
  clear_attachments
}

# The first names of a list of files of the folder, one per line on the standard input, in one line.
some_names() {
  awk -v dir="$DIR/" 'index($0, dir) == 1 { $0 = substr($0, length(dir) + 1) }
    NR <= 5 { list = list (NR > 1 ? ", " : "") $0 }
    END { print list (NR > 5 ? " y " NR - 5 " más" : "") }'
}

# In each backup: that the folder is in clear, or what of it is still in clear once there is a key.
# Nothing is taken away here: whoever runs the app does it, with `encrypt`.
warn_clear() {
  if [ -z "$RECIPIENT" ]; then
    log "AVISO: los respaldos van sin cifrar: quien lea esta carpeta lee todos los datos. El README dice cómo cifrarlos, en «Cifrar los respaldos»."
    return 0
  fi
  left=$(clear_files)
  [ -n "$left" ] || return 0
  log "AVISO: en la carpeta quedan $(printf '%s\n' "$left" | wc -l) archivo(s) sin cifrar: $(printf '%s\n' "$left" | some_names). Para reemplazarlos por su copia cifrada: docker compose run --rm backup backup.sh encrypt"
}

backup() {
  check_recipient || return 1
  day=$(date +%F)
  file="$DIR/soporte-$day.dump"
  [ -z "$RECIPIENT" ] || file="$file.age"
  tmp="$file.tmp"

  # What a backup cut short left half written. Only one works at a time (see alone).
  rm -f "$DIR"/soporte-*.dump.tmp "$DIR"/soporte-*.dump.age.tmp "$PART"

  # Written beside its final name and moved there once complete: a dump cut short never takes
  # the place of a good one.
  dump_database "$tmp"
  case $? in
    0) ;;
    2)
      rm -f "$tmp"
      log "ERROR: el respaldo de la base de datos salió dañado. Los respaldos anteriores se conservan."
      return 1
      ;;
    *)
      rm -f "$tmp"
      log "ERROR: no se pudo leer la base de datos o guardar su respaldo. Los respaldos anteriores se conservan."
      return 1
      ;;
  esac
  mv -f "$tmp" "$file"

  if ! copy_attachments; then
    rm -f "$PART"
    log "ERROR: no se pudieron copiar los adjuntos. La base de datos sí quedó respaldada en $(basename "$file")."
    return 1
  fi

  # Old dumps go only now, with a new one safely in place.
  day_dumps -mtime +"$KEEP_DAYS" -exec rm -f {} +

  # Counted in the folders of the spaces, where each attachment is once: the copies of v1 at the root
  # are the same files. A day may have its dump in clear and encrypted: the one the key came.
  log "Respaldo listo: $(basename "$file") ($(du -h "$file" | cut -f1)). Adjuntos copiados: $(find "$DIR/adjuntos" -mindepth 2 -type f | wc -l). Días con respaldo: $(day_dumps | sed 's/\.age$//' | sort -u | wc -l)."
  warn_clear
}

# Puts in the place of the file $1 of the folder its encrypted copy, with the same date: the one
# BACKUP_KEEP_DAYS counts from.
replace_clear() {
  store "$1" "$1" && touch -r "$1" "$1.age" && rm -f "$1"
}

# The attachments the folder has in clear. The copies of v1 first: the one at the root and its name in
# adjuntos/1/ are one file, and stay one.
encrypt_attachments() {
  clear_attachments -maxdepth 1 | while IFS= read -r file; do
    twin="$DIR/adjuntos/1/${file##*/}"
    if [ "$file" -ef "$twin" ] || cmp -s "$file" "$twin"; then
      store "$file" "$file" && rm -f "$twin" "$twin.age" || exit 1
      cp -l "$file.age" "$twin.age" 2> /dev/null || cp "$file.age" "$twin.age" || exit 1
      rm -f "$file"
    else
      replace_clear "$file"
    fi || exit 1
  done || return 1
  clear_attachments -mindepth 2 | while IFS= read -r file; do
    replace_clear "$file" || exit 1
  done
}

# Encrypts what the folder has in clear (clear_files), each file taken away once its encrypted copy is
# in place. It stops at the first that fails, and run again it goes on from there.
encrypt_clear() {
  if [ -z "$RECIPIENT" ]; then
    log "ERROR: falta BACKUP_AGE_RECIPIENT, la clave pública con la que se cifra. El README lo explica en «Cifrar los respaldos»."
    return 1
  fi
  check_recipient || return 1
  total=$(clear_files | wc -l)
  if [ "$total" -eq 0 ]; then
    log "En la carpeta no hay ningún respaldo ni adjunto sin cifrar."
    return 0
  fi
  log "Cifrando $total archivo(s) de la carpeta de respaldos."
  note_key || return 1

  for file in "$DIR"/*.dump; do
    [ -f "$file" ] || continue
    # The encrypted one of the same day is a later backup: it stays, and the one in clear goes.
    if [ "$file.age" -nt "$file" ]; then
      rm -f "$file"
    else
      replace_clear "$file"
    fi || { log "ERROR: no se pudo cifrar ${file##*/}. Sigue en la carpeta, sin cifrar."; return 1; }
  done

  if ! encrypt_attachments; then
    log "ERROR: no se pudieron cifrar todos los adjuntos. Quedan $(clear_files | wc -l) archivo(s) sin cifrar, como estaban."
    return 1
  fi
  log "Listo: en la carpeta ya no queda ningún respaldo ni adjunto sin cifrar."
}

# Reads into KEY the private key, from the terminal without showing it, or from the standard input: its
# file, as age-keygen wrote it, or the key alone. With two keys, each opens what is of its own. It
# stays in this shell: never on disk, nor in the arguments or the environment of a process.
read_key() {
  if [ -t 0 ]; then
    printf 'Pega la clave privada (AGE-SECRET-KEY-…) y pulsa Enter. No se verá en la pantalla: ' >&2
    stty -echo
    IFS= read -r typed
    stty echo
    echo >&2
  else
    typed=$(cat)
  fi
  KEY=$(printf '%s\n' "$typed" | grep -o 'AGE-SECRET-KEY-[0-9A-Za-z-]*')
  if [ -z "$KEY" ] || ! printf '%s\n' "$KEY" | age-keygen -y > /dev/null 2>&1; then
    log "ERROR: lo que llegó no es una clave privada de age completa: una línea que empieza por «AGE-SECRET-KEY-»."
    return 1
  fi
}

# Decrypts the file $1 into $2, which takes its name only once whole. What age says, in OPEN_ERROR.
open_file() {
  OPEN_ERROR=$(printf '%s\n' "$KEY" | { age -d -i - "$1" > "$CLEAR/.descifrando"; } 2>&1) && mv -f "$CLEAR/.descifrando" "$2"
}

# The file $1 of the folder of the backups, in clear and under its own name in CLEAR.
open_dump() {
  case $1 in
    *.age) open_file "$DIR/$1" "$CLEAR/${1%.age}" ;;
    *) cp "$DIR/$1" "$CLEAR/$1" ;;
  esac
}

# Every attachment of the folder, encrypted or not, in CLEAR/adjuntos, with the folders it has here. One
# the key does not open is left there as it is, with its .age: it is of another key, it is damaged, or
# someone attached it already encrypted with age, and it was copied before there was a key. Writes how many
# there are of each, on its last line.
open_attachments() {
  [ -d "$DIR/adjuntos" ] || { echo "0 0"; return 0; }
  { find "$DIR/adjuntos" -maxdepth 1 -type f ! -name '.*'; find "$DIR/adjuntos" -mindepth 2 -type f ! -name '.*'; } | {
    opened=0
    closed=0
    while IFS= read -r file; do
      to="$CLEAR/adjuntos/${file#"$DIR/adjuntos/"}"
      mkdir -p "${to%/*}" || exit 1
      if encrypted "$file"; then
        # A copy of v1 is one file with two names: opened once.
        twin="$DIR/adjuntos/${file##*/}"
        first="$CLEAR/adjuntos/${file##*/}"
        if [ "$file" != "$twin" ] && [ "$file" -ef "$twin" ] && [ -e "${first%.age}" ]; then
          ln -f "${first%.age}" "${to%.age}" 2> /dev/null || cp "${first%.age}" "${to%.age}" || exit 1
        elif ! open_file "$file" "${to%.age}"; then
          # With the disk full there is no telling what the key opens.
          cp "$file" "$to" || exit 1
          closed=$((closed + 1))
          echo "$file"
          continue
        fi
        # Left by a run with another key alone.
        rm -f "$to"
      else
        cp "$file" "$to" || exit 1
      fi
      # Counted once, in the folder of its space, as in the line of each backup.
      [ "$file" = "$DIR/adjuntos/${file##*/}" ] || opened=$((opened + 1))
    done
    echo "$opened $closed"
  }
}

decrypt() {
  # The name of a dump of the folder; its path, as the commands of the README write it, does too.
  dump=${1##*/}
  if [ ! -d "$CLEAR" ]; then
    log "ERROR: falta la carpeta que recibe lo descifrado: agrega -v \"\$PWD/descifrado:$CLEAR\" después de «run». Usa una carpeta que no se sincronice con ningún otro lugar."
    return 1
  fi
  if [ -z "$dump" ] || [ ! -f "$DIR/$dump" ]; then
    log "ERROR: ${dump:+no existe «$dump». }Di qué respaldo de la base de datos quieres. La carpeta tiene: $(find "$DIR" -maxdepth 1 -type f \( -name '*.dump' -o -name '*.dump.age' \) | sed 's|.*/||' | sort | tr '\n' ' ')"
    return 1
  fi
  read_key || return 1

  # The dump first: with another key, it ends here.
  if ! open_dump "$dump"; then
    rm -f "$CLEAR/.descifrando"
    case $OPEN_ERROR in
      *'no identity matched'*) log "ERROR: esa clave privada no abre $dump: se cifró para otra. No se descifró nada." ;;
      *) log "ERROR: no se pudo descifrar $dump. $(printf '%s\n' "$OPEN_ERROR" | grep -m 1 'error: ')" ;;
    esac
    return 1
  fi
  if ! pg_restore --list "$CLEAR/${dump%.age}" > /dev/null; then
    log "ERROR: $dump se abrió, pero no es un respaldo de la base de datos que se pueda restaurar."
    return 1
  fi

  if ! found=$(open_attachments); then
    rm -f "$CLEAR/.descifrando"
    log "ERROR: no se pudieron escribir todos los adjuntos en $CLEAR. Revisa el espacio en disco y repite el comando."
    return 1
  fi
  counts=$(printf '%s\n' "$found" | tail -n 1)
  log "Listo: ${dump%.age} y ${counts% *} adjunto(s), en la carpeta que diste. Bórrala en cuanto termines de restaurar: ahí todo está sin cifrar."
  if [ "${counts#* }" -gt 0 ]; then
    log "AVISO: ${counts#* } adjunto(s) no se abren con esa clave y quedaron como estaban: $(printf '%s\n' "$found" | sed '$d' | some_names). Son de otra clave, están dañados, o alguien los adjuntó ya cifrados con age. Si son de otra clave, repite el comando con las dos claves, separadas por un espacio."
    return 1
  fi
}

# One at a time: the service and a `docker compose run` write in the same folder, under the same
# provisional names. The lock is on the folder of the attachments, a volume both containers have, also
# read only, and not on the folder of the backups, which may be one of the network that takes no locks.
alone() {
  (
    flock -n 9 || { log "Otro respaldo está en curso: este espera a que termine."; flock 9; }
    "$@"
  ) 9< "$UPLOADS"
}

case "${1:-}" in
  '') ;;
  once)
    alone backup
    exit $?
    ;;
  encrypt)
    alone encrypt_clear
    exit $?
    ;;
  decrypt)
    # Process 1 of the container: without this, Ctrl+C at the question of the key does nothing.
    trap 'exit 130' INT TERM
    decrypt "${2:-}"
    exit $?
    ;;
  *)
    log "ERROR: orden desconocida: $1. Uso: backup.sh [once | encrypt | decrypt <respaldo>]"
    exit 1
    ;;
esac

# The shell is process 1 of the container and would ignore the stop signal of `docker stop`.
trap 'exit 0' TERM INT

log "Respaldos en la carpeta de respaldos: uno cuando el API responda y luego cada $INTERVAL_HOURS h. Se conservan $KEEP_DAYS días."
# Said at once, and not after the wait. The first backup says it again, and does nothing.
check_recipient
wait_for_api
while true; do
  if alone backup; then
    pause=$((INTERVAL_HOURS * 3600))
  else
    # Tried again soon: the database may have been restarting.
    pause=600
  fi
  # In the background and waited for, so the stop signal is not held until the pause ends.
  sleep "$pause" &
  wait $!
done
