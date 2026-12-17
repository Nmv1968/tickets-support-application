# Soporte

**Gestión de casos de soporte técnico para equipos pequeños. Autoalojada, de código abierto y con IA opcional.**

[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)
![Angular 20](https://img.shields.io/badge/Angular-20-dd0031)
![NestJS 11](https://img.shields.io/badge/NestJS-11-e0234e)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-336791)
![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ed)

> *Self-hosted help desk and support ticket tracker for small teams. The interface and this documentation are in Spanish.*

Soporte reemplaza la hoja de cálculo donde muchos equipos anotan sus casos. Cada caso tiene fecha,
empresa, descripción, estado, responsable y observaciones, y todos se ven en una tabla, como en la
hoja. Encima de eso agrega lo que la hoja no da: tablero, tiempos y SLA, avisos de casos olvidados,
adjuntos, historial de cambios, métricas y, si quieres, un asistente de IA que registra casos desde una
captura de pantalla y redacta la respuesta para el cliente.

Se instala en tu propia máquina o servidor con un comando. Tus datos no salen de ahí.

![Lista de casos](docs/img/casos.png)

| Detalle del caso | Tablero |
| --- | --- |
| ![Detalle del caso](docs/img/caso.png) | ![Tablero Kanban](docs/img/tablero.png) |

| Dashboard (tema oscuro) | Importar desde Excel |
| --- | --- |
| ![Dashboard](docs/img/dashboard.png) | ![Importar](docs/img/importar.png) |

*Las capturas usan datos inventados.*

## Contenido

- [Características](#características)
- [Instalación con Docker](#instalación-con-docker) (recomendada para usarla)
  - [Uso diario](#uso-diario)
  - [Actualizar](#actualizar)
  - [Actualizar a la versión 2.0](#actualizar-a-la-versión-20)
  - [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)
- [Desarrollo en local](#desarrollo-en-local) (para modificarla)
- [Configuración](#configuración)
  - [Base de datos](#base-de-datos)
  - [Personalizar](#personalizar)
- [Respaldos](#respaldos)
  - [Cifrar los respaldos](#cifrar-los-respaldos)
  - [Restaurar](#restaurar)
  - [Restaurar un respaldo anterior a una actualización](#restaurar-un-respaldo-anterior-a-una-actualización)
- [Inteligencia artificial](#inteligencia-artificial)
- [Asistentes de IA: MCP y skills](#asistentes-de-ia-mcp-y-skills)
  - [Actualizar el servidor MCP](#actualizar-el-servidor-mcp)
- [Importar una hoja de cálculo](#importar-una-hoja-de-cálculo)
- [Exportar casos y reportes](#exportar-casos-y-reportes)
- [Cómo funciona un caso](#cómo-funciona-un-caso)
- [Usuarios y roles](#usuarios-y-roles)
  - [Roles y permisos](#roles-y-permisos)
  - [Espacios y superadmin](#espacios-y-superadmin): varios equipos en una instalación
- [Arquitectura](#arquitectura)
- [Seguridad](#seguridad)
  - [Auditoría](#auditoría)
  - [Alertas](#alertas)
  - [Cambiar los secretos](#cambiar-los-secretos)
  - [Límites conocidos](#límites-conocidos)
- [Contribuir](#contribuir)
- [Licencia](#licencia)

## Características

- **Casos en una tabla.** Búsqueda sin distinguir tildes ni mayúsculas, paginación y filtros por
  estado, responsable, empresa, módulo, prioridad, tipo de soporte, fechas y más. **Mis casos** deja
  solo los tuyos, si eres el usuario de un responsable. **Nuevo caso** abre un formulario sobre la
  tabla para registrar varios seguidos, cada uno con su estado, responsables, prioridad, módulo y
  tipos de soporte.
- **Columnas a tu medida.** Cada persona elige qué columnas ve en la tabla. La elección se guarda
  con su usuario: no cambia la vista de nadie más y la sigue a cualquier navegador.
- **Detalle del caso.** Prioridad, módulo, tipos de soporte, tiempo estimado y real con cronómetro,
  fecha límite por SLA, promesa de entrega, observaciones con fecha y autor, adjuntos (arrastrar o
  pegar con Ctrl+V; hasta 10 archivos de 15 MB cada vez) e historial de cada cambio. Los cambios se
  guardan juntos con **Actualizar**.
- **Catálogos propios.** Empresas, responsables, módulos y tipos de soporte (etiquetas de color para
  clasificar los casos) se administran desde la aplicación.
- **Archivar.** Un caso archivado sale de la lista, del tablero y de los avisos sin perderse, y se
  puede desarchivar.
- **Tablero Kanban.** Una columna por estado; arrastrar una tarjeta cambia el estado.
- **Avisos.** La campana lista los casos olvidados (abiertos y sin movimiento durante el tiempo que
  configures), los vencidos por SLA y las promesas de entrega que vencen hoy o están por vencer. Al
  usuario de un responsable le dice además qué casos le asignó otra persona.
- **Usuarios y roles.** Administrador y Agente, y los roles que el equipo necesite, cada uno con sus
  permisos: uno que solo lee los casos, uno que los cierra, uno que maneja los usuarios.
- **Auditoría y alertas.** Quién hizo qué y cuándo, en una lista que nadie puede cambiar ni borrar, y un
  aviso a quien administra cuando alguien prueba contraseñas o entra a un espacio que no es suyo.
- **Dashboard.** Casos por mes, responsable, empresa, módulo, prioridad y tipo de soporte; tiempo de
  resolución y cumplimiento de SLA. El reporte se descarga en Excel, con una hoja de datos lista
  para tablas dinámicas o Power BI, y en PDF.
- **Actualización en vivo.** Lo que registra otra persona, otra pestaña o un asistente aparece al
  instante, sin recargar.
- **Importar y exportar.** Importa tu hoja actual (.xlsx o .csv) con vista previa, o descarga una
  plantilla de Excel que ya trae las empresas, responsables, módulos y tipos de soporte de tu
  sistema como listas. Exporta a Excel o PDF con los filtros activos.
- **IA opcional, con tu propia API key.** Anthropic (Claude), OpenAI, Google Gemini o cualquier
  servidor compatible con la API de OpenAI (OpenRouter, Groq, Ollama local…). Crea el borrador de un
  caso desde una foto, una captura o un texto pegado, y redacta el mensaje para el cliente al resolver.
- **Servidor MCP y skill para asistentes.** Claude, Codex, Gemini, Cursor o Copilot pueden buscar,
  registrar y cerrar casos conversando.
- **Tu logo.** Sube el logo de tu empresa y reemplaza el icono del menú, de la pantalla de ingreso y
  de la pestaña del navegador.
- **Varios equipos, si hace falta.** Una instalación puede tener varios espacios, uno por equipo, sin
  que ninguno vea nada de los demás (ver [Espacios y superadmin](#espacios-y-superadmin)). Con un solo
  equipo no hay nada que configurar ni que elegir. Un espacio entero se exporta a un archivo, y la
  instalación de otro equipo se importa como un espacio más.
- **Respaldos automáticos** de la base de datos y los adjuntos, [cifrados](#cifrar-los-respaldos) si quieres,
  con restauración documentada.
- **Tema claro y oscuro**, y diseño que se adapta al teléfono.

Sin la IA configurada, todo lo demás funciona igual.

## Instalación con Docker

Es la forma recomendada de usar la aplicación. Levanta cuatro contenedores: la base de datos, el API,
la web y el servicio de respaldos.

**Requisitos:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows, macOS) o
Docker Engine con el plugin Compose (Linux), con unos 2 GB de memoria libres para los contenedores:
el API puede usar hasta 1,5 GB (`mem_limit` en `docker-compose.yml`), lo que la importación más
pesada que acepta necesita con margen.

1. Descarga el proyecto:

   ```bash
   git clone https://github.com/Nmv1968/tickets-support-application.git
   cd tickets-support-application
   ```

2. Crea tu archivo de configuración a partir del ejemplo:

   ```bash
   cp .env.example .env
   ```

   En PowerShell: `Copy-Item .env.example .env`.

3. Abre `.env` y reemplaza **todos** los `change-me`. Para `JWT_SECRET` y `APP_SECRET` usa cadenas
   largas y aleatorias, de 32 caracteres o más (con menos, el API no inicia); puedes generarlas así:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   o con `openssl rand -hex 32`. `POSTGRES_PASSWORD` solo admite letras y números.

4. Levanta la aplicación:

   ```bash
   docker compose up -d --build
   ```

5. Abre <http://localhost:4300> e ingresa con el `ADMIN_USERNAME` y el `ADMIN_PASSWORD` que pusiste
   en `.env`.

El primer arranque crea las tablas, el usuario inicial (administrador del equipo y
superadministrador de la instalación), un catálogo de módulos de ejemplo y los SLA por defecto. Desde
**Configuración** se crean los demás usuarios y se ajusta el resto (ver
[Usuarios y roles](#usuarios-y-roles)). Guarda una copia de `.env` en otro lugar: los
[respaldos](#respaldos) no la incluyen.

Si el API no arranca, `docker compose logs api` dice por qué. Lo habitual es un valor de `.env` que
sigue en `change-me`: el API se niega a iniciar así.

### Uso diario

```bash
docker compose ps                 # estado de los contenedores; el API, "healthy" cuando responde
docker compose logs -f api        # log del API
docker compose down               # detener; los datos se conservan
docker compose up -d              # volver a encender
```

El API dice si está en marcha y llega a su base de datos en `GET /api/health`, sin iniciar sesión
(`{"status":"ok","database":"ok"}`, o un 503 si la base de datos no responde): es lo que Docker
consulta para marcarlo "healthy", y la web se enciende cuando lo está. Sirve también para vigilar la
instalación desde otra máquina (<http://servidor:4300/api/health>). Al detenerse, el API deja de
recibir solicitudes, termina las que está atendiendo, cierra los avisos en vivo (cada navegador se
vuelve a conectar solo cuando el API vuelve) y las conexiones a la base de datos.

Los contenedores se reinician solos cuando arranca Docker. En Docker Desktop, activa "Start Docker
Desktop when you sign in" para que la aplicación vuelva sola después de reiniciar la máquina.

> [!WARNING]
> `docker compose down -v` borra los volúmenes, es decir, la base de datos y los adjuntos. Úsalo solo
> si quieres empezar de cero.

### Actualizar

```bash
# 1. La versión instalada: anótala, por si hay que volver a ella
git describe --tags --always

# 2. Un respaldo de este momento, y una copia suya con otro nombre
docker compose run --rm backup sh -c 'backup.sh once && for f in /backups/soporte-$(date +%F).dump*; do cp $f /backups/antes-de-actualizar-$(date +%F-%H%M).dump${f#*.dump}; done'

# 3. Detener los respaldos: uno hecho mientras tanto dejaría esperando a la actualización
docker compose stop backup

# 4. El código de la versión nueva, la imagen de PostgreSQL y las de la aplicación, construidas de cero
git fetch --tags
git checkout v2.0.0
docker compose pull db
docker compose build --pull --no-cache

# 5. Encender la aplicación sin los respaldos, y comprobar que el API quede "healthy"
docker compose up -d db api web
docker compose ps api

# 6. Encender los respaldos, con su imagen nueva
docker compose up -d
```

En el paso 4, cambia `v2.0.0` por la versión a la que pasas. Las que hay están en
[Releases](https://github.com/Nmv1968/tickets-support-application/releases), y lo que trae cada una, en el
[CHANGELOG](CHANGELOG.md). Para pasar de la 1.0.0 a la 2.0.0, lee antes
[Actualizar a la versión 2.0](#actualizar-a-la-versión-20).

Los comandos se escriben igual en bash y en PowerShell; el del paso 2, con sus comillas simples.

- **El respaldo.** La copia del paso 2 se llama `antes-de-actualizar-AAAA-MM-DD-HHMM.dump`, con la fecha y la
  hora (y `.age` al final si los respaldos van [cifrados](#cifrar-los-respaldos)), y queda en la misma carpeta.
  Hace falta porque el del día, `soporte-AAAA-MM-DD.dump`, se vuelve a escribir cada 6 horas y cada vez que
  arranca el servicio de respaldos: después de actualizar ya tendría los datos de la versión nueva. El
  servicio no toca la copia. Bórrala tú cuando ya no la necesites.
- **El código.** `git checkout` avisa que quedas en un "detached HEAD": es lo esperado, porque usas una
  versión y no una rama. Si cambiaste algún archivo del proyecto, como `mcp/GUIA.md`, y la versión nueva
  también, se detiene y lo nombra: guarda tus cambios con `git stash`, repite el `git checkout` y recupéralos
  con `git stash pop` antes de construir. Si los dos cambiaron las mismas líneas, Git las marca en el archivo
  para que elijas. Si nombra `mcp/package-lock.json`, en Windows, lo cambió `npm` al instalar y no tú:
  `git restore mcp/package-lock.json`, y repite. `.env` no está en Git y queda como lo tienes.
- **Las imágenes.** Se construyen de cero sobre las versiones de hoy de Node, nginx y PostgreSQL: así llegan
  los arreglos de seguridad publicados hasta ahora. Tarda unos minutos más, y mientras tanto la aplicación
  sigue en marcha. Aunque no haya una versión nueva, conviene repetirlo cada mes: los mismos pasos, con la
  versión que ya tienes.
- **Las migraciones** de la base de datos se aplican solas al arrancar el API. El paso 5 espera a que termine
  antes de encender la web, hasta dos minutos y medio. Si no lo logra, avisa que el API no quedó "healthy", y
  `docker compose logs api` dice por qué.
- **Los asistentes de IA** usan el servidor MCP desde una copia del proyecto, que se actualiza aparte: ver
  [Actualizar el servidor MCP](#actualizar-el-servidor-mcp).

#### Si la actualización falla

Si una migración falla, el API no arranca: se reinicia una y otra vez, y en su log está el error `P3009` de
Prisma. Los datos de antes están en la copia del paso 2.

1. Guarda el log: `docker compose logs api > error.txt`.
2. Vuelve a la versión que tenías, con los pasos de
   [Restaurar un respaldo anterior a una actualización](#restaurar-un-respaldo-anterior-a-una-actualización).
3. [Reporta el problema](https://github.com/Nmv1968/tickets-support-application/issues) con las líneas del
   error. Léelas antes de enviarlas: PostgreSQL puede citar el nombre de un cliente o el texto de un caso, y
   eso no debe quedar en un issue público.

No ejecutes `prisma migrate resolve` ni cambies las tablas a mano: marcarían como hecha una migración que
quedó a medias, y la siguiente fallaría peor. Con los mismos pasos se vuelve también si la versión nueva
arranca y no es lo que esperabas.

### Actualizar a la versión 2.0

Con los pasos de [Actualizar](#actualizar), desde la 1.0.0. La 2.0 permite tener
[varios espacios](#espacios-y-superadmin), uno por equipo, en una misma instalación. Después de actualizar hay
uno solo, «Espacio 1», con todos los datos, y para quien trabaja los casos nada cambia: las direcciones y las
pantallas son las de siempre, quien tenía la sesión abierta sigue en ella, cada caso conserva su código
(`SOP-00012`) y el siguiente sigue la numeración.

#### Antes de actualizar

- **Quién será el superadministrador.** Es una cuenta nueva que solo otro superadministrador puede cambiar
  (ver [Usuarios y roles](#usuarios-y-roles)), y el arranque la toma de `ADMIN_USERNAME`. Revisa en `.env`
  que nombre a quien debe serlo: un administrador que pueda ingresar. Si quedó un nombre que nadie usa, el
  arranque crea ese usuario.

  | El usuario de `ADMIN_USERNAME` | Qué hace el arranque |
  | --- | --- |
  | Es un administrador activo y con contraseña | Pasa a superadministrador. Su contraseña y sus sesiones siguen igual. |
  | No existe | Lo crea, con `ADMIN_PASSWORD`, como administrador y superadministrador. |
  | Está desactivado, es agente o no tiene contraseña, y otro administrador puede ingresar | No lo toca: el equipo sigue igual, pero la instalación queda sin superadministrador, y el log lo avisa. |
  | Lo mismo, y ningún administrador puede ingresar | Vuelve a ser un administrador activo, ahora superadministrador, con la contraseña que tenía o, si no tenía, con `ADMIN_PASSWORD`. Sus sesiones se cierran. |

- **Una IA en un servidor propio.** Si tu proveedor de IA es un servidor de tu red que no es un Ollama en esta
  misma máquina, agrégalo a `AI_ALLOWED_HOSTS` en `.env`: sin eso, el API ya no lo llama (ver
  [Inteligencia artificial](#inteligencia-artificial)).
- **Un proxy delante.** Tiene que pasar el `Host` que usó el navegador, o decirlo en `X-Forwarded-Host` (ver
  [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)). Sin eso, al guardar aparece «Esta petición no
  viene de la página de la aplicación».
- **Un `docker-compose.yml` propio.** Si le da al API `DATABASE_URL` con el usuario `support`, sigue
  funcionando, con un aviso en el log. Para pasar al usuario propio del API, cambia el nombre de esa variable a
  `DIRECT_DATABASE_URL`. Si le pone al servicio `api` un `command:`, como el
  `migrate deploy && node dist/main.js` de antes, cámbialo por `sh docker-entrypoint.sh`: sin eso no arranca
  (ver [Base de datos](#base-de-datos)).

#### Al arrancar

El primer arranque tarda más que los demás, porque vuelve a escribir cada caso y pasa los adjuntos a la carpeta
del espacio: unos segundos, también con 100 000 casos. `docker compose logs api` cuenta lo que hizo con el
usuario de la base de datos, con los adjuntos y con el superadministrador.

**Si avisa que la instalación quedó sin superadministrador**, pon en `ADMIN_USERNAME` el usuario de un
administrador activo y vuelve a crear el contenedor con `docker compose up -d`. No lo dejes para después:
mientras no haya uno, cualquier administrador puede, en **Configuración > Usuarios**, activar la cuenta que
nombra `ADMIN_USERNAME`, ponerle una contraseña y pasarla a administrador, y el siguiente arranque la hace
superadministrador. Cuando ya hay uno que puede ingresar, los arranques no cambian a nadie por esto, aunque
cambies `ADMIN_USERNAME`.

#### Qué cambia

- **Para los administradores.** **Configuración** tiene dos pestañas nuevas, **Roles** y **Auditoría**, y la
  campana muestra [alertas](#alertas) cuando hay alguna. La [auditoría](#auditoría) empieza vacía: guarda lo
  que pasa desde ese arranque.
- **Para el superadministrador.** Una **Consola**, en el menú de su cuenta, con los espacios y los usuarios de
  toda la instalación.
- **Para todos.** Una contraseña nueva tiene al menos 10 caracteres y no es de las más usadas. Las de antes
  siguen sirviendo. Un Excel o un PDF con demasiado texto ya no se genera, y pide acotar los filtros (ver
  [Exportar casos y reportes](#exportar-casos-y-reportes)).
- **En la base de datos.** El API se conecta con un usuario propio, `support_app`, que el arranque crea sin que
  haya que cambiar nada en `.env`, y PostgreSQL separa los datos de cada espacio (ver
  [Base de datos](#base-de-datos)). Si otro usuario de PostgreSQL lee las tablas, por ejemplo para informes,
  deja de poder leerlas hasta que le des BYPASSRLS, como dice esa sección.
- **En los respaldos.** Los adjuntos van a `backups/adjuntos/1/`, la carpeta del espacio, sin ocupar el doble.
  Cada respaldo sin cifrar deja un aviso en el log, que dice cómo [cifrarlos](#cifrar-los-respaldos). Es
  opcional.
- **Con un asistente de IA.** Un servidor MCP de la 1.0.0 sigue funcionando sin cambiar nada mientras haya un
  solo espacio. [Actualízalo](#actualizar-el-servidor-mcp) [antes de crear el
  segundo](#antes-de-crear-el-segundo).

Nada de esto obliga a tener varios espacios. La lista completa de lo que cambió está en el
[CHANGELOG](CHANGELOG.md).

#### Volver a la 1.0.0

Es restaurar el respaldo de antes de actualizar con el código de la 1.0.0, como en
[Restaurar un respaldo anterior a una actualización](#restaurar-un-respaldo-anterior-a-una-actualización). Se
pierde lo que se registró después de actualizar, también la auditoría, que la 1.0.0 no tiene:
[expórtala](#auditoría) antes a un archivo CSV. El servidor MCP de la 2.0 funciona también con la 1.0.0, así que
puede quedarse como está.

<details>
<summary>Desde una versión anterior a la 1.0.0</summary>

Se actualiza igual, directamente a la versión nueva. Además de lo anterior:

- **Empresas.** La empresa escrita en cada caso pasa a ser una entrada del catálogo, y las que solo se
  distinguían por mayúsculas, tildes o espacios quedan en una sola.
- **Nombres repetidos.** Si dos empresas, responsables, tipos de soporte o módulos del mismo lugar se llaman
  igual salvo mayúsculas, tildes o espacios, uno conserva el nombre (el activo, o el más antiguo de los
  activos) y los demás pasan a llamarse "Nombre (2)", "Nombre (3)"… Sus casos no cambian, y luego puedes
  renombrarlos o desactivarlos.
- **Responsables.** El responsable de cada caso pasa a la lista de responsables del caso. Por MCP, las
  respuestas traen `responsables`, una lista, en lugar de `responsable`.
- **Roles.** Todos los usuarios que ya existían quedan como administradores, y el asistente, como agente.
  Después, en **Configuración > Usuarios**, pasa a agente a quien no deba administrar.
- **Sesiones.** Todos vuelven a ingresar una vez. Si `JWT_SECRET` o `APP_SECRET` tienen menos de 32 caracteres,
  el API no inicia hasta que los cambies (ver [Cambiar los secretos](#cambiar-los-secretos)).
- **Adjuntos.** Si dos compartían el mismo archivo guardado, el más reciente pasa a buscarlo como
  `dup-<id>-<nombre>`: en la carpeta de adjuntos, copia el archivo `<nombre>` con ese nombre nuevo.

</details>

### Acceso desde otras máquinas

Los demás equipos de la red entran con `http://<ip-de-la-máquina>:4300`. El puerto se cambia con
`WEB_PORT` en `.env`.

La aplicación sirve HTTP sin cifrar: está pensada para una red interna. Para publicarla en internet,
ponla detrás de un proxy inverso con HTTPS (Caddy, nginx, Traefik). El proxy no debe retener en
búfer la ruta `/api/events`, que es un flujo abierto para la actualización en vivo. Debe enviar la
dirección del cliente en `X-Forwarded-For` (Caddy y Traefik lo hacen solos), y en `.env` va
`TRUST_PROXY_HOPS=2`: sin eso, el API ve a todos los clientes con la dirección del proxy, y sus
ingresos fallidos y sus solicitudes sin sesión cuentan como de uno solo (las solicitudes con sesión
cuentan por usuario). Con ese proxy, cada equipo tiene su dirección real también con Docker Desktop,
que sin él muestra a todos con una sola dirección interna (ver [Seguridad](#seguridad)). Los límites
del nginx de la web cuentan también por esa dirección. Con `TRUST_PROXY_HOPS=2`, el puerto de la web
debe quedar al alcance del proxy y de nadie más (por ejemplo `WEB_PORT=127.0.0.1:4300` si el proxy
corre en la misma máquina): quien llegue a ese puerto sin pasar por el proxy puede escribir en
`X-Forwarded-For` la dirección que quiera, y con cada una tendría de nuevo los ingresos fallidos y
las solicitudes sin sesión de una dirección.

El proxy también debe pasar el `Host` que usó el navegador, con su puerto si lo lleva, o decirlo en
`X-Forwarded-Host`: el API lo compara con el sitio del que viene cada cambio, para que otra página no
haga cambios con la sesión de alguien (ver [Seguridad](#seguridad)). Caddy y Traefik lo hacen solos;
en nginx es `proxy_set_header Host $http_host;`. Y en `X-Forwarded-Proto`, si el navegador llegó por
HTTPS (`proxy_set_header X-Forwarded-Proto $scheme;` en nginx): con él, la cookie de la sesión solo
viaja cifrada. Si alguien ve «Esta petición no viene de la página de la aplicación» al guardar,
`docker compose logs api` dice qué dirección recibió el API y cuál esperaba.

La web no envía `Strict-Transport-Security` (HSTS), porque se sirve por HTTP en la red interna. Si
la publicas por HTTPS, el proxy puede agregarlo; desde entonces, un navegador que lo recibió ya no
entra por HTTP a ese mismo nombre. Las demás cabeceras de seguridad (ver [Seguridad](#seguridad))
llegan a través del proxy tal como las envía la web.

## Desarrollo en local

Para modificar el código. No necesita Docker ni tener PostgreSQL instalado: `devdb/` descarga y
arranca uno propio.

**Requisitos:** [Node.js 22.9 o posterior](https://nodejs.org/) y Google Chrome (solo para las pruebas de la web).

1. Configuración, una sola vez:

   ```bash
   cp .env.example .env            # secretos y primer usuario (reemplaza los change-me)
   cp api/.env.example api/.env    # conexión a la base de desarrollo; sirve tal cual
   ```

2. Cada parte en su propia terminal:

   ```bash
   # Terminal 1: base de datos en localhost:5433
   cd devdb
   npm install
   npm start
   ```

   ```bash
   # Terminal 2: API en http://localhost:3300
   cd api
   npm install
   npm run db:migrate      # crea las tablas; repítelo después de cada actualización del código
   npm run start:dev       # antes prepara el usuario del API en la base (npm run db:roles)
   ```

   ```bash
   # Terminal 3: web en http://localhost:4300
   cd web
   npm install
   npm start
   ```

3. Abre <http://localhost:4300>. El API y la web se recargan solos al guardar un archivo.

La web de desarrollo y la instalación con Docker usan el mismo puerto, 4300. Si tienes las dos en la
misma máquina, detén una o cambia `WEB_PORT`. Cada una tiene su propia base de datos.

`api/.env` tiene las dos conexiones de una instalación (ver [Base de datos](#base-de-datos)):
`DIRECT_DATABASE_URL`, la del dueño de las tablas, con la que se aplican las migraciones, y
`DATABASE_URL`, la del usuario `support_app`, con el que corre el API. Si tu `api/.env` es de antes
de las dos (solo tiene `DATABASE_URL`), cambia esa línea por las dos de `api/.env.example`: sin
`DIRECT_DATABASE_URL`, `npm run db:migrate` falla con el error P1012 de Prisma.

### Pruebas

Ninguna necesita la base de datos ni el API encendidos:

```bash
cd api && npm test            # API: Jest
cd web && npm run test:ci     # web: Karma con Chrome sin ventana, una sola pasada
cd mcp && npm test            # servidor MCP de los asistentes: node:test contra un API simulado
```

`cd web && npm test` deja las pruebas de la web en modo observación.

Las del API prueban cada controlador por separado, sobre una base de datos simulada, y en
`api/src/app.http.spec.ts` el API entero como lo arranca `main.ts`, por HTTP: una ruta pública
responde sin sesión y las demás piden un token vigente, un agente recibe 403 en una ruta de
administradores, un cuerpo inválido recibe el 400 en español, un fallo de la base de datos no
llega como un 500, una ruta que no existe, un cuerpo demasiado grande o una sesión terminada se
explican en español, y una señal de detención cierra el API antes de terminar el proceso.
`api/src/common/auth.spec.ts` tiene la lista de todas las rutas con el permiso que pide cada una, y
falla si una ruta no dice quién puede usarla o lo cambia sin que nadie lo decida.
`api/src/common/dto-messages.spec.ts` recorre todos los DTO del API, con un valor que rompe cada
regla de cada campo, y falla si alguna respuesta llega en inglés. Otras dos fallan si una parte del
API usa un cliente de la base de datos que no nombra el espacio o llama a una consulta de forma
encadenada (`api/src/spaces/client-guard.spec.ts`), o si una ruta que recibe archivos no vuelve al
espacio de su solicitud después de leerlos (`api/src/spaces/route-inventory.spec.ts`).

Lo que solo se ve en un PostgreSQL de verdad va aparte: `cd api && npm run test:db` aplica todas
las migraciones sobre una base vacía y sobre el respaldo de una instalación de la v1.0.0, y prepara
el usuario de la base de datos del API como lo hace cada arranque (el primero, un reinicio, una
restauración, contraseñas con caracteres de todo tipo, dueños que no son superusuarios, varios
arranques a la vez, permisos de más que quita o que lo detienen y usuarios que rechaza). También
comprueba que un permiso que la base niega de verdad al API responde 404, y que una consulta de más
de 30 segundos se corta salvo en la importación de una hoja. Prueba además lo que depende de los
espacios: que una fila solo apunte a otras de su espacio y nunca cambie de espacio, que los casos
registrados a la vez (desde la web, el MCP y una importación) reciban cada uno su número, que un
nombre repetido en un catálogo responda el aviso de ese catálogo y no un error, y dónde quedan los
archivos de los adjuntos y el logo de cada espacio. También los usuarios: que cada uno de la v1.0.0
conserve su rol y su estado, que los dos roles de cada espacio no se puedan cambiar, y lo que hace el
arranque con el superadministrador y el asistente. Y que el API nunca lea ni escriba los datos de un
espacio sin saber en cuál trabaja: una fila sin espacio se rechaza, y todo lo de una transacción va
por su misma conexión y se deshace junto. Y lo que la base de datos cuida por sí misma: que la
seguridad por filas alcance a cada tabla con datos de un espacio, también a una que agregue una
migración nueva, y que nadie cambie ni borre una fila de la auditoría. Y lo que hace la consola de
superadmin: que eliminar un espacio borre todo lo suyo, también cortado a la mitad y retomado, y nada de
los demás, y que siempre quede un superadministrador que pueda ingresar. Necesita un PostgreSQL 17
desechable que pida contraseña, y Docker; cómo levantarlo está en
[CONTRIBUTING.md](CONTRIBUTING.md#api-api).

Las pruebas de extremo a extremo (`e2e/`, con [Playwright](https://playwright.dev/) en Chromium)
recorren la aplicación como lo haría una persona: ingresar, registrar un caso y crear su empresa,
editarlo, archivarlo y eliminarlo, elegir columnas, los tipos de soporte, la importación y los
reportes del dashboard. También revisan las cabeceras de seguridad y recorren cada pantalla
comprobando que el navegador no informe ninguna infracción de su política de contenido, y prueban
los límites de las subidas: el envío más grande de adjuntos, uno que nginx rechaza, y la hoja más
pesada que el API lee dentro de la memoria de su contenedor, además de que el API explique en
español, campo por campo, lo que no acepta de una solicitud, y vigilan la accesibilidad y que cada
pantalla quepa en un teléfono (ver [Accesibilidad](#accesibilidad)). Prueban qué ve y qué puede
hacer cada rol, por la pantalla y por el API, y que otro rol vale sin volver a ingresar. Leen en la
base de datos lo que deja cada acción en la auditoría, y en la aplicación, quién la ve y a quién le
llega una alerta, también en el servidor de `ALERT_WEBHOOK_URL`, que en esa pila es uno de mentira.
Y comprueban que nada de un espacio se vea, se encuentre ni se cambie desde otro: casos, catálogos,
usuarios, roles, auditoría, alertas, exportaciones, configuración y avisos en vivo. Recorren también
la consola de superadmin, desde crear un espacio hasta eliminarlo, y el cambio obligatorio de una
contraseña temporal. Exportan un espacio y lo vuelven a importar, importan el respaldo de una 1.0.0, y
conectan dos servidores MCP a la vez, cada uno en su espacio. Corren contra una instalación
desechable que se construye con Docker Compose desde el código del repositorio, con su propio
proyecto (`support-e2e`), sus propios volúmenes y su propio puerto (4321). No tocan la instalación
con Docker de la máquina ni sus respaldos: el servicio `backup` de esa pila solo lo corre
`npm run stack:backup-check`, mientras comprueba lo que deja, hacia una carpeta propia del proyecto
(`e2e/.backup-check-<proyecto>/`) que borra al terminar.

```bash
cd e2e
npm install
npx playwright install chromium   # una sola vez
npm ci --prefix ../mcp            # el servidor MCP, que las pruebas también corren
npm run stack:up                  # construye db, api y web y espera a /api/health
npm test                          # la suite chromium (fresh y upgrade van en sus propias pilas)
npm run stack:down                # borra contenedores, volúmenes, red e imágenes de support-e2e
```

`npm test` corre la suite principal, `chromium`, que entra primero como administrador y guarda esa
sesión. `npm run test:ui` muestra esa misma suite paso a paso; ahí el ingreso no corre solo, así que
primero va un `npm test` sobre la misma pila. Las otras dos suites necesitan una pila hecha para
ellas: `fresh`, una instalación recién creada (`npm run stack:up -- --mcp` y `npm run test:fresh`),
y `upgrade`, el respaldo de la v1.0.0 restaurado y actualizado por este código
(`npm run stack:upgrade:v1` y `npm run test:upgrade`). Los pasos de cada una están en
[CONTRIBUTING.md](CONTRIBUTING.md#pruebas-de-extremo-a-extremo-e2e).

`stack:up` genera `e2e/.stack.<proyecto>.env` (`e2e/.stack.support-e2e.env` por defecto) con
contraseñas aleatorias, el puerto y unos límites holgados (todas las pruebas llegan al API desde la
misma dirección, con ingresos fallidos entre ellas), y `stack:down` lo borra.
Necesitan Docker, como la instalación. Para usar otro puerto: `E2E_PORT=4322 npm run stack:up` (en
PowerShell: `$env:E2E_PORT=4322; npm run stack:up`). Se niega a usar el proyecto
`support-tickets` o el puerto 4300, los de una instalación real. Si algo falla,
`npm run stack:logs` muestra lo que escribieron sus servicios y `npm run report` abre el informe
de la última corrida.

`stack:up` y `stack:upgrade` comprueban además que el API de la pila se conecta a la base de datos
como `support_app`, sin SUPERUSER ni BYPASSRLS, que su proceso no tiene la URL del dueño de las
tablas y que el arranque no dejó procesos zombi en el contenedor. Sobre una pila ya levantada,
`node scripts/stack.mjs entrypoint-check` arranca contenedores de su imagen del API con otras variables (solo
la URL del dueño, un usuario propio en `DATABASE_URL`, `APP_DB_USER` y `APP_DB_PASSWORD`, ninguna URL) y
comprueba cada arranque, y el de las migraciones a mano (`--migrate-only`) con cada una de las dos URLs.

En GitHub, cada push y cada pull request a `main` o a `develop` pasa por
[`.github/workflows/ci.yml`](.github/workflows/ci.yml): las pruebas del API, de la web y del
servidor MCP, la revisión de tipos, el lint del API y de la web, las migraciones y el usuario de la
base de datos del API sobre un PostgreSQL de verdad (`prisma migrate deploy`, `npm run db:roles` y
`npm run test:db`), que el esquema de la base de datos coincida con sus migraciones, la compilación
de la web y las tres suites de extremo a extremo (`main`, `fresh` y `upgrade`), en paralelo y cada
una en su pila; la de `fresh` corre además `entrypoint-check`, y la de `upgrade` actualiza el
respaldo de la v1.0.0 cuatro veces, la última con 20 000 casos más, para ver que la actualización de
una instalación grande cabe en el tiempo que Docker le da al API para arrancar. Cuando una falla, su
informe de Playwright y sus trazas quedan como artefacto de la ejecución
(`playwright-report-<suite>`). Un job aparte, "Dependencias e imágenes", busca vulnerabilidades
conocidas en los paquetes de npm (`npm audit`) y en las imágenes de Docker que se construyen
(Trivy); los detalles están en
[CONTRIBUTING.md](CONTRIBUTING.md#integración-continua).

### Accesibilidad

El objetivo es WCAG 2.2 nivel AA, en español, en el tema claro y en el oscuro, desde un teléfono de
320 px de ancho hasta un monitor de 1920 px. Dos de las pruebas de extremo a extremo lo vigilan en
cada push, cada una a sus tamaños, con datos propios que llevan cada pantalla al límite (nombres
larguísimos o sin espacios, cada estado, prioridad y promesa, chips de colores extremos, adjuntos,
entradas inactivas):

- `e2e/tests/accessibility.spec.ts` pasa [axe](https://github.com/dequelabs/axe-core) (las reglas de
  WCAG 2.0, 2.1 y 2.2, niveles A y AA), en los dos temas, por cada pantalla y diálogo en un
  escritorio de 1280 × 800, como administrador y, donde cambia lo que ve (la lista, el panel del
  caso, la campana y Configuración), como agente: el ingreso y su error, la lista con sus filtros,
  sus columnas, el menú de exportar y el caso nuevo con campos que faltan, el panel del caso con un
  campo vacío, el aviso de un cambio hecho en otra pantalla, sus dos preguntas y la imagen ampliada,
  un aviso de la aplicación, la importación con filas rechazadas, los dos pasos del caso con IA, la
  campana, el tablero, el dashboard y cada pestaña de Configuración, con un desplegable abierto en
  la lista y en el panel. El selector de espacio, el aviso «Estás en … como superadmin», la consola, con sus
  diálogos, y «Cambia tu contraseña» pasan por axe en el escritorio y en el teléfono. En un teléfono de 375 × 812 (emulado como tal: táctil, sin pasar el
  puntero por encima) pasa otra vez por lo que solo un teléfono muestra: la lista en tarjetas con el
  encabezado y la barra de pestañas, el enlace "Saltar al contenido" con el foco, el panel del caso
  y la campana. Falla con cada infracción grave o crítica, y dice el elemento y lo que encontró axe.
  También con cada región viva que llegó con sus palabras (un lector de pantalla puede no leerla) o
  que tiene un botón (se leería con cada mensaje), algo que axe no mira.
- `e2e/tests/responsive.spec.ts` recorre esas pantallas y diálogos a 360 × 740 y 320 × 568
  (teléfonos), 740 × 360 (un teléfono de lado, la pantalla baja, también con el "Menú" del
  encabezado abierto), 768 × 1024 (tableta), 1280 × 800 y 1920 × 1080, y falla si la página se
  desplaza de lado, si un control queda cortado o fuera de la pantalla sin forma de llegar a él, o si
  un botón que muestra solo su icono (un SVG, o un signo escrito como "×" o "?") mide menos de 24 px
  por lado (44 px por debajo de 768 px de ancho, salvo el "?" de una ayuda, el "×" de un chip y el
  "×" que vacía un select, que se quedan en 24 a propósito). También abre con un toque, en un teléfono de
  390 × 844 emulado como tal, cada desplegable del panel del caso, y falla si su lista se cierra sola o pasa
  del borde de la pantalla.

```bash
cd e2e
npm run stack:up
npx playwright test tests/accessibility.spec.ts tests/responsive.spec.ts   # solo estas dos
npm run stack:down
```

Lo que axe no puede ver (el orden del teclado, adónde va el foco, lo que dice un lector de pantalla, el
zoom al 400 %) lo prueban los componentes en Karma. Un cambio en una pantalla se revisa también a
mano: solo con el teclado, con un lector de pantalla (NVDA, VoiceOver) y con el zoom del navegador.

Con el teclado, Escape cierra primero el aviso de error más reciente (salvo con algo abierto más
adentro, que se cierra antes: la lista de un select, el texto de un "?", "Menú", "Columnas" o
"Exportar") y, con la siguiente pulsación, el diálogo o el panel abierto. Si el aviso que se cierra
tenía el foco en su "Cerrar aviso", el foco pasa al aviso siguiente o vuelve adonde estaba. Un toque
fuera de un "?" abierto que cae en el fondo de un diálogo solo oculta su texto. Un control
que recibe el foco nunca queda tapado del todo por los avisos: se desplaza hasta quedar sobre ellos,
salvo el que la persona acaba de pulsar, que ya está a la vista. El lector
de pantalla oye cada aviso una vez, sin su botón; el mensaje de un campo obligatorio cuando el foco ya
estaba en él; y "Actualizando…" solo cuando la persona pidió la lectura, no cuando otro cambia un caso.
El anillo del foco de un campo de fecha o de hora se ve también en el botón de su calendario. Con
"reducir movimiento" nada se desliza ni se desvanece, y lo que decía un icono que gira se escribe (el
texto del botón que trabaja, "Actualizando…" junto al botón del tablero).
`e2e/tests/focus-and-motion.spec.ts` lo comprueba en el navegador.

En una pantalla baja (un teléfono de lado, el zoom al 400 %) las cuatro pantallas están en el botón
"Menú" del encabezado, y la lista de un select siempre cabe: se abre del lado con más espacio, tan alta
como ese lado permite (una opción como mínimo) y, si ni eso cabe, sobre el select. Por debajo de
416 px de ancho (`xs:`) los formularios de dos columnas pasan a una, y el valor elegido de un select y los
chips de los tipos de soporte se escriben enteros. Lo que explica una etiqueta o una columna está en un "?" a su lado, que
se abre con un clic, un toque o el teclado. La consola de superadmin, que tiene cuatro pantallas, las
muestra en una barra sobre el contenido. `e2e/tests/short-screens.spec.ts` lo comprueba en el
navegador.

### Cambios en la base de datos

Después de editar `api/prisma/schema.prisma`, con la base de desarrollo encendida:

```bash
cd api && npx prisma migrate dev --name describe_el_cambio
```

La integración continua aplica todas las migraciones en una base vacía y falla si el resultado no
es lo que dice `schema.prisma`: un cambio del esquema sin su migración no pasa.

Una tabla nueva con datos de un equipo lleva `spaceId`, sus claves foráneas lo incluyen, y su migración le
pone la seguridad por filas, que Prisma no escribe. Las pruebas de la base de datos fallan con una que no la
tenga. Cómo se hace está en [CONTRIBUTING.md](CONTRIBUTING.md#api-api).

Si `migrate dev` borra la base para empezar de nuevo (lo pregunta cuando las migraciones no
coinciden con la base), o si corres `npx prisma migrate reset`, las tablas se crean otra vez sin los
permisos del usuario del API, y el API responde 404 a todo hasta que se los vuelvan a dar. Corre
`npm run db:roles` en `api/`, o reinicia `npm run start:dev`, que lo corre antes de iniciar.

<details>
<summary>Pasar a Docker los datos de la base de desarrollo</summary>

Sirve una sola vez, con los volúmenes de Docker recién creados. Copia casos, usuarios, módulos,
configuración y adjuntos. La base de desarrollo debe estar encendida.

```bash
# 1. Solo la base de datos de Docker, con sus tablas vacías
docker compose up -d db
docker compose run --rm --no-deps api sh docker-entrypoint.sh --migrate-only

# 2. Quitar las filas que crean las migraciones, y cargar los datos, leídos con un cliente de la versión
#    de la base de desarrollo (PostgreSQL 18)
docker compose exec -T db psql -U support -d support -v ON_ERROR_STOP=1 -c 'SET session_replication_role = replica' -c 'DELETE FROM "SpaceRole"' -c 'DELETE FROM "InstanceSetting"' -c 'DELETE FROM "Space"'
docker run --rm postgres:18-alpine pg_dump "postgresql://support:support@host.docker.internal:5433/support" --data-only --disable-triggers --exclude-table-data=_prisma_migrations --no-owner > datos.sql
docker compose exec -T db psql -U support -d support -v ON_ERROR_STOP=1 < datos.sql
docker compose exec -T db psql -U support -d support -c 'ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_immutable", ENABLE ALWAYS TRIGGER "AuditLog_no_truncate", ENABLE ALWAYS TRIGGER "AuditLog_global_row"'
docker compose exec -T db psql -U support -d support -c 'ALTER TABLE "Alert" ENABLE ALWAYS TRIGGER "Alert_immutable", ENABLE ALWAYS TRIGGER "Alert_no_truncate"'
docker compose exec -T db psql -U support -d support -c 'ANALYZE'

# 3. El resto de la aplicación, y los adjuntos
docker compose up -d
docker compose cp ./api/uploads/. api:/data/uploads/
docker compose exec -u root api chown -R node:node /data/uploads
```

En el paso 1, `--migrate-only` hace solo la primera parte del arranque del API: aplica las
migraciones como el dueño de las tablas (`DIRECT_DATABASE_URL`, o `DATABASE_URL` en un
`docker-compose.yml` de antes) y termina, sin preparar el usuario del API ni iniciarlo. El CLI de
Prisma solo no serviría: exige las dos URLs, y el servicio `api` define una. El `psql` del paso 2
entra como `support`, el superusuario de la base de datos de Docker: los comandos que agrega
`--disable-triggers` solo los puede ejecutar un superusuario, y con otro usuario la carga falla. Los dos
`ALTER TABLE` dejan los triggers que protegen la [auditoría](#auditoría) y las [alertas](#alertas) como los
puso su migración: la carga los vuelve a encender, pero de una forma que un superusuario puede saltarse en su
sesión.
`ANALYZE` calcula las estadísticas de lo cargado, como al [restaurar](#restaurar) un respaldo. Las
migraciones del paso 1 ya crean el primer espacio («Espacio 1»), sus dos roles y la configuración de la
instalación. El primer comando del paso 2 quita esas filas para que entren las de la base de desarrollo, con
el nombre de cada espacio y el número de su último caso; `session_replication_role` apaga mientras tanto los
triggers que lo impiden. Las demás tablas están vacías.
El `docker compose up -d` del paso 3 inicia el API, cuyo arranque prepara su usuario y le da acceso a
lo cargado. Los adjuntos de desarrollo están en `api/uploads/1/`, la carpeta del espacio, y el paso 3
los copia a la misma carpeta del volumen. Si alguno sigue suelto en `api/uploads/` (de antes de los
espacios), la aplicación lo encuentra igual, y el API lo pasa a `1/` en su siguiente arranque.

`datos.sql` lleva las contraseñas cifradas de los usuarios: bórralo al terminar. Usa el mismo `.env`
en ambos lados; con otro `APP_SECRET`, las API keys de IA guardadas no se pueden leer.

</details>

## Configuración

Todo va en el archivo `.env` de la raíz, que nunca se sube al repositorio.

| Variable | Para qué sirve | Por defecto |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Contraseña de `support`, el usuario dueño de la base de datos de Docker, con el que se aplican las migraciones y se hacen los respaldos (el API se conecta con otro, ver [Base de datos](#base-de-datos)). Solo letras y números. | obligatoria |
| `APP_DB_USER` | Usuario de PostgreSQL con el que se conecta el API. El arranque lo crea si falta y le da sus permisos. Letras sin tilde, dígitos y `_`, hasta 63 caracteres, sin empezar con un dígito ni con `pg_`. Dos instalaciones sobre un mismo servidor de PostgreSQL necesitan nombres distintos. | `support_app` |
| `APP_DB_PASSWORD` | Contraseña de ese usuario. Vacía, sale de `APP_SECRET` y cambia con él. El arranque la vuelve a poner cada vez: para cambiarla, cambia este valor (o `APP_SECRET`) y reinicia el API. Si la pones, de 32 caracteres o más y no `change-me` (en producción el arranque la rechaza), y sin caracteres que la preparación de contraseñas de SCRAM (SASLprep) cambia: espacios que no son el espacio común, letras de ancho completo, ligaduras o marcas invisibles. Letras, dígitos y signos ASCII sirven. | vacía |
| `DB_CONNECTION_LIMIT` | Conexiones a la base de datos que el API usa a la vez, como máximo. Un número entero desde 1. | `10` |
| `DB_POOL_TIMEOUT` | Segundos que una solicitud espera a que se libere una conexión antes de fallar con un 503 (ver «Base de datos»: una lectura no guardó nada; un cambio puede haber quedado guardado). Un número entero desde 1: con `0` esperaría sin fin. | `10` |
| `JWT_SECRET` | Firma las sesiones. Cadena larga y aleatoria, de 32 caracteres o más. | obligatoria |
| `JWT_EXPIRES_IN` | Cuánto dura una sesión antes de volver a ingresar: un número entero y `s`, `m`, `h` o `d` (segundos, minutos, horas o días), como `8h` o `7d`. | `12h` |
| `APP_SECRET` | Cifra las API keys de IA guardadas. Cadena larga y aleatoria, de 32 caracteres o más. Si la cambias, hay que ingresar las keys otra vez. | obligatoria |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_NAME` | Primer usuario, administrador y superadministrador. Se crea en el primer arranque; después, el arranque solo lo mira si ningún superadministrador puede ingresar (ver la tabla de [Antes de actualizar](#antes-de-actualizar)), y si ya tiene contraseña la conserva. | `admin`, obligatoria, `Administrador` |
| `MCP_USERNAME`, `MCP_NAME`, `MCP_PASSWORD` | Usuario para asistentes de IA por MCP, agente del [espacio predeterminado](#el-espacio-predeterminado). Deja `MCP_PASSWORD` vacía para no crearlo. Nadie puede crear en **Configuración > Usuarios** un usuario con este nombre ni con el de `ADMIN_USERNAME`: son del arranque. | `claude`, `Claude`, vacía |
| `WEB_PORT` | Puerto donde se publica la web. | `4300` |
| `LOGIN_RATE_LIMIT` | Ingresos fallidos por minuto desde una misma dirección IP; pasado ese número, se rechaza todo ingreso desde ella hasta que termine el minuto. Los ingresos correctos no cuentan. Con Docker Desktop, todos los equipos llegan desde una sola dirección y el límite es de toda la instalación (ver [Seguridad](#seguridad)). | `20` |
| `API_RATE_LIMIT` | Solicitudes por minuto a todo el API: de cada usuario, con su sesión; de cada dirección IP, las que llegan sin sesión (el ingreso entre ellas). Un token que el API ya no acepta (de antes de un cambio de contraseña, por ejemplo) cuenta aparte del de las sesiones vigentes. | `1000` |
| `EVENTS_MAX_STREAMS` | Flujos de la actualización en vivo que un usuario puede tener abiertos a la vez, entre todos sus navegadores: uno por pestaña. En una pestaña de más la aplicación funciona igual, pero muestra lo que hacen los demás solo cuando vuelve a cargar. | `10` |
| `NGINX_API_RATE_LIMIT` | Solicitudes por minuto al API desde una misma dirección IP, que cuenta el nginx de la web antes de pasarlas. Hasta la décima parte puede llegar de una vez. | `30000` |
| `NGINX_LOGIN_RATE_LIMIT` | Ingresos por minuto desde una misma dirección IP, correctos o no, que cuenta el nginx de la web. | `120` |
| `NGINX_MAX_CONNECTIONS` | Solicitudes en curso a la vez desde una misma dirección IP, entre ellas cada flujo de la actualización en vivo. | `500` |
| `AI_ALLOWED_HOSTS` | Servidores de la red interna a los que puede llamar el proveedor de IA compatible, separados por comas, cada uno con su puerto: `host.docker.internal:11434,192.168.1.20:8000`. Vacía (`AI_ALLOWED_HOSTS=`), ninguno. Ver [Inteligencia artificial](#inteligencia-artificial). | `host.docker.internal:11434` |
| `ALERT_USER_FAILURES`, `ALERT_ADDRESS_FAILURES` | Ingresos fallidos de un mismo usuario, o desde una misma dirección IP, que generan una [alerta](#alertas). Números enteros desde 1. | `10`, `10` |
| `ALERT_WINDOW_MINUTES` | Minutos en los que se cuentan, y los que pasan como mínimo entre dos alertas de un mismo usuario, dirección o entrada. Un número entero desde 1. | `15` |
| `ALERT_WEBHOOK_URL` | Dirección a la que se envía además cada alerta, con un POST (ver [Alertas](#alertas)). Completa, con `https://` o `http://` y sin usuario ni contraseña. | vacía: a ninguna |
| `ALERT_WEBHOOK_ALLOWED_HOSTS` | Servidores de la red interna a los que puede ir ese POST, como en `AI_ALLOWED_HOSTS`: `avisos.interna:8080`. | vacía: ninguno |
| `TRUST_PROXY_HOPS` | Proxies delante del API cuyo `X-Forwarded-For` se cree para saber la dirección de cada cliente. `1` es el nginx de la web; `2` si hay otro proxy delante (ver [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)). | `1` |
| `TZ` | Zona horaria. Define qué día es "hoy" para fechas, avisos y respaldos. | `America/Guayaquil` |
| `BACKUP_DIR` | Carpeta de la máquina que recibe los respaldos. | `./backups` |
| `BACKUP_KEEP_DAYS` | Días que se conserva un respaldo de la base de datos. | `14` |
| `BACKUP_INTERVAL_HOURS` | Horas entre respaldos mientras la máquina está encendida. | `6` |
| `BACKUP_AGE_RECIPIENT` | Clave pública de age con la que se [cifran los respaldos](#cifrar-los-respaldos). | vacía: sin cifrar |
| `IMPORT_DIR` | Carpeta de la máquina con los archivos que la consola ofrece para [importar como espacio](#importar-otra-instalación-como-espacio). El API solo la lee. | `./importar` |

El API revisa estos valores al arrancar. No inicia sin `JWT_SECRET` y `APP_SECRET`, ni, en producción
(Docker), mientras `JWT_SECRET`, `APP_SECRET`, `ADMIN_PASSWORD` o `MCP_PASSWORD` sigan en `change-me`,
o `JWT_SECRET` o `APP_SECRET` tengan menos de 32 caracteres. Tampoco inicia si `LOGIN_RATE_LIMIT` o
`API_RATE_LIMIT` no son un número entero desde 1, si `TRUST_PROXY_HOPS` no lo es desde 0, si
`JWT_EXPIRES_IN` no es un número entero con su unidad (`12h`; un número solo, como `3600`, no vale), o si
`MCP_USERNAME` y `ADMIN_USERNAME` son el mismo usuario (el del asistente es un agente y el inicial, un
superadministrador). Y antes de iniciar el API, el arranque del contenedor se detiene si `APP_DB_USER`
no sirve como nombre, si es `support`, o si nombra un usuario de PostgreSQL que no sirve para el API:
con SUPERUSER, BYPASSRLS, REPLICATION (lee por decodificación lógica todos los cambios de todas las
tablas), CREATEROLE o CREATEDB, dueño de la base, del esquema o de alguna tabla (o miembro del
usuario que lo es), miembro de un usuario con SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE o CREATEDB (con `SET ROLE`
tendría lo mismo), o miembro de `pg_read_all_data`, `pg_write_all_data`, `pg_maintain`,
`pg_read_server_files`, `pg_write_server_files` o `pg_execute_server_program`. También se detiene
si, ya aplicados, los permisos de ese usuario no son exactamente los del API (ver
[Base de datos](#base-de-datos)); si `DB_CONNECTION_LIMIT` o `DB_POOL_TIMEOUT` no son un número
entero desde 1 (lo comprueba antes de aplicar las migraciones); o si, en producción, la
contraseña del usuario (`APP_DB_PASSWORD`, o `APP_SECRET` cuando de él sale) sigue en `change-me` o
tiene menos de 32 caracteres. Lo dice una línea `[db-roles] ERROR: …` de `docker compose logs api`.

El API tampoco inicia si `EVENTS_MAX_STREAMS`, `ALERT_USER_FAILURES`, `ALERT_ADDRESS_FAILURES` o
`ALERT_WINDOW_MINUTES` no son un número entero desde 1, si algo de `AI_ALLOWED_HOSTS` o de
`ALERT_WEBHOOK_ALLOWED_HOSTS` no es un nombre o una dirección IP, con su puerto o sin él (no lleva
`http://` ni ruta), o si `ALERT_WEBHOOK_URL` no es una dirección completa. Y el contenedor de la web
no arranca si uno de los tres límites de nginx no es un número entero: lo dice
`docker compose logs web`. Sus valores alcanzan para unas 30 personas con varias pestañas cada una
detrás de una misma dirección, que es lo que pasa en una oficina o con Docker Desktop; para un
equipo más grande, súbelos.

Dos cosas más detienen al API, y las dos tienen que ver con [tener varios espacios](#espacios-y-superadmin):
más de un espacio con un usuario de PostgreSQL al que no alcanza la seguridad por filas (superusuario o
con BYPASSRLS), y archivos en la carpeta de adjuntos de un espacio que no está en la base de datos, lo
que pasa al restaurar un respaldo hecho antes de crear ese espacio.

Lo demás se configura desde la aplicación, en **Configuración**, que tiene una pestaña para cada
cosa: Usuarios, Roles, Responsables, Empresas, Tipos de soporte, Módulos, SLA (horas por prioridad),
Recordatorios, IA (el proveedor), Logo, [Auditoría](#auditoría) y Mi cuenta. Usuarios, Roles, SLA,
Recordatorios e IA son para los administradores y para quien tenga un
[rol propio del espacio](#usuarios-y-roles) con ese permiso; Logo y Auditoría, solo para los
administradores. Un agente no ve esas pestañas, y donde la aplicación habla de una de
ellas (la IA apagada, los recordatorios apagados) le dice que eso lo activa un administrador.
Eliminar una empresa, un responsable o un tipo de soporte pide confirmación antes de borrarlo.

Esa configuración es de todo el equipo, y cada [espacio](#espacios-y-superadmin) tiene la suya. Lo que
cada persona elige para su propia vista (las columnas de la lista de casos y si tiene los filtros a
la vista) no está ahí: se guarda con su usuario, así que no cambia lo que ven los demás.

### Base de datos

El API no se conecta a PostgreSQL como el dueño de las tablas, sino con un usuario propio que solo
puede leer y escribir filas. Cada vez que arranca su contenedor (`api/docker-entrypoint.sh`):

1. aplica las migraciones pendientes como `support`, el dueño de las tablas y superusuario de la base
   de datos de Docker, con `DIRECT_DATABASE_URL`, la URL que `docker-compose.yml` arma con
   `POSTGRES_PASSWORD`, `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT` (antes comprueba, sin conectarse,
   que esa URL y su pool sirven);
2. prepara el usuario del API, `support_app` (o el de `APP_DB_USER`): lo crea si falta, sin
   SUPERUSER, BYPASSRLS, REPLICATION, CREATEDB ni CREATEROLE, le pone su contraseña y le da
   exactamente lo que el API usa (leer, agregar, cambiar y borrar filas de las tablas, usar sus
   secuencias y llamar a las funciones que son para él). En la tabla de la auditoría solo puede leer y
   agregar. No es dueño de ninguna tabla, no puede vaciar una con TRUNCATE, ni crear tablas en el
   esquema de la aplicación ni esquemas en la base de datos, ni leer el historial de las migraciones
   (sí puede crear tablas temporales, como todo usuario de PostgreSQL: son de su conexión y
   desaparecen con ella). Si el usuario ya tenía más permisos, de un arranque anterior o puestos a
   mano, se los quita, también los privilegios por defecto que `support` le hubiera dado para las
   tablas que cree. También le quita a los demás usuarios del servidor el permiso de llamar a las
   funciones de la aplicación, que PostgreSQL da por defecto a todos. Las tablas que creen las
   migraciones futuras reciben los mismos permisos. Al final, conectado como ese usuario, comprueba
   que sus permisos son exactamente esos;
3. inicia el API, que se conecta solo como ese usuario.

Como esos pasos se repiten en cada arranque, una restauración o una migración nueva no necesitan
nada a mano. `docker compose logs api` cuenta lo que hizo el paso 2, sin contraseñas ni URLs:

```text
[db-roles] Rol «support_app»: ya existía, contraseña aplicada (derivada de APP_SECRET).
[db-roles] Tiempos límite de «support_app» en la base «support»: statement_timeout 30s, idle_in_transaction_session_timeout 60s.
[db-roles] Permisos aplicados en el esquema «public»: SELECT, INSERT, UPDATE y DELETE en … tablas, SELECT e INSERT en AuditLog (la auditoría) y en Alert (las alertas), USAGE en … secuencias y EXECUTE en … funciones; sin TRUNCATE, REFERENCES ni TRIGGER, y sin acceso a _prisma_migrations.
[db-roles] Verificado: la API se conecta como «support_app», sin SUPERUSER ni BYPASSRLS, sin ser dueño de nada y con exactamente esos permisos.
```

Si otro usuario de PostgreSQL tiene permisos sobre esas tablas, el log lo avisa en cada arranque con
una línea `[db-roles] AVISO: además de «support_app», «…» tiene permisos…`. Ese usuario lee o escribe
los datos sin pasar por el API. Puede ser a propósito (un usuario para informes; ver **Seguridad por
filas**, abajo), pero si es el que la instalación usaba antes (ver **Cambiar de usuario**, abajo) o el
de otra instalación, quítale los permisos.

Y con la primera consulta de `GET /api/health`, que Docker hace desde que el API arranca, el API
escribe `[HealthService] La API se conecta a la base de datos como «support_app», sin SUPERUSER ni
BYPASSRLS.` Si se conectara como un superusuario o como un usuario con BYPASSRLS, esa línea es un
aviso (`WARN`) que lo dice. Si algo falla, el API no se inicia y el log dice por qué: el error de
Prisma si fue una migración, una línea `[db-roles] ERROR: …` si fue su usuario o el pool de una URL,
o `[arranque] …` si faltan las URLs.

- **Contraseña.** Sin `APP_DB_PASSWORD`, la de `support_app` se deriva de `APP_SECRET`
  (HMAC-SHA256). El arranque la vuelve a poner cada vez: cambiar `APP_DB_PASSWORD` o `APP_SECRET` y
  reiniciar el API (`docker compose up -d api`) basta para cambiarla. A PostgreSQL solo llega un
  verificador SCRAM-SHA-256 que calcula el arranque, así que la contraseña no queda en sus
  sentencias ni en sus logs.
- **Seguridad por filas.** Las tablas con los datos del equipo, la de los usuarios y la de la
  auditoría tienen la seguridad por filas (RLS) de PostgreSQL, que ponen las migraciones: la base de
  datos solo le muestra al API las filas del espacio en el que trabaja cada solicitud, y solo le deja
  escribir en ese, aunque una consulta del API se equivoque. Tampoco le deja nombrar a un
  superadministrador: eso solo lo hace el arranque, o quien entra a la base de datos como `support`.
  `support` es superusuario y ve todo, así que los respaldos y un `psql` son como siempre. Otro
  usuario de PostgreSQL al que le diste permisos para leer las tablas (para informes, por ejemplo)
  recibe `permission denied for function app_space_id` hasta que, como `support`, le quites ese
  límite: `ALTER ROLE informes BYPASSRLS;`, con su nombre. No lo hagas con `support_app`: el arranque
  del API se detiene.
- **Tiempos límite.** Una consulta del API que tarda más de 30 segundos se corta, y una transacción
  que queda abierta sin actividad más de 60 segundos se cierra: una solicitud colgada devuelve su
  conexión en vez de retenerla. Una importación de una hoja tiene hasta 120 segundos por consulta,
  lo que puede durar entera. Valen solo para `support_app` y solo en esta base de datos: `support`,
  que migra y hace los respaldos, no los tiene.
- **Conexiones.** El API usa como máximo `DB_CONNECTION_LIMIT` conexiones (10), y una solicitud
  espera `DB_POOL_TIMEOUT` segundos (10) a que se libere una. 10 deja margen bajo las 100 que acepta
  PostgreSQL para las migraciones, los respaldos y un `psql`. Si no se libera ninguna a tiempo, o una
  consulta se pasa de su tiempo, la solicitud responde 503. Una consulta, o un cambio que se deshizo
  entero, dice «El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en
  unos momentos.». Un cambio que pudo quedar guardado, porque la falla llegó después, al leer lo que
  ya había guardado, dice «El sistema está ocupado y no pudo terminar la operación. Revisa si el
  cambio quedó guardado antes de intentarlo de nuevo.»: repetirlo sin revisar podría guardarlo dos
  veces.
- **Cambiar de usuario.** Si cambias `APP_DB_USER` (o el usuario de `DATABASE_URL`), el arranque
  prepara el nuevo, pero el anterior sigue existiendo con sus permisos sobre las tablas y sobre las
  que creen las migraciones futuras, y el log lo avisa. Para quitárselos, como el usuario dueño de las
  tablas (con Docker, `docker compose exec db psql -U support -d support`), con el nombre del usuario
  anterior en lugar de `usuario_anterior`:

  ```sql
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM usuario_anterior;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM usuario_anterior;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM usuario_anterior;
  REVOKE ALL ON SCHEMA public FROM usuario_anterior;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM usuario_anterior;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM usuario_anterior;
  ```

  Después puedes borrarlo con `DROP ROLE usuario_anterior;` si ninguna otra base de datos del
  servidor lo usa.
- **La URL del dueño.** El proceso del API no la tiene: el arranque le pasa solo la de su usuario, y
  le quita `APP_DB_PASSWORD`. Pero `docker exec` y `docker inspect` del contenedor `api` siguen
  mostrando `DIRECT_DATABASE_URL`, con la contraseña de `support`, porque es la configuración del
  contenedor: quien puede usar Docker en la máquina la puede leer, como puede leer `.env`.

<details>
<summary>Con un <code>docker-compose.yml</code> propio u otro servidor de PostgreSQL</summary>

Las variables que lee el arranque del API, si las defines tú (en un `docker-compose.yml` propio o en
un `docker-compose.override.yml`):

- `DIRECT_DATABASE_URL` es la conexión del dueño de las tablas, el que aplica las migraciones y
  prepara el usuario del API. Sin ella, el arranque usa `DATABASE_URL`.
- Sin `DATABASE_URL`, el arranque prepara el usuario de `APP_DB_USER`, como en la instalación con
  Docker. Un usuario de PostgreSQL es de todo el servidor, no de una base de datos: dos
  instalaciones sobre un mismo servidor necesitan `APP_DB_USER` distintos. Con el mismo, cada
  arranque de una cambia la contraseña de la otra, que deja de conectarse, y cada una podría leer
  los datos de la otra. La URL del API sale de `DIRECT_DATABASE_URL`, con ese usuario y su
  contraseña, y lleva de ella solo el esquema, el pool y cómo llegar al servidor (`host`,
  `sslmode`, `sslcert`, `sslaccept`, los tiempos de conexión…). No lleva el certificado de cliente
  del dueño (`sslidentity`, `sslpassword`) ni sus `options`, que pasarían por encima de los tiempos
  límite del API; el log avisa de los que deja. Si el API necesita los suyos, dale su URL en
  `DATABASE_URL`.
- Con `DATABASE_URL`, su usuario es el del API. Si no existe, el arranque lo crea con la contraseña
  de la URL; en cada arranque le da sus permisos y sus tiempos límite, pero nunca cambia la
  contraseña de un usuario que ya existe. Si después cambias la contraseña en la URL, el arranque se
  detiene y pide cambiarla también en PostgreSQL (`ALTER ROLE … PASSWORD`).
- Si `DATABASE_URL` tiene el mismo usuario dueño de las tablas, como en las instalaciones de antes
  del usuario propio del API, el arranque no prepara ningún usuario, el API se conecta como dueño y el
  log lo avisa en cada arranque. Solo les quita a los demás usuarios del servidor el permiso de llamar
  a las funciones de la aplicación, que un respaldo restaurado les devuelve. Tampoco cambia su
  `connection_limit` ni su `pool_timeout`, y si no son un número entero desde 1 pero Prisma los acepta
  (como `0`), solo lo avisa. Uno que ni siquiera es un número entero, como `diez`, con el que el API no
  podría conectarse, detiene el arranque antes de aplicar las migraciones, con una línea
  `[db-roles] ERROR: …`. Si también está `DIRECT_DATABASE_URL` (la de `docker-compose.yml`, con `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT`),
  sus `connection_limit` y `pool_timeout` tienen que ser un número entero desde 1, como sin
  `DATABASE_URL`. Para pasar al usuario propio, cambia el nombre de esa variable a
  `DIRECT_DATABASE_URL`.
- Si el servicio `api` lleva un `command:` propio, tiene que ser el arranque,
  `sh docker-entrypoint.sh`. Para aplicar las migraciones a mano, sin iniciar el API, es
  `sh docker-entrypoint.sh --migrate-only`, que funciona con `DIRECT_DATABASE_URL` o con
  `DATABASE_URL`. El CLI de Prisma, solo, exige las dos y se detiene con el error P1012.
- En un PostgreSQL administrado, donde el dueño de las tablas no es superusuario, el dueño necesita
  CREATEROLE para crear el usuario del API. Si no lo tiene, el arranque se detiene y lo explica:
  quien administra el servidor crea el usuario (`CREATE ROLE support_app LOGIN PASSWORD '…'`) y
  `DATABASE_URL` lo nombra, con esa contraseña. El arranque le da sus permisos, pero no puede fijar
  sus tiempos límite (el log lo avisa): los fija quien administra el servidor, una vez:

  ```sql
  ALTER ROLE support_app IN DATABASE support SET statement_timeout = '30s';
  ALTER ROLE support_app IN DATABASE support SET idle_in_transaction_session_timeout = '60s';
  ```

  con el nombre de tu base de datos en lugar de `support`, y el del usuario en lugar de
  `support_app`, entre comillas dobles si tiene mayúsculas (`"Soporte_App"`): sin ellas, PostgreSQL
  lo lee en minúsculas y nombra a otro usuario.
- A un dueño de las tablas que no es superusuario también lo alcanza la seguridad por filas: en un
  `psql` no ve las filas de los equipos, y `pg_dump` se detiene con `query would be affected by
  row-level security policy`. Haz los respaldos con un superusuario o con un usuario que tenga
  BYPASSRLS, que da quien administra el servidor (`ALTER ROLE … BYPASSRLS`). Para cambiar a mano un
  usuario, como en [Usuarios y roles](#usuarios-y-roles), basta con correr antes, en la misma sesión,
  `SET app.console = 'on';`. Las migraciones y el arranque no necesitan nada.

</details>

### Personalizar

- **Logo.** En **Configuración > Logo** sube el logo de tu empresa (PNG, JPG, WebP o SVG). Se
  guarda reducido y se usa en el menú, en la pantalla de ingreso y como icono de la pestaña del
  navegador. Va en la base de datos, así que entra en los respaldos. Con varios
  [espacios](#espacios-y-superadmin), cada uno tiene el suyo, y la pantalla de ingreso muestra el icono de la
  aplicación.
- **Empresas.** En **Configuración > Empresas** está el catálogo de tus clientes: cada caso es de
  una de ellas. También se puede crear una empresa en el momento de registrar un caso, desde su
  mismo selector.
- **Responsables.** En **Configuración > Responsables** agrega a quienes atienden los casos. Basta el
  nombre. Si un responsable es una persona que entra al sistema, activa **Usuario del sistema** en su fila y
  elige su usuario: tendrá **Mis casos** en la lista y un aviso en la campana cuando otra persona le asigne
  un caso (ver [Cómo funciona un caso](#cómo-funciona-un-caso)).
- **Tipos de soporte.** En **Configuración > Tipos de soporte** define las etiquetas con las que
  clasificas los casos ("Falla del sistema", "Capacitación"…), cada una con su color.
- **Módulos.** El catálogo inicial es un ejemplo para un software de gestión. Cámbialo por los
  módulos o áreas de tu producto en **Configuración > Módulos**. Dos módulos del mismo lugar (los
  principales, o los submódulos de un módulo) no pueden llamarse igual, sin contar mayúsculas,
  tildes ni espacios; dos submódulos de módulos distintos sí ("Ventas > Facturas" y "Compras >
  Facturas").
- **Columnas de la lista de casos.** El botón **Columnas** de la lista deja marcar cuáles ver y
  volver a las iniciales con **Restablecer**. Es una preferencia de cada usuario, no del equipo.
- **Guía de estilo de los mensajes a clientes.** La IA redacta siguiendo
  `api/assets/estilo-respuestas.md`. Para usar la guía de tu equipo sin tocar la del proyecto, crea
  junto a ella `api/assets/estilo-respuestas.local.md`: si existe, se usa esa. Git la ignora. Con
  Docker, vuelve a construir la imagen después de cambiarla (`docker compose up -d --build api`). Con
  varios [espacios](#espacios-y-superadmin), esa guía vale solo en el predeterminado, y los demás usan la
  general: un equipo no les escribe a sus clientes como otro.
- **Reglas para asistentes.** `mcp/GUIA.md` dice a los asistentes cómo registrar y cerrar casos, y
  `skills/soporte-casos/SKILL.md`, cuándo usar las herramientas.

## Respaldos

El servicio `backup` copia los datos a la carpeta `backups/` del proyecto, fuera de los volúmenes de
Docker:

- `soporte-AAAA-MM-DD.dump`: la base de datos entera, con todos los
  [espacios](#espacios-y-superadmin), un archivo por día. Se vuelve a escribir cada 6 horas, así que el
  de hoy tiene el estado del último respaldo del día.
- `adjuntos/1/`: copia de todos los adjuntos. Solo se copian los nuevos. Un adjunto eliminado en la
  aplicación se conserva aquí. Los archivos que todavía se están subiendo (la carpeta `.incoming` del
  volumen) no se copian, ni los de una exportación o una importación en curso (`.exports` e `.imports`). La
  carpeta lleva el número del espacio, como la carpeta donde el API guarda los adjuntos dentro del volumen:
  el 1 es el de toda instalación, y cada espacio que se cree tiene la suya.
- Las copias sueltas en `adjuntos/`, sin carpeta, son las que hacían los respaldos de las versiones
  anteriores. Se conservan, porque son las que usa la versión anterior si vuelves a ella (ver
  [Restaurar un respaldo anterior a una actualización](#restaurar-un-respaldo-anterior-a-una-actualización)),
  y cada una aparece también en `adjuntos/1/` sin ocupar el doble de disco: es el mismo archivo con
  dos nombres (un enlace duro). Si la carpeta de respaldos no admite enlaces, como algunas carpetas
  de red, se copian, y el log lo avisa con una línea "AVISO". Si el volumen tiene en su carpeta `1/`
  otro archivo distinto con el mismo nombre, `adjuntos/1/` guarda ese, el que usa la aplicación.

Hace un respaldo cada vez que arranca (si la máquina estuvo apagada, se pone al día al encender) y
borra los de más de 14 días, siempre después de guardar uno nuevo. El respaldo de la base de datos
guarda las tablas y sus datos, sin dueños ni permisos (`pg_dump --no-owner --no-privileges`): al
restaurarlo, el arranque del API vuelve a dar los permisos a su usuario.

Al arrancar, el servicio espera a que el API responda antes de su primer respaldo: el API aplica las
migraciones al arrancar, y un respaldo hecho al mismo tiempo las frenaría. Mientras espera, el log lo
dice cada 10 minutos. `backup.sh once` no espera.

```bash
docker compose logs backup                      # una línea "Respaldo listo" por cada respaldo
docker compose run --rm backup backup.sh once   # hacer uno ahora
```

> [!IMPORTANT]
> `backups/` está en el mismo disco que la aplicación: protege de un borrado o de un error, no de un
> disco dañado. Para eso, apunta `BACKUP_DIR` a una carpeta que se sincronice a otro lugar (OneDrive,
> Google Drive, un disco de red) y ejecuta `docker compose up -d backup`. Si los respaldos salen de la
> máquina, [cífralos](#cifrar-los-respaldos).

El archivo `.env` no está en los respaldos. Guarda una copia en otro lugar: sin el `APP_SECRET` con el
que se guardaron, las API keys de IA no se pueden leer.

Un respaldo es siempre de la instalación entera. Para guardar un solo espacio, o llevarlo a otra
instalación, está [Exportar un espacio](#exportar-un-espacio).

### Cifrar los respaldos

Sin cifrar, quien llegue a la carpeta de los respaldos lee todos los datos, y el log lo recuerda en cada
uno con una línea "AVISO". Para cifrarlos se usa un par de claves de [age](https://age-encryption.org/): la
pública va en `.env`, y el servicio cifra con ella el respaldo de la base de datos y cada adjunto antes de
escribirlos en la carpeta. La privada es la única que los abre, y no debe estar en esta máquina: así, quien
se lleve los respaldos no puede leerlos. Los datos con los que trabaja la aplicación siguen sin cifrar en
los volúmenes de Docker.

> [!WARNING]
> Sin la clave privada nadie puede abrir esos respaldos, tampoco tú, y no hay forma de recuperarla.

1. Crea las claves. El comando las muestra en la pantalla y no las guarda en ningún archivo:

   ```bash
   docker compose run --rm --no-deps backup age-keygen -pq
   ```

   ```text
   # created: 2026-01-31T10:00:00-05:00
   # public key: age1pq1…
   AGE-SECRET-KEY-PQ-1…
   ```

   La pública tiene unos 2 000 caracteres, en una sola línea. Con `-pq` las claves resisten también a un
   computador cuántico, que es lo que age recomienda. Una clave corta de las de antes (62 caracteres)
   funciona igual, con un aviso de age en el log de cada respaldo.

2. Guarda la línea `AGE-SECRET-KEY-PQ-1…` en dos lugares fuera de esta máquina, por ejemplo en el gestor de
   contraseñas del equipo y en un papel bajo llave. No la pongas en `.env`, ni en la misma nube que los
   respaldos.

3. Pon la pública, entera y desde `age1`, en `.env`:

   ```text
   BACKUP_AGE_RECIPIENT=age1pq1…
   ```

   y vuelve a crear el servicio, que hace un respaldo al encenderse:

   ```bash
   docker compose up -d backup
   docker compose logs backup
   ```

   La línea "Respaldo listo" nombra ahora un archivo que termina en `.dump.age`. Los adjuntos nuevos
   también llevan `.age` al final.

4. Lo que la carpeta ya tenía sigue sin cifrar, y cada respaldo dice en el log cuántos archivos son. Este
   comando los reemplaza: cifra los `.dump` (también los `antes-de-actualizar-*`) y los adjuntos, y borra
   cada original cuando su copia cifrada está completa.

   ```bash
   docker compose run --rm backup backup.sh encrypt
   ```

   No toca los demás archivos de la carpeta, como un CSV de la [auditoría](#auditoría). Si la carpeta se
   sincroniza con otro lugar, borra también de ahí las copias anteriores.

5. Comprueba que la clave que guardaste los abre. Descifra el respaldo de hoy como en
   [Si los respaldos están cifrados](#si-los-respaldos-están-cifrados) y borra después la carpeta
   `descifrado/`. No cambia nada en la aplicación.

Si el valor de `BACKUP_AGE_RECIPIENT` no es una clave pública, el servicio no hace ningún respaldo, ni
cifrado ni sin cifrar: el log lo dice con una línea "ERROR", y los que ya había se conservan. Si quitas la
variable, los siguientes van sin cifrar, y para abrir los anteriores sigue haciendo falta la clave.

Cada archivo `.age` se abre también sin esta aplicación, en cualquier máquina que tenga age (1.3 o
posterior) y la clave privada en un archivo:

```bash
age -d -i clave.txt -o soporte-2026-01-31.dump soporte-2026-01-31.dump.age
```

#### Cambiar de clave

Crea otras claves y cambia `BACKUP_AGE_RECIPIENT` como en los pasos 1 a 3. Los respaldos de la base de datos
van desde entonces con la nueva. Los adjuntos que ya estaban en la carpeta siguen con la anterior, porque
cada uno se copia una sola vez, y el log lo recuerda en cada respaldo: conserva la clave privada anterior
mientras los necesites. La carpeta guarda en `.clave-publica` la clave pública que se usa ahora.

Si la perdiste, si alguien más la tiene, o si prefieres una sola, cambia el nombre de la carpeta de los
adjuntos: el siguiente respaldo copia otra vez, con la clave nueva, todos los que tiene la aplicación. Si
cambiaste `BACKUP_DIR`, escribe esa carpeta en lugar de `backups` en el comando `mv`.

```bash
docker compose stop backup
mv backups/adjuntos backups/adjuntos-anteriores
docker compose up -d backup
```

En Linux, la carpeta la escribió el contenedor y `mv` necesita `sudo`. En `adjuntos-anteriores/` quedan
además los adjuntos que se eliminaron en la aplicación y las copias sueltas de la versión anterior. Bórrala
cuando ya no los necesites.

### Restaurar

Restaurar devuelve la instalación entera, con todos sus espacios, al día del respaldo: reemplaza todo lo
que hay en la base de datos. Si puedes llegar a necesitar lo de hoy, haz antes un respaldo y una copia suya
con otro nombre, como en el paso 2 de [Actualizar](#actualizar).

Si cambiaste `BACKUP_DIR`, escribe esa carpeta en lugar de `./backups` en los comandos que la nombran.
`/backups`, sin el punto, es la misma carpeta dentro del contenedor, y no cambia.

Si los archivos terminan en `.age`, empieza por
[Si los respaldos están cifrados](#si-los-respaldos-están-cifrados). Si es en una máquina nueva, por
[En otra máquina](#en-otra-máquina).

```bash
# 1. Detener el API para que nadie escriba mientras tanto, y los respaldos para que no guarden la base
#    de datos a medio restaurar
docker compose stop api backup

# 2. Base de datos (cambia la fecha por la del respaldo que quieres)
docker compose run --rm backup pg_restore --dbname=support --clean --if-exists --no-owner --no-privileges /backups/soporte-2026-01-31.dump
docker compose run --rm backup psql -c 'ANALYZE'

# 3. Adjuntos: la carpeta del espacio, con su número
docker compose cp ./backups/adjuntos/1 api:/data/uploads/
docker compose run --rm --no-deps -u root api chown -R node:node /data/uploads

# 4. Encender de nuevo
docker compose up -d

# 5. Comprobar: el API "healthy", y en su log los permisos que le dio el arranque
docker compose ps api
docker compose logs --since 10m api
```

Estos pasos son para un respaldo hecho con la versión de la aplicación que está instalada. Si
actualizaste después de ese respaldo, sigue los de la sección siguiente.

La [auditoría](#auditoría) también vuelve a ser la del respaldo: se pierde lo que guardó desde ese
día hasta hoy. Si lo necesitas, [expórtala antes](#auditoría) a un archivo CSV.

El paso 3 copia solo `adjuntos/1/`: ahí están todos los adjuntos, también los de las versiones
anteriores, enlazados desde las copias sueltas de `adjuntos/` (ver [Respaldos](#respaldos)). Si
`backups/adjuntos/` todavía no tiene la carpeta `1/` (ningún respaldo se hizo con esta versión),
copia `./backups/adjuntos/.` en su lugar: el API pasa a `/data/uploads/1/` los adjuntos que
encuentre sueltos al arrancar.

Si la instalación tiene [varios espacios](#espacios-y-superadmin), repite el paso 3 con la carpeta de cada uno.
Un respaldo hecho antes de crear un espacio no lo trae, y el API no arranca mientras el volumen tenga
archivos suyos: su log dice los números de esas carpetas. Para que ese espacio vuelva, restaura un respaldo que
lo traiga. Para seguir sin él, borra la suya (aquí, la 3), que **no se puede deshacer**:

```bash
docker compose stop api
docker compose run --rm --no-deps -u root api rm -r /data/uploads/3
docker compose up -d
```

En el paso 2, `ANALYZE` calcula las estadísticas con las que PostgreSQL decide cómo leer las tablas,
que un respaldo no trae. Sin ellas, la lista de una instalación con miles de casos puede no responder
hasta que el servidor las calcule por su cuenta, alrededor de un minuto después.

`--no-privileges` hace que `pg_restore` no intente aplicar los permisos que traiga el respaldo (uno
hecho a mano con `pg_dump`, sin esa opción, los trae): nombran al usuario del API, que el servidor
donde restauras puede no tener todavía, y entonces la restauración termina con errores. Los
permisos los da el arranque del paso 4, sin nada a mano.

En el paso 5, `docker compose ps api` dice "healthy" cuando el API ya responde, unos segundos
después del paso 4; repítelo hasta entonces. En el log de los últimos minutos están las líneas
`[db-roles]` de ese arranque, con `Permisos aplicados en el esquema «public»: …`, y más abajo
`[HealthService] La API se conecta a la base de datos como «support_app», sin SUPERUSER ni
BYPASSRLS.` (ver [Base de datos](#base-de-datos)). Si el API no queda "healthy", ese mismo log dice
por qué.

En Windows, ejecuta los comandos de restauración en PowerShell. Git Bash convierte las rutas que
empiezan con `/` (`/backups/...`, `/data/uploads`) en rutas de Windows, y el contenedor no las
encuentra.

#### Si los respaldos están cifrados

Antes del paso 1, descífralos en una carpeta aparte (cambia la fecha por la del respaldo que quieres):

```bash
docker compose run --rm --no-deps -v "$PWD/descifrado:/descifrado" backup backup.sh decrypt soporte-2026-01-31.dump.age
```

El comando pide la clave privada: pega la línea `AGE-SECRET-KEY-…` y pulsa Enter. No se ve al pegarla ni
queda guardada en la máquina. Si la tienes en un archivo, también la lee de ahí:
`cat clave.txt | docker compose run --rm -T …`, con el resto igual. Si la clave no es la de ese respaldo, o
el archivo está dañado, el comando lo dice y no deja nada.

En `descifrado/`, dentro de la carpeta del proyecto, quedan el respaldo `soporte-2026-01-31.dump` y todos
los adjuntos, con sus nombres de siempre. Sigue los pasos de arriba, con estos dos comandos en lugar de los
que leen `backups/`:

```bash
# 2. Base de datos
docker compose run --rm -v "$PWD/descifrado:/descifrado" backup pg_restore --dbname=support --clean --if-exists --no-owner --no-privileges /descifrado/soporte-2026-01-31.dump

# 3. Adjuntos
docker compose cp ./descifrado/adjuntos/1 api:/data/uploads/
```

Al terminar, borra la carpeta, donde todo está sin cifrar: `rm -r descifrado` (en Linux, con `sudo`,
porque la escribió el contenedor).

Si algunos adjuntos son de antes de [cambiar de clave](#cambiar-de-clave), el comando dice cuáles no se
abrieron: repítelo con las dos claves, separadas por un espacio.

#### En otra máquina

1. Sigue [Instalación con Docker](#instalación-con-docker) hasta el paso 3, con la versión que hizo los
   respaldos y, si lo guardaste, el mismo `.env`. Con otro `APP_SECRET`, las API keys de IA que trae el
   respaldo no se pueden leer, y se ingresan otra vez en **Configuración > IA**. Los demás valores pueden
   ser nuevos: los usuarios y sus contraseñas son los del respaldo. Si los respaldos van cifrados, pon
   también `BACKUP_AGE_RECIPIENT`, o los siguientes irían sin cifrar: la clave pública que se usaba está en
   el archivo `.clave-publica` de la carpeta de los respaldos.
2. Levanta la aplicación sin el servicio de respaldos. Al encenderse, escribiría un respaldo de la
   instalación vacía sobre el que tenga la fecha de hoy, y borraría los de más de 14 días.

   ```bash
   docker compose up -d --build db api web
   ```

3. Pon la carpeta de los respaldos en `backups/`, dentro de la del proyecto, o en la de `BACKUP_DIR`, y
   sigue los pasos de arriba. El paso 4 enciende también los respaldos.

### Restaurar un respaldo anterior a una actualización

Un respaldo guarda la base de datos con las tablas de la versión que lo escribió. Si una
actualización posterior las cambió, los pasos de arriba no sirven para ese respaldo:
`pg_restore --clean` solo quita lo que el respaldo conoce, tropieza con las tablas nuevas y deja la
base de datos a medio restaurar. Para volver a como estaba todo antes de actualizar hay que regresar
también al código de esa versión, y restaurar sobre una base de datos vacía. Se pierde lo que se registró
desde ese respaldo, también la auditoría: si la necesitas, [expórtala](#auditoría) antes de empezar.

> [!WARNING]
> Un respaldo de la 1.0.0 tiene un solo equipo. Si la instalación ya tiene [varios
> espacios](#espacios-y-superadmin), no lo restaures sobre ella: borra a todos los demás, y el API no arranca
> al ver sus adjuntos sin su espacio. Para traer solo lo de ese equipo, [impórtalo como un
> espacio](#importar-otra-instalación-como-espacio). Si lo que quieres es volver a la 1.0.0, antes
> [exporta](#exportar-un-espacio) los demás espacios: esa versión no los tiene.

En Windows, también estos comandos van en PowerShell y no en Git Bash, por lo que dice el último párrafo de
[Restaurar](#restaurar). Si cambiaste `BACKUP_DIR`, escribe esa carpeta en lugar de `./backups` en el paso 4.

```bash
# 1. Detener el API, y los respaldos para que no guarden la base de datos a medio restaurar
docker compose stop api backup

# 2. Volver al código de antes de actualizar (cambia v1.0.0 por la versión que anotaste)
git checkout v1.0.0

# 3. Vaciar la base de datos y restaurar el respaldo en ella (cambia la fecha y la hora por las de tu copia)
docker compose run --rm backup psql -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
docker compose run --rm backup pg_restore --dbname=support --no-owner --no-privileges /backups/antes-de-actualizar-2026-01-31-0900.dump

# 4. Adjuntos
docker compose cp ./backups/adjuntos/. api:/data/uploads/
docker compose run --rm --no-deps -u root api chown -R node:node /data/uploads

# 5. Construir esa versión de cero, como al actualizar, y encender todo
docker compose build --pull --no-cache
docker compose up -d
```

- Si no anotaste la versión, `git reflog` muestra en cuál estaba el código antes de actualizar.
- Si `git checkout` se detiene porque cambiaste un archivo del proyecto, guarda tus cambios con `git stash` y
  recupéralos con `git stash pop`, como al [actualizar](#actualizar).
- Para actualizar de nuevo más adelante, sigue otra vez los pasos de [Actualizar](#actualizar).
- Lo mismo sirve con un `soporte-AAAA-MM-DD.dump` de un día anterior a la actualización.
- Si el respaldo está cifrado (termina en `.age`), descífralo antes del paso 2, como en
  [Si los respaldos están cifrados](#si-los-respaldos-están-cifrados): una versión anterior a los respaldos
  cifrados, como la 1.0.0, no sabe abrirlo, y los que haga irán otra vez sin cifrar. Después, en el paso 3, el
  segundo comando lleva `-v "$PWD/descifrado:/descifrado"` antes de `backup` y el archivo de
  `/descifrado/`, y el paso 4 copia `./descifrado/adjuntos/.`.
- Para recuperar los datos de un respaldo viejo sin dejar la versión nueva, en una instalación de un solo
  espacio, omite los comandos del paso 2 y del 5, y enciende todo con `docker compose up -d`. Al arrancar, el
  API aplica otra vez las migraciones a lo restaurado y le da otra vez los permisos a su usuario. El
  paso 4 deja sueltas en el volumen las copias de la versión anterior; el API las pasa a la carpeta `1/` al
  arrancar, y borra las que ya estaban ahí con los mismos bytes. Si alguna no se puede pasar porque en `1/`
  hay otro archivo distinto con su nombre, la deja donde está y lo dice en su log.
- El paso 4 de una vuelta a la versión anterior lleva al volumen también la carpeta `adjuntos/1/`:
  esa versión no la usa, y lee las copias sueltas, que el respaldo conserva para esto. Lo que se
  adjuntó después de actualizar no vuelve, como el resto de lo creado después.
- Si la instalación llegó a tener varios espacios, las carpetas de los demás siguen en el volumen. La 1.0.0 no
  las mira, pero al actualizar otra vez el API no arranca hasta que las borres, como dice
  [Restaurar](#restaurar).
- Después del paso 3, el usuario del API no tiene acceso a nada (el esquema vacío no tiene
  permisos): el arranque del paso 5 se lo devuelve, sin nada a mano. Compruébalo como en el paso 5
  de [Restaurar](#restaurar). Una versión de antes del usuario propio del API, como la v1.0.0, no
  escribe líneas `[db-roles]`: con ella basta que el API quede "healthy".

## Inteligencia artificial

La IA es opcional y usa tu propia cuenta con el proveedor. En **Configuración > IA**:

1. Elige el proveedor: Anthropic (Claude), OpenAI, Google Gemini o un servidor compatible con la API
   de OpenAI (OpenRouter, Groq, Ollama…).
2. Pega la API key y pulsa **Cargar modelos**: la lista sale del proveedor con esa key.
3. Elige un modelo y pulsa **Guardar y probar**. La prueba envía una imagen de un color y confirma
   que el modelo la lee; hace falta un modelo que lea imágenes para crear casos desde capturas.
4. **Guardar y activar** deja ese proveedor en uso. Solo uno está activo a la vez.

Qué hace:

- **Nuevo con IA.** Una foto, una captura o un texto pegado se convierte en un borrador de caso
  (empresa, descripción, módulo, prioridad, tiempo estimado). Una persona lo revisa antes de guardar.
  La empresa que la IA lee se busca en tu catálogo; si no está, el borrador ofrece crearla.
- **Respuesta para el cliente.** Al resolver un caso, redacta el mensaje para quien pidió el soporte
  a partir del caso y sus observaciones. Se puede editar, volver a generar y copiar con un botón.

Sobre las API keys y la privacidad:

- La key se guarda cifrada en la base de datos (AES-256-GCM con `APP_SECRET`) y nunca vuelve al
  navegador. Queda ligada a su espacio: copiada en la base de datos al de otro equipo, no se puede leer.
- Una key guardada solo se envía al servidor con el que se guardó. En un servidor compatible queda
  ligada a su URL: si cambias la URL, hay que escribir la key de nuevo.
- Las imágenes y los textos de "Nuevo con IA", y los datos del caso al redactar una respuesta, se
  envían al proveedor elegido. No envíes contraseñas ni información que no deba salir de tu empresa.
  Con un servidor local como Ollama, nada sale de tu red.

Con Ollama en la misma máquina y la aplicación en Docker, la URL del servidor es
`http://host.docker.internal:11434/v1`.

El API no llama a cualquier dirección que se escriba ahí: rechaza las de la propia máquina, las de
los demás contenedores y las de la red interna, para que quien configura la IA de un equipo no
llegue por ella a lo que solo el servidor alcanza. Los proveedores de internet no necesitan nada. Un
servidor propio tiene que estar en `AI_ALLOWED_HOSTS`, en `.env`, con su nombre o su dirección IP
tal como va en la URL, y su puerto:

```dotenv
AI_ALLOWED_HOSTS=host.docker.internal:11434,192.168.1.20:8000
```

El cambio vale al volver a crear el contenedor (`docker compose up -d`). Sin la variable, Docker
Compose deja pasar el Ollama de esta misma máquina; si la defines, inclúyelo si lo usas. En
desarrollo, sin Docker, no pasa ninguno hasta que la definas en `api/.env` (`localhost:11434` para
ese Ollama).

## Asistentes de IA: MCP y skills

Un asistente de IA puede trabajar con tus casos conversando: le envías la captura que mandó un
cliente y registra el caso; le dices "el caso SOP-00042 ya está" y lo cierra y te devuelve el mensaje
para el cliente. Para eso el proyecto trae dos piezas:

- **`mcp/`: el servidor [MCP](https://modelcontextprotocol.io).** Le da al asistente las herramientas
  para buscar, registrar, actualizar, archivar y cerrar casos, y para agregar empresas,
  responsables, módulos y tipos de soporte a los catálogos. Usa el mismo API que la web.
- **`skills/`: la skill `soporte-casos`.** Le enseña al asistente cuándo usar esas herramientas. Es
  opcional pero recomendable.

Cómo se comporta el asistente:

- Entra solo, con el usuario asistente (`MCP_USERNAME` y `MCP_PASSWORD` de `.env`). El API crea ese
  usuario al arrancar. Todo lo que hace queda en el historial de cada caso con ese nombre.
- Ese usuario es un agente (ver [Usuarios y roles](#usuarios-y-roles)): trabaja los casos y agrega
  entradas a los catálogos, pero no administra usuarios ni cambia el SLA, los recordatorios, la IA o
  el logo. Nadie puede darle otro rol.
- No tiene herramienta para eliminar casos. Sí puede archivar uno, o desarchivarlo, cuando se lo
  pides. Sus búsquedas dejan fuera los casos archivados, salvo que le pidas verlos, y encuentran
  también los casos de una empresa, un responsable o un tipo de soporte inactivo.
- Si le nombras una empresa, un responsable, un módulo o un tipo de soporte que no existe, no lo
  crea ni elige otro por su cuenta: te pregunta si lo agrega (`crear_empresa`, `crear_responsable`,
  `crear_modulo`, `crear_tipo_soporte`), si usa uno de los existentes o si deja el caso sin ese
  dato. Con una empresa te muestra además las que tienen un nombre parecido, para no registrar dos
  veces al mismo cliente.
- Los tipos de soporte de un caso los decides tú: el asistente puede proponerlos, y solo usa los del
  catálogo.
- Un caso puede tener varios responsables: el asistente los recibe y los devuelve como una lista
  (`responsables`), igual que los tipos de soporte (`tipos_soporte`). Si le nombras uno solo,
  también lo entiende.
- Entiende *"mis casos"*: los de tu responsable, solo o con otros (`buscar_casos` con `mios`), y *"mis casos
  pendientes"*, los tuyos en estado Pendiente. Sabe qué responsable eres si el servidor MCP ingresa con tu
  usuario y ese usuario es el de un responsable, o si lo nombra `SUPPORT_RESPONSIBLE` en su configuración. El
  usuario asistente nunca es el de un responsable: con él, pon el tuyo en esa variable. Si no lo sabe, te
  pregunta qué responsable eres y busca por ese nombre. El usuario de un responsable se elige solo en la web,
  en **Configuración > Responsables**.
- Ve el contenido de los adjuntos de un caso (`ver_adjuntos`): las capturas como imágenes, hasta
  cinco por vez y de hasta 5 MB cada una, y los archivos de texto como texto. Los PDF y los demás
  tipos solo los lista.
- Adjunta a un caso archivos del disco de la máquina donde corre (`adjuntar_archivos`, o
  `imagenes` al registrar): solo imágenes PNG, JPG, WEBP o GIF, PDF y texto `.txt` de hasta 15 MB,
  con su ruta completa. Nunca un archivo oculto o de una carpeta oculta (`.env`, `.ssh`...), ni
  una ruta de red; un enlace o una unión de carpetas se juzga por el archivo al que lleva. Si se
  pide más de un archivo y uno no se puede, no adjunta ninguno y te dice por qué. Para limitarlo a
  ciertas carpetas, usa `SUPPORT_ATTACH_DIRS`.
- Antes de actuar lee las reglas del equipo con la herramienta `leer_guia`: `mcp/GUIA.md` (cómo
  registrar y cerrar un caso) y la guía de estilo de los mensajes a clientes. Editar esos archivos
  cambia el comportamiento de todos los asistentes, sin tocar código. Con varios espacios, la guía de
  estilo propia de tu equipo (`estilo-respuestas.local.md`) vale solo en el predeterminado, y los demás
  usan la general. También la usa un servidor MCP al que el sistema no deja ingresar, porque entonces no
  se sabe en qué espacio trabaja.

### 1. Preparar el servidor MCP

Si ya lo usabas y quieres pasar a la versión nueva, sigue
[Actualizar el servidor MCP](#actualizar-el-servidor-mcp). La primera vez hace falta
[Node.js 22](https://nodejs.org/) en la máquina donde corre el asistente, y la aplicación encendida.

```bash
cd mcp
npm ci
```

El servidor se configura con variables de entorno, todas opcionales:

| Variable | Para qué sirve | Por defecto |
| --- | --- | --- |
| `SUPPORT_API_URL` | Dirección del API. | `http://localhost:4300/api`, la instalación con Docker en la misma máquina |
| `SUPPORT_USERNAME`, `SUPPORT_PASSWORD` | Usuario asistente. | `MCP_USERNAME` y `MCP_PASSWORD` del `.env` del proyecto |
| `SUPPORT_ENV_FILE` | Archivo de donde leer ese usuario: el `.env` del proyecto, o el que descarga la consola para el asistente de [otro espacio](#un-asistente-por-espacio). | `../.env` |
| `SUPPORT_SPACE` | El espacio donde trabaja, en una instalación con [varios](#varios-espacios): su identificador, lo que va después de `/o/` en sus direcciones. | `MCP_SPACE` del archivo de `SUPPORT_ENV_FILE`; sin él, el único espacio donde está el usuario |
| `SUPPORT_RESPONSIBLE` | El nombre de tu responsable, como está en la lista, para *"mis casos"* cuando el usuario con el que ingresa el servidor no es el de ningún responsable, como el usuario asistente. Si lo es, vale ese. Es de cada persona: va en la configuración de tu servidor MCP, no en el archivo que descarga la consola, que es del espacio. | `MCP_RESPONSIBLE` del archivo de `SUPPORT_ENV_FILE`; sin él, ninguno, y el asistente te pregunta |
| `SUPPORT_ATTACH_DIRS` | Las únicas carpetas de donde el asistente puede adjuntar archivos, con sus subcarpetas. Rutas completas separadas por `;` en Windows y por `:` en Linux y macOS. | vacía: cualquier carpeta que no esté oculta |

En desarrollo, el API está en `http://localhost:3300/api`. Si la aplicación corre en otra máquina,
pon su dirección en `SUPPORT_API_URL` y el usuario asistente en `SUPPORT_USERNAME` y
`SUPPORT_PASSWORD`. Con un solo espacio no hay nada más que poner. Para que entienda *"mis casos"* con el
usuario asistente, agrega al `env` de tu servidor MCP el nombre de tu responsable, por ejemplo
`"SUPPORT_RESPONSIBLE": "Ana Ruiz"`.

Cuando el asistente nombra un caso por su código, el servidor lo busca por ese código
(`GET /api/tickets/by-code/SOP-00012`) y, si el API responde con otro caso, no hace nada y lo
dice. En cada solicitud, también al ingresar, se identifica con la cabecera
`X-Soporte-Client: mcp/2`: en una instalación con [varios espacios](#espacios-y-superadmin), el API no
atiende sin ella lo que el usuario asistente pida de un caso. Funciona también con el API de la v1.0.0,
que no tiene esa ruta: ahí lee el caso por el número de su código. Al revés, un servidor MCP de la
versión 1 sigue funcionando con este API, sin cambiar nada, mientras haya un solo espacio. Con dos deja
de servir, así que [actualízalo](#actualizar-el-servidor-mcp) [antes de crear el
segundo](#antes-de-crear-el-segundo).

El asistente puede tomar la ruta de un archivo de lo que lee, por ejemplo de un mensaje que le pides
registrar. Si quieres que solo adjunte lo que guardas para eso, define `SUPPORT_ATTACH_DIRS`, por
ejemplo `C:/Users/usuario/Documents/Soporte;C:/Users/usuario/Downloads` en Windows. Una carpeta
oculta no sirve, porque sus archivos se rechazan igual. Una carpeta de red (`//servidor/capturas`,
o una unidad de red como `Z:`) solo funciona si está en esa lista.

### 2. Conectar tu asistente

En todos los casos se registra el mismo comando: `node` con la ruta completa a `mcp/server.mjs`.
Cambia `/ruta/al/proyecto` por la carpeta donde clonaste el repositorio; en Windows escribe la ruta
con barras normales, por ejemplo `C:/proyectos/soporte/mcp/server.mjs`.

<details open>
<summary><strong>Claude Code</strong></summary>

Con un comando:

```bash
claude mcp add --transport stdio --env SUPPORT_API_URL=http://localhost:4300/api soporte -- node /ruta/al/proyecto/mcp/server.mjs
```

O en un archivo `.mcp.json` en la raíz de la carpeta donde trabajas:

```json
{
  "mcpServers": {
    "soporte": {
      "command": "node",
      "args": ["/ruta/al/proyecto/mcp/server.mjs"],
      "env": { "SUPPORT_API_URL": "http://localhost:4300/api" }
    }
  }
}
```

</details>

<details>
<summary><strong>Claude Desktop</strong></summary>

**Settings > Developer > Edit Config** abre `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`). Agrega el mismo
bloque `mcpServers` del ejemplo de Claude Code y reinicia la aplicación.

</details>

<details>
<summary><strong>Cursor</strong></summary>

Archivo `.cursor/mcp.json` del proyecto, o `~/.cursor/mcp.json` para todos tus proyectos, con el
mismo bloque `mcpServers` del ejemplo de Claude Code.

</details>

<details>
<summary><strong>VS Code (GitHub Copilot)</strong></summary>

Archivo `.vscode/mcp.json`. La clave es `servers`, no `mcpServers`:

```json
{
  "servers": {
    "soporte": {
      "type": "stdio",
      "command": "node",
      "args": ["/ruta/al/proyecto/mcp/server.mjs"],
      "env": { "SUPPORT_API_URL": "http://localhost:4300/api" }
    }
  }
}
```

También se puede agregar con el comando **MCP: Add Server** de la paleta, opción *Command (stdio)*.

</details>

<details>
<summary><strong>Codex (OpenAI)</strong></summary>

Con un comando:

```bash
codex mcp add soporte --env SUPPORT_API_URL=http://localhost:4300/api -- node /ruta/al/proyecto/mcp/server.mjs
```

O en `~/.codex/config.toml` (o `.codex/config.toml` del proyecto):

```toml
[mcp_servers.soporte]
command = "node"
args = ["/ruta/al/proyecto/mcp/server.mjs"]

[mcp_servers.soporte.env]
SUPPORT_API_URL = "http://localhost:4300/api"
```

</details>

<details>
<summary><strong>Gemini CLI</strong></summary>

Con un comando:

```bash
gemini mcp add -e SUPPORT_API_URL=http://localhost:4300/api soporte node /ruta/al/proyecto/mcp/server.mjs
```

O en `~/.gemini/settings.json` (o `.gemini/settings.json` del proyecto), con el mismo bloque
`mcpServers` del ejemplo de Claude Code.

</details>

Cualquier otro cliente MCP sirve igual: registra un servidor de tipo *stdio* con ese comando.

Para comprobar la conexión, pídele al asistente: *"¿qué casos de soporte están pendientes?"*. Si el servidor
sabe qué responsable eres, también *"¿cuáles son mis casos pendientes?"*.

#### Varios espacios

Cada servidor MCP trabaja en un solo [espacio](#espacios-y-superadmin). Quien atiende a dos equipos
registra dos, con nombres distintos, y cada uno lee el archivo que la consola descarga para el
[asistente de ese espacio](#un-asistente-por-espacio), donde están su usuario, su contraseña y su espacio:

```json
{
  "mcpServers": {
    "soporte-acme": {
      "command": "node",
      "args": ["/ruta/al/proyecto/mcp/server.mjs"],
      "env": { "SUPPORT_API_URL": "http://localhost:4300/api", "SUPPORT_ENV_FILE": "/ruta/privada/soporte-acme.env" }
    },
    "soporte-beta": {
      "command": "node",
      "args": ["/ruta/al/proyecto/mcp/server.mjs"],
      "env": { "SUPPORT_API_URL": "http://localhost:4300/api", "SUPPORT_ENV_FILE": "/ruta/privada/soporte-beta.env" }
    }
  }
}
```

- Los dos corren a la vez y por separado: ninguno ve los casos, los catálogos ni los códigos del otro.
  `listar_catalogos` le dice al asistente en qué espacio está, y la guía, que no copie nada de uno a otro.
- Con el usuario de una persona que está en varios espacios, pon el identificador de uno en
  `SUPPORT_SPACE`. Sin él, las herramientas no hacen nada: responden con los espacios que puede elegir.
- El usuario asistente del `.env` trabaja en su espacio sin nombrarlo, y la consola no lo pasa a otro: el
  asistente de otro espacio se crea en [**Consola > Asistentes**](#un-asistente-por-espacio).
- El usuario de una persona que está en un solo espacio tampoco necesita nombrarlo. Si la pasas a otro
  mientras su servidor está en marcha, las herramientas no hacen nada en ninguno de los dos y lo dicen:
  reinicia el servidor para que trabaje en el nuevo.
- Cada espacio tiene su lista de responsables: para *"mis casos"* con el usuario asistente, pon en el `env` de
  cada servidor su `SUPPORT_RESPONSIBLE`, con tu responsable en ese espacio. Con el usuario de una persona no
  hace falta, si en ese espacio es el usuario de un responsable.
- Si el usuario deja de estar en el espacio, o el espacio se suspende, las herramientas lo dicen y el
  servidor no pasa a otro. Uno que no lo nombra y arranca con su único espacio suspendido solo ve que el
  ingreso se rechaza, igual que con una contraseña equivocada.

### 3. Instalar la skill

Copia la carpeta `skills/soporte-casos` al lugar donde tu asistente busca sus skills. Todos usan el
mismo formato ([Agent Skills](https://agentskills.io)); solo cambia la carpeta:

| Asistente | Para ti, en todos tus proyectos | Solo en un proyecto |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| Codex (OpenAI) | `~/.agents/skills/` | `.agents/skills/` |
| Gemini CLI | `~/.gemini/skills/` | `.gemini/skills/` |
| Cursor | `~/.cursor/skills/` | `.cursor/skills/` |
| VS Code (GitHub Copilot) | `~/.copilot/skills/` | `.github/skills/` |

Codex, Gemini CLI, Cursor y VS Code leen además `.agents/skills/`, así que esa carpeta sirve para
varios a la vez.

Por ejemplo, para Claude Code:

```bash
mkdir -p ~/.claude/skills
cp -r skills/soporte-casos ~/.claude/skills/
```

En PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\soporte-casos "$HOME\.claude\skills\"
```

En la **aplicación de Claude** (escritorio y web) las skills se suben: comprime la carpeta
`soporte-casos` en un `.zip` y cárgalo en **Customize > Skills > + > Create skill > Upload a skill**.

Si tu asistente no usa skills, no pasa nada: el servidor MCP ya le indica que lea la guía antes de
registrar o cerrar un caso. La skill solo le ayuda a reconocer antes cuándo le estás hablando de
casos de soporte.

### Actualizar el servidor MCP

El servidor MCP es parte del proyecto y corre desde la carpeta donde lo clonaste, en la máquina de cada
persona que lo usa. Actualizar la instalación no actualiza esas copias. En cada una, con la versión que tiene
la instalación:

```bash
git fetch --tags
git checkout v2.0.0
cd mcp
npm ci
```

Si es la misma carpeta de la instalación, los dos primeros comandos ya están hechos. Si `git checkout` se
detiene y nombra `mcp/package-lock.json`, en Windows, lo cambió `npm` al instalar: ejecuta
`git restore mcp/package-lock.json` y repítelo. Si nombra `mcp/GUIA.md`, es porque la adaptaste: haz lo que dice
**El código** en [Actualizar](#actualizar).

Después, reinicia el asistente: sigue con el servidor anterior hasta que se cierra y se vuelve a abrir. Lo que
registraste en el asistente no cambia, ni su usuario. Si copiaste la skill,
[cópiala otra vez](#3-instalar-la-skill).

## Importar una hoja de cálculo

**Casos > Importar** acepta `.xlsx` o `.csv` con una fila de encabezados. Reconoce las columnas
Fecha, Hora, Empresa, Descripción, Estado, Prioridad, Módulo, Responsable, Tipo de soporte y
Observación (y las segundas columnas "Otro responsable" y "Otro tipo de soporte"); solo Empresa y
Descripción son obligatorias.

Para armar la hoja desde cero, el mismo diálogo tiene **Descargar plantilla**: un Excel con esas
columnas listas para llenar y con los valores de tu sistema, que evita los errores más comunes:

- La columna Fecha es de tipo fecha, así que el día y el mes no se confunden.
- La columna Hora es de tipo hora y es opcional. Al importar una hoja propia también se acepta
  escrita como texto ("14:35", "2:35 p. m.") o dentro de la celda de la fecha.
- Empresa, Estado, Prioridad, Módulo, Responsable y Tipo de soporte se eligen de listas
  desplegables con lo que está registrado y activo en el sistema al descargar la plantilla. La
  celda no acepta un valor que no esté en su lista.
- La hoja "Valores del sistema" muestra esas listas completas: empresas, estados, prioridades,
  módulos, responsables y tipos de soporte. Escribir en ella no registra nada: lo que falte se
  registra en **Configuración**, y después se descarga la plantilla otra vez.
- Para el caso con más de un responsable o más de un tipo de soporte hay una segunda columna de
  cada uno, "Otro responsable" y "Otro tipo de soporte". En una hoja propia también se pueden
  escribir varios en la misma celda, separados por coma o punto y coma, como los escribe la
  exportación.
- Cada encabezado tiene una nota con lo que va en la columna, y la hoja "Instrucciones" resume las
  reglas.

Cómo se importa:

- Primero muestra una vista previa: cuántos casos entran, cuántos ya existen, cuántas filas se
  rechazan y por qué, y las primeras filas.
- Un caso con la misma fecha, empresa y descripción que uno existente se omite, así que importar dos
  veces el mismo archivo no duplica.
- La empresa, los responsables, los tipos de soporte, el módulo y la prioridad de cada fila se buscan
  en el sistema por su nombre, sin distinguir mayúsculas ni tildes, también entre los inactivos. Un
  módulo se escribe con su nombre completo ("Ventas > Facturas") o solo con el suyo ("Facturas") si
  ningún otro se llama igual.
- El estado tiene que ser uno de los tres del sistema (Pendiente, Resuelto o Sin resolver), sin
  distinguir mayúsculas ni tildes. Una celda de Estado vacía deja el caso en Pendiente.
- Una fila que nombra algo que no existe se rechaza: no se importa. La vista previa dice qué fila
  de la hoja es y la razón ("La empresa «Acme» no existe", "El estado «Cerrado» no existe"), y
  lista los valores que no encontró: empresas, responsables, tipos de soporte, módulos,
  prioridades y estados. Las demás filas se importan con normalidad.
- La casilla **Crear las empresas, responsables y tipos de soporte que no existen** los agrega a
  sus catálogos y deja entrar esas filas; al marcarla, la vista previa se calcula de nuevo. Un tipo
  de soporte creado así queda en gris hasta que le pongas color en **Configuración**. Los módulos,
  las prioridades y los estados nunca se crean desde una hoja.
- Al terminar, un aviso dice cuántos casos se importaron y, si las hubo, cuántas filas se
  rechazaron y cuántas empresas, responsables y tipos de soporte se crearon.
- La importación es todo o nada: si algo falla a mitad de camino, no queda ningún caso ni ninguna
  entrada de catálogo de esa hoja, y se puede volver a importar tal cual.
- Una hoja admite hasta 20.000 filas. Con más, divídela en varias.
- El archivo puede pesar hasta 20 MB. Un `.xlsx` es un archivo comprimido, y su contenido, una vez
  descomprimido, puede ocupar hasta 50 MB: es lo que el API tiene que leer entero en memoria antes de
  contar las filas. 20.000 casos con descripción y observación de unos 1.000 caracteres cada una
  ocupan unos 47 MB. Uno más grande se rechaza con el tamaño que tiene, antes de abrirlo; divídelo en
  varios archivos.
- De una hoja se leen las primeras 256 columnas y, de cada celda, hasta 32.767 caracteres, los que admite
  Excel. Un `.xlsx` que necesita demasiada memoria, o más de 30 segundos para abrirse, se rechaza. Suele ser
  uno con formatos o celdas combinadas en columnas enteras: copia solo las filas de los casos en un libro
  nuevo.
- Una importación agrega como máximo 20.000 nombres a cada catálogo. Si son más, casi siempre es porque una
  columna no tiene lo que dice su encabezado.
- No se crean usuarios: la hoja nombra al responsable, y uno que se crea llega sin usuario del sistema,
  que se le pone después en **Configuración > Responsables**. Una celda de Responsable vacía, o con
  "Sin asignar", no le da ninguno al caso; un caso sin ninguno queda sin asignar.
- Los casos de una hoja no avisan en la campana a nadie, aunque su responsable tenga usuario: serían cientos
  de avisos de una vez.
- La fecha de registro de un caso importado es el momento de la importación. Si la fila trae
  prioridad, la fecha límite de su SLA se cuenta desde ahí.
- Si las fechas están escritas como texto, elige el orden (mes/día/año o día/mes/año) antes de
  importar.

## Exportar casos y reportes

**Casos > Exportar** descarga en Excel o en PDF los casos que cumplen los filtros activos. Los
archivados solo van si el filtro los incluye, y el PDF dice en su encabezado qué filtros tenía.
El Excel dice de cada caso si está archivado en su última columna, `Archivado` (`Sí` o `No`), y en
el PDF un caso archivado lleva `(archivado)` bajo su código. El Excel usa los nombres de columna
que entiende la importación, así que la hoja se puede volver a importar: los casos que ya existen
se omiten. La importación no lee la columna `Archivado`: un caso que entra por una hoja nunca entra
archivado.

El **Dashboard** descarga su propio reporte con los botones **Excel** y **PDF**. Cubre el periodo
que está en pantalla, con los casos archivados o sin ellos según la casilla **Incluir archivados**:

- **Excel** (`reporte-soporte-AAAA-MM-DD.xlsx`), para analizar:
  - `Resumen`: el periodo, cuándo se generó, y los totales e indicadores de la pantalla.
  - `Por mes`, `Por responsable`, `Por empresa` (todas, no solo las primeras), `Por módulo`,
    `Por prioridad` y `Por tipo de soporte`. Un caso con dos responsables, o con dos tipos de
    soporte, cuenta en cada uno.
  - `Datos`: una fila por caso (empresa, estado, responsables, prioridad, módulo, tipos de soporte,
    tiempos y fechas), como tabla de Excel con fechas y números de verdad. Es la hoja que se carga
    en una tabla dinámica o en Power BI.
- **PDF** (`reporte-soporte-AAAA-MM-DD.pdf`), para leer o imprimir: los indicadores y cada desglose
  con sus barras. De las empresas muestra las 15 con más casos y dice cuántas más hay.

Las exportaciones tienen un límite: el PDF de casos admite hasta 5.000, y el Excel de casos y el del
reporte, hasta 20.000. También lo tiene el texto de sus descripciones y observaciones. En un Excel, 40
millones de caracteres (unos 2.000 por caso si van 20.000). En un PDF, unos 3 millones de texto corriente
(unos 600 por caso si van 5.000), porque también cuentan los espacios, los signos y los saltos de línea. Con
más, el archivo no se genera y avisa que hay que acotar los filtros o el periodo; nunca entrega un archivo
incompleto. Lo mismo pasa con un PDF que necesita más de 30 segundos o demasiada memoria para escribirse. Los más
pesados que se admiten tardan unos 15 segundos, sin detener a los demás.

El servidor genera los archivos de uno en uno, y también lee así las hojas que se importan. Si hay otros
delante, el tuyo espera su turno, y los equipos se turnan: uno que pide varios no hace esperar a los demás por
todos. Un equipo puede tener hasta 5 en proceso a la vez; al siguiente se le pide que espere a que termine
alguno. Si en dos minutos no llega el turno, porque varios equipos generan archivos muy pesados, el archivo no
se genera y un aviso pide intentarlo más tarde.

## Cómo funciona un caso

- **Dos fechas.** La *fecha del caso* es el día en que el cliente reportó el problema: la escribe
  quien registra, por defecto es hoy y no puede ser futura. La *fecha de registro* es el momento en
  que se creó el caso en el sistema: la pone el servidor y no se edita. Los filtros y el dashboard
  usan la primera; el SLA cuenta desde la segunda.
- **Hora del caso.** Opcional: la hora en que el cliente lo reportó, por ejemplo la de su mensaje. Un
  caso sin hora queda solo con su fecha. Se escribe al registrar el caso o en su detalle, y la IA la
  toma de la captura cuando se ve.
- **Empresa.** El cliente que reporta el caso. Sale de un catálogo (**Configuración > Empresas**),
  así cada cliente tiene un solo nombre en todos sus casos; cambiarle el nombre lo cambia en todos.
  Al registrar un caso se puede crear la empresa ahí mismo. Una empresa inactiva conserva sus casos
  y deja de ofrecerse para los nuevos; solo se puede eliminar la que no tiene casos.
- **Estados.** Sin resolver, Pendiente y Resuelto. Un caso nuevo empieza en Pendiente.
- **Responsables.** Quienes atienden el caso: una o varias personas de la lista de responsables, o
  nadie. La lista es un catálogo de nombres que se administra en **Configuración > Responsables**, y
  un responsable puede tener además su usuario del sistema (abajo). Un caso nuevo queda sin
  responsable hasta que alguien elige uno. Se ven todos en la lista, en el tablero y en el detalle del
  caso, por nombre y separados por comas. El filtro por responsable encuentra los casos que lo tienen,
  solo o con otros, y "Sin asignar", los que no tienen ninguno. Un responsable inactivo conserva sus
  casos y deja de ofrecerse para los nuevos; solo se puede eliminar a quien no tiene casos.
- **Usuario del responsable.** Si un responsable es una persona que entra al sistema, **Usuario del
  sistema**, en su fila de **Configuración > Responsables**, deja elegir su usuario entre los del
  espacio. Se guarda al elegirlo, y apagarlo se lo quita. Cada usuario es el de un solo responsable, y
  no lo pueden ser el usuario asistente ni quien está desactivado. El responsable no gana una cuenta:
  quien entra es el usuario. Lo elige quien puede editar los catálogos. Esa persona tiene:
  - **Mis casos**, un botón junto a la búsqueda de la lista. Pone el filtro **Responsable** en el suyo,
    y pulsarlo otra vez lo quita. Es ese filtro y nada más: **Filtros** lo cuenta, **Limpiar filtros**
    lo quita y **Exportar** lo lleva. No se guarda: la lista abre sin él.
  - **Asignados a ti**, en la campana: los casos en los que otra persona la puso como responsable, al
    registrarlos o al editarlos, en la web o con un asistente de IA que ingresa con otro usuario.
    Llegan al momento, sin recargar. No avisan los que se asigna ella misma, los de una hoja importada
    ni los de un espacio importado. Abrir uno lo marca leído, y **Marcar como leídos**, todos; lo leído
    vale en cualquier navegador, también al momento en los que tiene abiertos, y el número de la campana
    cuenta lo que no ha leído. Si la quitan del caso antes de que lo lea, el aviso se va, y si deja de ser
    el usuario del responsable, se van los que no había leído de sus casos. Un caso archivado sale de ahí
    hasta que lo desarchivan, y uno eliminado se lleva sus avisos; todo eso, también al momento. Se ven
    los de los últimos 30 días, hasta 20.

  Si sacan a esa persona del espacio o la desactivan, el responsable conserva su usuario, pero ella ya
  no recibe avisos. Si salió del espacio, la fila lo dice: «(ya no está en el espacio)».
- **Tipos de soporte.** Etiquetas con nombre y color que dicen qué clase de soporte fue el caso:
  una falla del sistema, una capacitación, un error del usuario… Cada equipo define las suyas en
  **Configuración > Tipos de soporte**, y un caso puede llevar varias o ninguna. Sirven para filtrar
  la lista y tienen su gráfico en el dashboard. Un tipo inactivo sigue en los casos que lo llevan y
  deja de ofrecerse; solo se puede eliminar el que no está en ningún caso.
- **Guardar.** Los campos de un caso se editan en su formulario y se guardan juntos con
  **Actualizar**; si sales con cambios sin guardar, la aplicación pregunta antes de descartarlos.
  Lo que no es un campo actúa al momento, con su propio botón: agregar una observación, adjuntar,
  el cronómetro, archivar y eliminar. Una observación escrita y todavía sin agregar cuenta como
  cambio sin guardar: **Actualizar** también la agrega, y **Descartar cambios** la borra. La lista
  de casos es de solo lectura.
- **Archivado.** Archivar un caso lo guarda: deja de aparecer en la lista, en el tablero y en los
  avisos, también en **Asignados a ti**, pero se conserva completo y se puede desarchivar. La lista lo
  muestra con el filtro **Archivados**, y el dashboard lo cuenta salvo que desmarques **Incluir
  archivados**. Archivar no cuenta como movimiento del caso. Eliminar, en cambio, borra el caso con sus
  observaciones, adjuntos y avisos, y pide confirmación.
- **Fecha límite.** Hora de registro más las horas del SLA de la prioridad, en horas corridas. Sin
  prioridad no hay fecha límite. Un caso abierto cuya fecha límite pasó está *vencido*.
- **Promesa de entrega.** Fecha opcional en que se le prometió al cliente tener el caso resuelto.
  Aparece en Avisos el día prometido y mientras esté vencida; se puede activar además un aviso con
  días de anticipación.
- **Olvidado.** Caso abierto sin movimiento desde hace más del tiempo configurado (2 días por
  defecto; 0 lo apaga). Movimiento es una observación, un adjunto, el cronómetro, la respuesta para
  el cliente o cualquier cambio. En un caso importado, el último movimiento es su fecha del caso.
- **Usuarios.** Un usuario es quien entra al sistema. Registrar un caso no lo deja a su nombre: los
  casos son de sus responsables, y un usuario puede ser el de uno (ver **Usuario del responsable**,
  arriba). Cada usuario guarda sus propias preferencias de vista, como las columnas de la
  lista de casos. Cada uno tiene un rol (ver [Usuarios y roles](#usuarios-y-roles)).

## Usuarios y roles

- **Agente.** Trabaja los casos (registrar, editar, archivar, eliminar, importar, exportar, usar la
  IA) y agrega o edita responsables, empresas, tipos de soporte y módulos. Un usuario nuevo es agente,
  salvo que quien lo crea elija otro rol.
- **Administrador.** Además, crea y edita usuarios (sus contraseñas y su rol incluidos), define los
  demás roles, cambia el SLA, los recordatorios, la IA y el logo, y lee la [auditoría](#auditoría) y las
  [alertas](#alertas).
- **Superadministrador.** Es el administrador de `ADMIN_USERNAME`, el de quien instala. Trabaja como
  cualquier administrador y además tiene la **Consola**, en el menú de su cuenta, para los espacios y
  los usuarios de toda la instalación (ver [Espacios y superadmin](#espacios-y-superadmin)). Ahí puede
  hacer superadministrador a alguien más. Su cuenta solo la cambian él u otro superadministrador: un
  administrador no puede ponerle otro nombre u otra contraseña, desactivarlo ni cambiarle el rol. En
  **Configuración > Usuarios**, los demás administradores ven su fila sin botones, y el API responde
  «Solo un superadministrador puede cambiar esta cuenta.». Así, nadie toma desde la aplicación la
  cuenta de quien administra la instalación.
- **Roles propios del espacio.** Los que el equipo hace con los permisos que necesita cada quien (ver
  [Roles y permisos](#roles-y-permisos)).
- **Siempre queda un administrador.** Nadie cambia su propio rol ni se desactiva a sí mismo, y el API
  no deja darle otro rol, desactivar ni quitar del espacio al último administrador activo. El rol se
  cambia en **Configuración > Usuarios**.
- **El usuario asistente** del MCP es siempre un agente: en Usuarios no se le puede dar otro rol, y en
  cada arranque el API lo deja así. Es el de `MCP_USERNAME`: si cambias ese nombre, el nuevo toma el
  lugar del de antes, en su mismo espacio, y el de antes queda como un agente más. Los demás espacios
  tienen el suyo, que se crea en la [consola](#un-asistente-por-espacio).
- **Lo que ve un agente de los demás.** Solo los nombres, para saber quién registró cada caso. El
  nombre de usuario, el rol y el estado de cada uno los ve quien administra los usuarios.
- **Sesiones.** Una sesión dura 12 horas (`JWT_EXPIRES_IN`); después, la web vuelve a la pantalla de
  ingreso, y quien ingresa de nuevo sigue en la pantalla donde estaba. **Salir** la cierra antes, y
  necesita que el API responda: si no, un aviso dice que la sesión sigue abierta. Una contraseña
  nueva cierra todas las sesiones que el usuario tenga abiertas, en cualquier navegador o equipo.
  Otro rol vale desde su siguiente acción, sin que tenga que ingresar de nuevo, y a quien se
  desactiva el API deja de atenderlo en ese momento. La actualización en vivo termina con la sesión:
  al instante cuando el API la cierra, al vencer la sesión, o en la siguiente comprobación (cada 25
  segundos) si se cambió algo directamente en la base de datos; la pantalla abierta vuelve sola al
  ingreso, sin esperar a que la persona haga algo. Cada uno cambia su propia contraseña en
  **Configuración > Mi cuenta**, con la actual, y sigue en la sesión desde la que la cambió; en
  Usuarios, un administrador cambia la de los demás, salvo la de un superadministrador, que solo la
  cambia otro superadministrador, ahí o, con una temporal, en la consola. Cinco intentos seguidos con
  una contraseña actual incorrecta bloquean un minuto a ese usuario desde ese equipo, como cinco
  ingresos fallidos.
- **Contraseñas.** Una contraseña nueva tiene al menos 10 caracteres, no es de las más usadas
  («contraseña123») ni igual al nombre de usuario. Las de antes siguen sirviendo para ingresar. Las de
  `ADMIN_PASSWORD` y `MCP_PASSWORD` no se rechazan: el log del API avisa si son fáciles de adivinar.
  Quien ingresa con una que le puso un superadministrador en la consola tiene que cambiarla por una
  suya antes de hacer otra cosa.

**Si alguien olvida su contraseña**, un administrador de su espacio le pone otra en **Configuración >
Usuarios**, o un superadministrador, una temporal en **Consola > Usuarios** con **Restablecer
contraseña**. Así se recupera también la de un superadministrador si hay otro que pueda ingresar.

Si ningún superadministrador puede ingresar, sea uno solo o sean varios, ningún administrador puede
ponerles otra contraseña desde la aplicación: se recupera en el servidor, en la base de datos
(`docker compose exec db psql -U support -d support`). El arranque le da entonces el superadmin al
usuario de `ADMIN_USERNAME`, aunque quien olvidó la contraseña sea otro, y él se ocupa de los demás
en **Consola > Usuarios**.

- Si otro administrador del espacio predeterminado puede ingresar, esto deja a todos los
  superadministradores como usuarios corrientes:

  ```sql
  UPDATE "User" SET "isSuperadmin" = false WHERE "isSuperadmin";
  ```

  Ese administrador le pone una contraseña nueva al usuario de `ADMIN_USERNAME` en **Configuración >
  Usuarios**, y `docker compose restart api` lo hace superadministrador. Esa contraseña la conoce
  también quien la puso: al ingresar, cámbiala en **Configuración > Mi cuenta**. Después, vuelve a
  nombrar a los demás.
- Si nadie puede, esto les quita la contraseña a todos los superadministradores, y
  `docker compose restart api` le pone al usuario de `ADMIN_USERNAME` la de `ADMIN_PASSWORD` (si la cambias
  antes en `.env`, usa `docker compose up -d` en su lugar: `restart` no lee el archivo otra vez):

  ```sql
  UPDATE "User" SET "passwordHash" = NULL WHERE "isSuperadmin";
  ```

  Los demás siguen siendo superadministradores, sin contraseña: ponles una temporal.
- Si el usuario de `ADMIN_USERNAME` no es administrador del espacio predeterminado, o está también en
  otro espacio, el arranque puede dejarlo como está, y el log del API lo dice. Entonces pon en
  `ADMIN_USERNAME` un nombre que no use nadie, revisa que `ADMIN_PASSWORD` tenga una contraseña,
  ejecuta la segunda instrucción y vuelve a crear el contenedor con `docker compose up -d`: ese
  superadministrador nuevo ingresa con ella y les pone una temporal a los demás.

Si `MCP_USERNAME` nombró por error la cuenta de una persona, el arranque la convirtió en el usuario
asistente, con la contraseña de `MCP_PASSWORD` y el rol Agente; si era el usuario de un responsable, se
lo quitó, y con él sus avisos sin leer de **Asignados a ti**, porque el asistente no atiende casos. El log
del API lo avisa. Para devolvérsela, pon en `MCP_USERNAME` un nombre que no use nadie y vuelve a crear el
contenedor con `docker compose up -d`: la cuenta deja de ser la del asistente, y un administrador le pone
su contraseña y su rol en **Configuración > Usuarios**, y la vuelve a elegir como usuario de su
responsable en **Configuración > Responsables**. Si lo que haces es dejar `MCP_PASSWORD` vacía, el
arranque no toca a nadie, y la marca se quita en la base de datos, como arriba:

```sql
UPDATE "User" SET "isAssistant" = false WHERE username = 'persona';
```

### Roles y permisos

![Los roles de un equipo, con los permisos de cada uno](docs/img/roles.png)

Un rol es una lista de permisos, de estos 11. En **Configuración > Roles** tienen el mismo nombre; el
código es el que usa el API.

| Permiso | Qué deja hacer | Administrador | Agente |
| --- | --- | --- | --- |
| **Ver los casos** (`casos.ver`) | La lista, el tablero, cada caso con sus adjuntos y su historial, y los avisos. Sin otro permiso, solo se leen. | Sí | Sí |
| **Registrar y editar casos** (`casos.editar`) | Crear casos, a mano o con IA, cambiar sus datos, y agregar o quitar observaciones, adjuntos y tiempo. No alcanza para resolverlos. | Sí | Sí |
| **Resolver y reabrir casos** (`casos.cerrar`) | Pasar un caso a Resuelto, con su respuesta para el cliente, y volver a abrirlo. | Sí | Sí |
| **Archivar y eliminar casos** (`casos.archivar`) | Archivar un caso, desarchivarlo y eliminarlo. | Sí | Sí |
| **Ver el dashboard** (`dashboard.ver`) | Los totales, los tiempos y los gráficos del equipo. No abre los casos. | Sí | Sí |
| **Importar casos** (`importar`) | Registrar casos desde una hoja de cálculo. Necesita también «Registrar y editar casos». | Sí | Sí |
| **Exportar** (`exportar`) | Descargar en Excel o PDF los casos y el dashboard que la persona puede ver. | Sí | Sí |
| **Editar los catálogos** (`catalogos.editar`) | Agregar y cambiar responsables, empresas, tipos de soporte y módulos. | Sí | Sí |
| **Configurar el SLA y los recordatorios** (`config.sla`) | Las horas de cada prioridad y cuándo avisa la campana. | Sí | No |
| **Configurar la IA** (`config.ia`) | Los proveedores de IA, sus claves, su modelo y su dirección. | Sí | No |
| **Gestionar usuarios y roles** (`usuarios.gestionar`) | Crear usuarios, cambiar sus contraseñas, darles un rol y definir los roles. | Sí | No |

El logo, la auditoría y las alertas no son de ningún permiso: son del rol Administrador, y otro rol no los
da aunque tenga los once.

Administrador y Agente están en todos los espacios, y nadie los cambia ni los elimina. Un equipo puede
tener además los suyos, hasta 50 con esos dos:

- **Crear uno.** **Configuración > Roles > Nuevo rol** pide un nombre, que no se repite en el espacio, y
  sus permisos. Se puede empezar por los de otro rol. Registrar, resolver, archivar e importar casos
  necesitan verlos: ese permiso se marca solo, y la pantalla dice por qué.
- **Darlo.** En **Configuración > Usuarios**, en la columna Rol de cada persona, o al crearla.
- **Cambiarlo.** Vale al momento para quienes lo tienen, sin que vuelvan a ingresar: las pantallas que
  tengan abiertas muestran u ocultan lo que cambió.
- **Eliminarlo.** Solo el que nadie tiene. Un usuario inactivo también cuenta.

Todo eso lo hace un administrador, o quien tenga **Gestionar usuarios y roles** en un rol propio, con un
límite: nadie da lo que no tiene. No puede crear, cambiar ni dar un rol con un permiso que el suyo no tiene,
ni cambiar a alguien que lo tenga. Tampoco a un administrador.

Lo que un rol no deja hacer no aparece en la pantalla, y el API lo rechaza con un 403. Quien no ve los
casos no los recibe por ningún lado: ni al buscarlos, ni en los avisos, ni con el enlace de uno, ni en las
descargas, ni en la actualización en vivo. Todos leen los catálogos, con los nombres que hay en ellos, pero
cuántos casos tiene cada empresa, cada responsable y cada tipo solo lo recibe quien ve los casos o el
dashboard, o edita los catálogos. El Excel del dashboard trae una fila por caso, así que también
los necesita; el PDF, que solo tiene los totales, no.

Con varios espacios, la fila de cada persona tiene además **Quitar del espacio**: deja de ver sus casos y
sale de la lista de usuarios, y lo que registró conserva su nombre: el filtro **Registrado por** la sigue
ofreciendo. Si era el usuario de un responsable, el responsable lo conserva, sin avisos para ella. Sigue en los
demás espacios donde esté, y solo un superadministrador la vuelve a agregar, en la
[consola](#crear-un-espacio-y-darle-usuarios). El nombre y la contraseña de quien está en más de un espacio
son los mismos en todos: en la fila de esa persona solo un superadministrador los cambia, y los
administradores del espacio, su rol y si puede entrar ahí. Con un solo espacio ese botón no está: a quien
deja el equipo se lo desactiva.

### Espacios y superadmin

Una instalación puede tener varios espacios, uno por equipo: cada uno con sus casos, sus catálogos,
su configuración y sus usuarios, sin ver nada de los demás. Los maneja un superadministrador en la
**Consola**, en `/consola`, que abre desde el menú de su cuenta. Nadie más la ve ni puede usar sus rutas
del API.

| Consola de superadmin | Lo que ve quien está en varios espacios |
| --- | --- |
| ![Los espacios, en la consola](docs/img/consola.png) | ![El selector de espacio](docs/img/espacios.png) |

**Con un solo espacio, lo único nuevo es esa entrada**, y solo en el menú del superadministrador: las
direcciones son `/casos`, `/tablero`, `/dashboard` y `/configuracion`, y ninguna otra pantalla habla de
espacios. Desde el segundo:

- Las direcciones llevan el espacio: `/o/equipo-norte/casos`. Así, dos pestañas del mismo navegador
  pueden estar en dos espacios, y un enlace lleva siempre al suyo. Las de antes, sin espacio, siguen
  sirviendo: `/casos?caso=SOP-00012` abre esa pantalla en el último espacio que la persona usó en ese
  navegador, o después de elegir uno.
- Quien está en un solo espacio entra directo a él. Quien está en varios elige uno al ingresar,
  salvo que llegue por un enlace de los de arriba, y pasa a otro con **Cambiar de espacio**, en el
  menú. El menú dice en cuál está.
- Un superadministrador puede entrar a todos, también a los que no son suyos, y mientras está en uno
  lo dice un aviso sobre la pantalla, con **Salir del espacio**. Cada entrada queda en la
  [auditoría](#auditoría), y la de uno que no es suyo deja además una [alerta](#alertas) a quienes
  administran ese espacio.
- A quien se saca de un espacio, o está en uno que se suspende o se elimina, se le cierra la pantalla
  que tenga abierta. Si está en otro, lo elige, y su sesión sigue. Si era el único, vuelve a la pantalla
  de ingreso, y no puede entrar hasta que lo agreguen a un espacio o el suyo se vuelva a abrir: el
  ingreso le responde lo mismo que a una contraseña incorrecta.
- La pantalla de ingreso, que es de todos, muestra el icono de la aplicación y no el logo de un equipo.

#### Antes de crear el segundo

- **[Actualiza el servidor MCP](#actualizar-el-servidor-mcp)** de cada persona que lo use a la versión que
  viene con esta aplicación. Desde que hay dos espacios, el número de un caso ya no es su id, y un servidor MCP de la
  versión 1 confundiría un caso con otro. Al usuario asistente el API le responde 409 a lo que pida de
  un caso, y dice que hay que actualizarlo. **A los demás usuarios no**: un servidor de la versión 1
  conectado con el de una persona cambiaría otro caso sin avisar, así que actualízalo o detenlo antes.
  Los casos que ya existen conservan su código, y cada espacio sigue su propia numeración; uno nuevo
  empieza en `SOP-00001`. No hay vuelta atrás a la numeración de antes, tampoco al eliminar los demás
  espacios.
- **El API tiene que conectarse con su propio usuario** de PostgreSQL, como hace Docker Compose (ver
  [Base de datos](#base-de-datos)). Con un superusuario o un usuario con BYPASSRLS, la base de datos no
  separa los datos de un espacio de los de otro: el API no crea el segundo, y no arranca si ya lo hay.
- **Espera a que termine cualquier importación** de casos. Mientras una está en curso, crear el segundo
  espacio responde 503 y no cambia nada.

#### Crear un espacio y darle usuarios

1. En **Consola > Espacios**, escribe el nombre del equipo. La consola propone el identificador, que va
   en las direcciones del espacio: de 2 a 40 letras minúsculas sin tildes, números y guiones. Revísalo
   antes de crear, porque **no se puede cambiar después**; el nombre, sí, en su fila. Dos espacios no
   pueden llamarse igual, tampoco si solo cambian las mayúsculas o las tildes.
2. El espacio empieza con los roles Administrador y Agente y el SLA de siempre, sin casos, catálogos,
   módulos ni usuarios. **Entrar** te lleva a él.
3. En **Consola > Usuarios**, **Nuevo usuario** crea la cuenta de una persona con una contraseña
   temporal, su espacio y su rol ahí. A quien ya tiene cuenta, **Espacios** la agrega a otro, le cambia
   el rol en cada uno o la saca: es la misma cuenta, con la misma contraseña, en todos.

Con el primer administrador basta: él crea los demás usuarios de su equipo en **Configuración >
Usuarios** de su espacio, como siempre.

**La contraseña que se pone en la consola es temporal.** Al ingresar con ella, la persona llega a
«Cambia tu contraseña», y no puede hacer nada más hasta poner una suya, distinta. La que pone un
administrador en **Configuración > Usuarios** no obliga a cambiarla.

En la lista de usuarios están los de toda la instalación. **Desactivar** a alguien ahí lo deja fuera de
todos sus espacios, y sacarlo de un espacio, solo de ese; lo que registró se conserva con su nombre. Si
la persona está en un solo espacio, el administrador de ese espacio puede volver a activarla. Los
nombres de `ADMIN_USERNAME` y `MCP_USERNAME` no se pueden crear en la consola: esas cuentas las prepara
el arranque.

#### Un asistente por espacio

Cada espacio puede tener un usuario asistente, con el que su [servidor
MCP](#asistentes-de-ia-mcp-y-skills) trabaja solo en ese espacio. El de `MCP_USERNAME` y `MCP_PASSWORD`
del `.env`, si los pusiste, empieza en el espacio predeterminado y se cambia ahí. El de los demás se
crea en **Consola > Asistentes**:

1. **Crear asistente** propone el usuario, `asistente-equipo-norte`, y le pone una contraseña al azar.
   **Se muestra una sola vez**, y nadie puede volver a leerla: si se pierde, **Nueva contraseña** pone
   otra, y el servidor MCP que usaba la anterior deja de entrar.
2. **Descargar archivo** la guarda en `soporte-equipo-norte.env`, con el usuario y el espacio. Tu
   navegador lo escribe con lo que hay en la pantalla: el servidor no guarda ninguna copia. Es la llave
   de ese equipo: ponlo en una carpeta que solo lea quien usa el asistente, fuera del repositorio.
3. En la configuración del asistente de IA, dile al servidor MCP que lo lea con `SUPPORT_ENV_FILE`. Si
   la aplicación no está en `http://localhost:4300`, pon también su dirección en `SUPPORT_API_URL`:

   ```json
   {
     "mcpServers": {
       "soporte-norte": {
         "command": "node",
         "args": ["/ruta/al/proyecto/mcp/server.mjs"],
         "env": {
           "SUPPORT_ENV_FILE": "/ruta/privada/soporte-equipo-norte.env",
           "SUPPORT_API_URL": "http://localhost:4300/api"
         }
       }
     }
   }
   ```

Quien atiende a dos equipos registra dos servidores, con nombres distintos y cada uno con su archivo
([Varios espacios](#varios-espacios)).
Un asistente es de un solo espacio: no se puede agregar a otro ni hacer superadministrador. **Quitar**
cierra su cuenta; los casos que registró conservan su nombre. Los de un espacio eliminado quedan sin
espacio y ya no pueden entrar, y su nombre de usuario sigue ocupado: el siguiente se llama
`asistente-equipo-norte-2`. Siguen en **Consola > Usuarios**, donde **Desactivar** cierra su cuenta.

El asistente del `.env` nunca toma el lugar de uno creado en la consola. Si eliminas el espacio donde
trabaja, o lo sacas de él, el siguiente arranque lo pone en el predeterminado, salvo que ese ya tenga el
suyo: entonces no cambia nada, el del `.env` se queda sin espacio y el log del API lo avisa. Para que
tome su lugar, quita el otro en **Consola > Asistentes** y ejecuta `docker compose restart api`. Si ya no
lo necesitas, deja `MCP_PASSWORD` vacía.

La consola no tiene un botón para sacar de su espacio al asistente del `.env`: se hace [con el
API](#con-el-api). Si el espacio es el 2 y el asistente es el usuario 5, con
`DELETE /api/admin/spaces/2/members/5`; los dos números están en `GET /api/admin/assistants`.

#### El espacio predeterminado

Es el espacio donde el arranque pone a los usuarios del `.env` que todavía no están en ninguno, y al
empezar es «Espacio 1». No se puede suspender ni eliminar: elige antes otro con **Hacer
predeterminado**. Cambiarlo no mueve a nadie: el asistente de `MCP_USERNAME` sigue en el espacio donde
está, también si después cambias ese nombre.

#### Suspender un espacio

**Suspender** lo cierra sin borrar nada: ni sus usuarios ni su asistente pueden entrar, y a quien esté
dentro se le cierra la pantalla. Un superadministrador sí puede entrar. **Reactivar** lo abre como
estaba.

#### Eliminar un espacio

**Eliminar** dice su identificador y cuántos casos y miembros tiene, y pide escribir su nombre. **No se
puede deshacer.** Desde ese momento nadie entra en él, tampoco un superadministrador, y el API borra lo
suyo en segundo plano. Con miles de casos tarda unos minutos: mientras tanto, la lista dice
«Eliminando…», y su identificador sigue ocupado. Si el API se detiene a la mitad, sigue donde iba al
volver a iniciar, y si algo falla, el log lo dice y el API lo intenta de nuevo.

| Se borra | Se conserva |
| --- | --- |
| Los casos, con sus observaciones, su historial, sus tiempos y sus archivos adjuntos | Las cuentas de las personas, que siguen en sus demás espacios. Quien no está en otro ya no puede ingresar hasta que lo agreguen a uno. |
| Sus empresas, responsables, tipos de soporte y módulos | La [auditoría](#auditoría) de lo que pasó en él, con el nombre y el identificador que tenía |
| Su configuración: SLA, recordatorios, logo y la IA, con sus API keys | Los demás espacios, en los que nada cambia |
| Sus roles, el acceso de sus miembros, lo que cada uno eligió para su vista y las [alertas](#alertas) del espacio | Los [respaldos](#respaldos) de antes, con todos sus datos. La carpeta `backups/adjuntos/<número>/` no se borra sola: si tienes que deshacerte de ellos, bórrala a mano. |

Para recuperarlo solo queda uno de esos respaldos, y restaurarlo devuelve la instalación entera a ese
día. Si lo que quieres es guardar lo suyo, [expórtalo](#exportar-un-espacio) antes de eliminarlo. «Espacio 1»
se puede eliminar como cualquier otro, si antes otro es el predeterminado.

#### Exportar un espacio

**Consola > Espacios > Exportar**, en la fila del espacio, prepara un **paquete**: un archivo `.zip` con todo
lo del equipo. Lleva sus casos con su código, sus observaciones, su historial, sus fechas y sus adjuntos, sus
catálogos, con el usuario de cada responsable, su configuración, sus roles y sus usuarios. Se
[importa](#importar-otra-instalación-como-espacio) en otra instalación, o en esta, como un espacio nuevo. En
el de origen no cambia nada, y su equipo puede seguir trabajando mientras tanto.

1. Elige si va cifrado, que es lo que propone. Con una **frase de paso**, de 10 caracteres o más, el archivo
   termina en `.zip.cifrado`, y sin la frase nadie lo puede abrir. No se guarda en ninguna parte ni se puede
   recuperar: anótala en otro lugar.
2. Elige si lleva las **contraseñas** de los usuarios, solo en un paquete cifrado. Van como las guarda el
   sistema, así que nadie las puede leer, y cada persona entra con la suya en la otra instalación. Sin ellas,
   un superadministrador le pone a cada una una temporal. Solo van las de quienes están en el espacio: nunca
   la de un superadministrador, ni la de quien salió de él o solo aparece como autor.
3. **Preparar el archivo.** Lo hace el servidor: puedes cerrar el diálogo y volver. Necesita sitio en el disco
   para una copia de los adjuntos, y si no lo hay lo dice antes de empezar.
4. **Descargar.** El archivo espera una hora en el servidor y después se borra solo. **Borrar del servidor**
   lo quita antes.

No viajan las API keys de la IA, que se escriben otra vez en el espacio nuevo, ni la auditoría, ni las
alertas, ni los avisos de asignación de la campana. Cada exportación queda en la [auditoría](#auditoría) y
les da una [alerta](#alertas) a los administradores del espacio.

> [!IMPORTANT]
> Un paquete tiene todos los datos del equipo. Sin cifrar, lo abre cualquiera que tenga el archivo: guárdalo
> como un respaldo, y bórralo cuando termines.

#### Importar otra instalación como espacio

Si cada equipo tiene su propia instalación, así quedan en una sola: lo de cada uno llega como un espacio
nuevo, con sus mismos casos y sus mismos códigos, y nada de lo que ya hay cambia. Sirven dos cosas:

- El **paquete** que da **Exportar** en la consola de la otra instalación.
- El **respaldo de una 1.0.0**: la carpeta `backups/` de esa instalación, con su `soporte-AAAA-MM-DD.dump` y
  sus `adjuntos/`, o un `.zip` con las dos cosas. También el `.dump` solo, y entonces los casos quedan sin sus
  archivos. Tiene que ser de la base de datos completa: a uno hecho a mano con solo algunas tablas, la
  consola le dice cuáles le faltan y no lo importa. De una versión anterior a la 1.0.0, actualiza antes esa
  instalación a la 1.0.0.

Antes de empezar, si este va a ser el segundo espacio, lee [Antes de crear el
segundo](#antes-de-crear-el-segundo).

1. En **Consola > Espacios > Importar instalación**, sube el archivo o elige uno del servidor:
   - **Subirlo** sirve hasta 20 GB. Va por partes de 8 MB: si la conexión se corta o cierras la página, elige
     el mismo archivo antes de 24 horas y sigue desde donde iba.
   - **Elegir uno del servidor**, para uno muy grande: cópialo en la carpeta `importar/` del proyecto, junto a
     `docker-compose.yml` (otra, con [`IMPORT_DIR`](#configuración)). De una 1.0.0 sirve la carpeta de sus
     respaldos entera, de la que toma el más nuevo. El API solo lee de ahí: bórralo tú al terminar.
2. Si está cifrado, escribe la frase de paso.
3. La consola revisa el archivo entero y **muestra lo que trae, sin guardar nada todavía**: cuántos casos,
   observaciones, adjuntos y usuarios, qué código tendrá el próximo caso, qué falta en el archivo y los roles
   propios del equipo, con sus permisos. También cuántos adjuntos están incompletos o dañados, porque no pesan
   lo que pesaban al subirlos: si tienes otra copia del respaldo, cancela e importa esa. Si algo no se puede
   importar, como más de 5.000 usuarios, lo dice aquí.
4. Escribe el nombre y el identificador del espacio nuevo, como al [crear
   uno](#crear-un-espacio-y-darle-usuarios).
5. Decide **quién es cada usuario**. A los que tienen un nombre de usuario libre aquí los crea. Cuando ya
   existe, el sistema no decide si es la misma persona: **Vincular a** le da a esa cuenta lo que hizo y la
   agrega al espacio, y **Crear**, con otro nombre de usuario, hace una cuenta nueva. **Crear sin acceso** es
   para quien ya no trabaja ahí y solo aparece como autor. Nadie llega como superadministrador. Un
   responsable con usuario queda con la cuenta que elijas aquí para esa persona: la que se crea, o la de
   **Vincular a**.
6. **Importar espacio.** Sigue en el servidor aunque cierres la página, y nadie entra al espacio hasta que
   termina. Si algo falla, o lo cancelas, se borra lo que se había escrito y no queda ningún espacio; lo único
   que no vuelve atrás es la numeración, si iba a ser el segundo.

Al terminar, la consola dice **lo que falta**: una contraseña temporal para cada persona que llegó sin ella
(las de una 1.0.0 se descartan siempre), la del asistente del espacio para su
[servidor MCP](#un-asistente-por-espacio) y la API key de la IA, que llega apagada.

Cada caso conserva su código, sus fechas, sus autores y su historial, y el próximo sigue la cuenta de la otra
instalación. Un enlace de allá, `/casos?caso=SOP-00012`, aquí es `/o/equipo-norte/casos?caso=SOP-00012`.
Los responsables llegan con su usuario, salvo el que tenía de usuario al que eliges como **Asistente MCP del
espacio**: el asistente no atiende casos, y ese responsable llega sin usuario. Los de un respaldo de la 1.0.0,
que no lo tenía, también llegan sin él. Importar no da avisos en la campana: los casos ya estaban asignados.

En Linux, el API lee la carpeta `importar/` con un usuario que puede no ser el tuyo. Si la consola dice que no
tiene permiso para leer el archivo, dáselo a todos con `chmod -R a+rX importar`. Git ignora lo que pongas en
esa carpeta.

La instalación de la que viene el respaldo sigue igual. Apágala cuando el equipo ya trabaje aquí: un caso que
se registre allá después no llega.

#### Exportar e importar desde la terminal

Lo mismo, sin la consola, en la carpeta del proyecto:

```bash
docker compose exec api node dist/cli.js space:list      # los espacios y su identificador
docker compose exec api node dist/cli.js --help          # todas las opciones

# Exportar: el archivo queda en el contenedor, y el segundo comando lo trae a esta carpeta. El primero
# termina diciendo cómo se llama.
docker compose exec api node dist/cli.js space:export equipo-norte --out /tmp/paquete
docker compose cp api:/tmp/paquete ./paquete
docker compose exec api rm -r /tmp/paquete

# Importar uno de la carpeta importar/: primero solo dice qué tiene y qué usuarios trae. Con --slug y
# --name, lo importa.
docker compose exec api node dist/cli.js space:import /importar/soporte-equipo-norte-2026-12-16.zip
docker compose exec api node dist/cli.js space:import /importar/soporte-equipo-norte-2026-12-16.zip --slug equipo-norte --name "Equipo Norte"
```

- **Los usuarios** cuyo nombre ya existe aquí: `--link ana=ana.ruiz` vincula, y `--rename ana=ana.norte` crea
  otra cuenta.
- **Si se interrumpe** una importación, porque se reinicia el contenedor, por ejemplo, el espacio queda a
  medias y nadie entra en él. Cuando lleva 10 minutos sin avanzar, el sistema la deshace por su cuenta, o al
  empezar otra. Hasta entonces las demás esperan, y el mensaje dice cuántos minutos faltan.
- **Cifrado**: `--encrypt` al exportar y, para llevar las contraseñas, también `--passwords`. La frase se
  escribe en la entrada estándar (`docker compose exec -T api node dist/cli.js space:export equipo-norte --out
  /tmp/paquete --encrypt --passphrase-stdin < frase.txt`) o en la variable `PACKAGE_PASSPHRASE` (`docker
  compose exec -e PACKAGE_PASSPHRASE api …`), nunca en el comando. Al importar, igual.
- El paquete que escribe `space:export` solo lo puede leer su dueño. Para importarlo de la carpeta
  `importar/` de Linux, dale permiso como arriba.
- **En Windows**, estos comandos van en PowerShell y no en Git Bash, que cambia las rutas que empiezan con
  `/`. Ahí no hay `<`: escribe la frase con `$env:PACKAGE_PASSPHRASE = Read-Host` y agrega
  `-e PACKAGE_PASSPHRASE` al comando, como arriba.

#### Más de un superadministrador

En **Consola > Usuarios**, el interruptor **Superadmin** se lo da a otra persona o se lo quita. Puede
entrar a todos los espacios con todos los permisos, aunque no sea miembro de ninguno, y usar la consola:
dáselo solo a quien administra la instalación. **Conviene que haya dos**: si uno olvida su contraseña,
el otro le pone una temporal en la consola, sin tocar la base de datos. Quitárselo, desactivarlo o
cambiarle la contraseña cierra sus sesiones.

**Siempre queda uno.** El API responde 409 a lo que dejaría la instalación sin un superadministrador que
pueda ingresar, lo pida quien lo pida. Si aun así ninguno puede, porque los dos olvidaron su contraseña,
se recupera desde el servidor, como dice [Usuarios y roles](#usuarios-y-roles).

#### Con el API

Lo mismo que hace la consola, para un script. Las solicitudes llevan un token en
`Authorization: Bearer`: es el campo `token` de lo que responde `POST /api/auth/login` con
`{"username": "…", "password": "…"}`. Las de abajo son de toda la instalación y solo para un
superadministrador. Las de los casos, los catálogos y la configuración son de un espacio: quien está en
varios dice cuál con su `slug` en la cabecera `X-Space`, y sin ella recibe 409. Un espacio que no existe
y uno donde la persona no trabaja responden lo mismo.

| Solicitud | Qué hace |
| --- | --- |
| `GET /api/admin/spaces` | Lista los espacios, con cuántos miembros y casos tiene cada uno, cuál es el predeterminado (`isDefault`) y cuál se está eliminando (`deleting`). |
| `POST /api/admin/spaces` con `{"slug": "equipo-norte", "name": "Equipo Norte"}` | Crea uno. El `slug` no se puede cambiar después. |
| `PATCH /api/admin/spaces/2` con `{"status": "SUSPENDED"}`, `{"status": "ACTIVE"}` o `{"name": "Equipo Sur"}` | Lo suspende, lo vuelve a abrir o le cambia el nombre. |
| `PUT /api/admin/default-space` con `{"spaceId": 2}` | Lo hace el predeterminado. |
| `DELETE /api/admin/spaces/2` con `{"name": "Equipo Norte"}` | **Lo elimina para siempre**, si el nombre es el suyo. |
| `GET /api/admin/spaces/2/roles` | Los roles del espacio, con su `id`. |
| `PUT /api/admin/spaces/2/members/5` con `{"roleId": 4}` | Pone al usuario 5 en el espacio, o le cambia el rol. |
| `DELETE /api/admin/spaces/2/members/5` | Lo saca del espacio. |
| `GET /api/admin/users?q=ana&page=1` | Los usuarios de la instalación, de a 50 (`pageSize`, hasta 200), con los espacios de cada uno. |
| `POST /api/admin/users` con `{"username": "ana", "name": "Ana Ruiz", "password": "…", "membership": {"spaceId": 2, "roleId": 4}}` | Crea uno, con una contraseña temporal. `membership` y `superadmin` son opcionales. |
| `PATCH /api/admin/users/5` con `{"name": "…"}`, `{"active": false}` o `{"superadmin": true}` | Cambia su nombre, lo desactiva o lo activa, y lo hace superadministrador o deja de serlo. |
| `POST /api/admin/users/5/password` con `{"password": "…"}` | Le pone una contraseña temporal. |
| `GET /api/admin/assistants` | El asistente de cada espacio. |
| `POST /api/admin/spaces/2/assistant` | Crea el del espacio, y responde su contraseña (`credentials`). |
| `POST /api/admin/spaces/2/assistant/password` | Le pone otra, y la responde. |
| `DELETE /api/admin/spaces/2/assistant` | Lo quita. |
| `POST /api/admin/exports` con `{"spaceId": 2, "passphrase": "…", "passwords": true}` | Empieza a preparar el paquete del espacio. Sin `passphrase`, sin cifrar. |
| `GET /api/admin/exports`, y `GET` o `DELETE /api/admin/exports/<id>` | Cómo van, uno solo, y borrarlo. `GET /api/admin/exports/<id>/file` lo descarga. |
| `GET /api/admin/imports/files` | Lo que hay en la carpeta `importar/`. |
| `POST /api/admin/imports/uploads` con `{"name": "paquete.zip", "size": 73400320}`, y `PUT /api/admin/imports/uploads/<id>/parts/1` | Empieza a subir un archivo, y envía sus partes: los bytes tal cual (`application/octet-stream`), de `partSize` cada una, y la última, lo que quede. `GET` dice cuáles llegaron. |
| `POST /api/admin/imports` con `{"uploadId": "…"}` o `{"file": "respaldos"}` | Revisa el archivo. `GET /api/admin/imports` dice cómo va y, al terminar, qué trae. |
| `POST /api/admin/imports/<id>/passphrase` con `{"passphrase": "…"}` | Abre uno cifrado. |
| `POST /api/admin/imports/<id>/start` con `{"slug": "…", "name": "…", "users": [{"sourceId": 3, "action": "create", "username": "ana"}], "assistantSourceId": null}` | Lo importa, con una respuesta para cada usuario: `create`, `createInactive` o `link`, que lleva `userId` en lugar de `username`. |
| `DELETE /api/admin/imports/<id>` | Lo descarta, o cancela la importación. |

## Arquitectura

```mermaid
flowchart LR
  N[Navegador] -->|HTTP :4300| W[web<br/>nginx + Angular]
  M[Asistente<br/>por MCP] -->|/api| W
  W -->|/api| A[api<br/>NestJS + Prisma]
  A --> D[(db<br/>PostgreSQL)]
  A --> U[(adjuntos)]
  A -.->|tu API key| P[Proveedor de IA]
  B[backup] --> D
  B --> U
  B --> F[carpeta backups/]
```

| Parte | Tecnología |
| --- | --- |
| `web/` | Angular 20 (componentes standalone, signals, sin zone.js), Tailwind CSS 4, Angular CDK, ng-select, Chart.js |
| `api/` | NestJS 11, Prisma 6, PostgreSQL |
| `mcp/`, `skills/` | Servidor MCP en Node.js sobre el API HTTP, y skill para asistentes |
| Despliegue | Docker Compose: `db` (PostgreSQL 17), `api`, `web` (nginx), `backup` |

```
api/
  prisma/                  modelo de datos y migraciones
  assets/                  guía de estilo de los mensajes a clientes
  docker-entrypoint.sh     arranque del contenedor: migraciones como dueño, usuario del API y el API
  src/db-roles.ts          prepara el usuario de la base de datos con el que se conecta el API
  src/auth/                login con usuario y contraseña (JWT), bloqueo de usuarios e ingresos fallidos por dirección
  src/tickets/             casos, observaciones, adjuntos, cronómetro
  src/companies/           catálogo de empresas
  src/assignees/           catálogo de responsables
  src/support-types/       catálogo de tipos de soporte
  src/catalog/             módulos y SLA
  src/ai/                  proveedores de IA, borrador de casos y respuestas
  src/transfer/            importación, plantilla y exportación (Excel, PDF)
  src/dashboard/           métricas y su reporte (Excel, PDF)
  src/users/               usuarios del espacio, sus roles y quién puede cambiar cada cuenta
  src/admin/               la consola de superadmin: espacios, usuarios de la instalación y asistentes, y lo que borra un espacio eliminado
  src/audit/               la auditoría: lo que se guarda, quién la lee y sus filtros
  src/alerts/              las alertas, el conteo de los ingresos fallidos y el envío a otro sistema
  src/notices/             los avisos de asignación de la campana: los casos que otra persona le asignó a cada uno
  src/preferences/         preferencias de cada usuario (las columnas de la lista de casos…)
  src/settings/            recordatorios
  src/branding/            logo de la empresa
  src/events/              aviso en vivo de cada cambio (Server-Sent Events)
  src/health/              GET /api/health: el API está en marcha y llega a su base de datos
  src/spaces/              el espacio de cada solicitud, los clientes de la base de datos, la numeración de los casos, y la exportación y la importación de un espacio entero
  src/cli.ts               los comandos del servidor: listar, exportar e importar espacios
  src/common/              lo común: sesión, permisos, límites, validación, cifrado, fechas, revisión de la configuración al arrancar, catálogos de nombres y archivos que se descargan
web/
  src/app/core/            cliente del API, sesión, tema, utilidades
  src/app/layout/          menú y campana de avisos
  src/app/pages/           pantallas: casos, tablero, dashboard, configuración, consola de superadmin
  src/styles.css           paleta de colores y componentes base
mcp/                       servidor MCP y guía para asistentes
skills/                    skill para asistentes de IA (formato Agent Skills)
backup/                    contenedor de respaldos
importar/                  archivos que la consola ofrece para importar como espacio (no van al repositorio)
devdb/                     PostgreSQL local para desarrollo
e2e/                       pruebas de extremo a extremo (Playwright) y su instalación desechable
docker-compose.yml
```

## Seguridad

- **Pensada para un equipo de confianza.** El acceso es con usuario y contraseña. Un administrador o un
  agente ve y edita todos los casos y los catálogos de su espacio; con un rol propio, lo que ese rol permite.
  Nadie ve nada de los espacios en los que no está, salvo un superadministrador, que puede entrar a todos.
- **Espacios separados.** Cada solicitud corre en un solo espacio, en el que el API comprueba cada
  vez que la persona trabaja. El id de un caso, un adjunto o una entrada de un catálogo de otro
  espacio responde lo mismo que uno que no existe, y la base de datos separa los datos por su cuenta
  (ver **Base de datos**, más abajo).
- **Roles.** Los usuarios, las contraseñas de los demás, el SLA, los recordatorios y el proveedor de
  IA (sus keys y sus URL) son solo de los administradores, y de quien tenga un rol propio del espacio con
  ese permiso; el logo, solo de los administradores (ver [Usuarios y roles](#usuarios-y-roles)). Cada ruta
  del API dice qué permiso pide, y una que no lo dijera se rechaza a todos. El API responde 403 a un
  agente en esas rutas, con el rol que el usuario tiene guardado en ese momento y no con el que tenía al
  iniciar sesión; la web, además, le oculta esas pestañas y botones. El usuario asistente del MCP es un
  agente. Administrar a los usuarios no alcanza para darse lo demás: nadie crea ni asigna un rol con un
  permiso que no tiene, ni le pone otra contraseña a quien lo tiene.
- **La cuenta de un superadministrador** solo la cambian él u otro superadministrador: con su
  contraseña, su nombre, su rol o su estado en manos de un administrador, ese administrador podría
  tomarla (ver [Usuarios y roles](#usuarios-y-roles)). Las rutas de la consola (`/api/admin`) responden
  403 a todos los demás, cada cambio queda en la auditoría, y una misma cuenta pone ahí 20 contraseñas
  por minuto como máximo. Los nombres de usuario de `ADMIN_USERNAME` y
  `MCP_USERNAME` no se pueden crear desde la aplicación: quien los creara sabría la contraseña de una
  cuenta que un arranque posterior toma como suya. Una instalación que quedó sin superadministrador
  no tiene esta protección hasta que haya uno (ver [Al arrancar](#al-arrancar)).
- **HTTP sin cifrar.** Úsala en una red interna o detrás de un proxy con HTTPS (ver
  [Límites conocidos](#límites-conocidos)).
- **Cabeceras de seguridad** en cada respuesta del nginx de la web (`web/security-headers.conf`):
  una `Content-Security-Policy` que solo deja correr los scripts de la propia aplicación (ni
  scripts en línea ni de otros sitios) y solo conectarse a su propio API, sin dejar que otra página
  la muestre dentro de un marco; además `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer`, `X-Frame-Options: DENY` y una `Permissions-Policy` que niega cámara, micrófono,
  ubicación y demás funciones del dispositivo (solo deja el portapapeles, para copiar la respuesta al
  cliente y pegar una captura). nginx no dice su versión. Sin HSTS, porque se sirve por HTTP (ver
  [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)).
- **Secretos fuera del repositorio.** `.env` está en `.gitignore`. El API no arranca con secretos
  ausentes ni, en producción, con los valores de ejemplo o con `JWT_SECRET` o `APP_SECRET` de menos
  de 32 caracteres.
- **Sesiones** de 12 horas (`JWT_EXPIRES_IN`). El navegador guarda la suya en una cookie que ningún
  script puede leer (`HttpOnly`), que no sale hacia otros sitios (`SameSite=Strict`) y que, cuando se
  llega por HTTPS, solo viaja cifrada (`Secure`). El nombre de la cookie sale de `JWT_SECRET`: dos
  instalaciones en la misma máquina, en puertos distintos, no se cierran la sesión una a la otra. Con
  la cookie, el API acepta un cambio solo si lo envía la propia web (la cabecera
  `X-Soporte-Client: web`, que otra página no puede poner) y desde su misma dirección, y responde 403
  a lo demás. El navegador tampoco guarda lo que el API responde (`Cache-Control: no-store`), salvo el
  logo. Los demás clientes, como el servidor MCP, reciben un token al ingresar y lo envían en
  `Authorization: Bearer`. El API cierra todas las sesiones de un usuario cuando cambia su contraseña
  (la cambie él o un administrador): un token firmado antes deja de valer, aunque no haya caducado. Su
  rol y su estado los lee de la base de datos en cada solicitud, así que un cambio vale al momento. Los
  tokens se firman y se comprueban solo con HS256.
- **Contraseñas** guardadas con bcrypt (costo 12; una guardada con un costo menor por una versión
  anterior se vuelve a guardar cuando su dueño ingresa). Las nuevas tienen al menos 10 caracteres, no
  están en la lista de contraseñas más usadas que trae el API y no son iguales al nombre de usuario.
  Tras cinco intentos fallidos seguidos desde una dirección, ese usuario queda bloqueado un minuto
  para quien llega desde ella, y desde las demás sigue pudiendo ingresar: nadie deja fuera a otro solo
  con equivocarse a propósito. Cien intentos fallidos en 15 minutos, vengan de donde vengan, lo
  bloquean un minuto en todas partes, menos en las últimas 20 direcciones desde las que ese usuario
  ingresó, que el API recuerda hasta que se reinicia: quien ataca desde muchas direcciones no lo deja
  fuera de donde trabaja. Cuentan también las contraseñas actuales incorrectas al cambiar la propia en
  **Mi cuenta**, y el bloqueo vale para el ingreso y para el cambio: una sesión que quedó abierta no
  sirve para adivinar la contraseña. Un usuario que no existe tarda en ser rechazado lo mismo que uno
  que existe, así que la respuesta no dice qué usuarios hay.
- **Límites de solicitudes.** Cada usuario con sesión puede hacer 1000 solicitudes al API por minuto
  (`API_RATE_LIMIT`), desde donde sea; las que llegan sin sesión, o con un token falso o caducado,
  cuentan para su dirección IP, con el mismo límite, y el ingreso entre ellas. Un token que el API
  ya no acepta pero que no ha caducado (de antes de un cambio de contraseña) tiene su propio límite:
  quien lo conserve no gasta el de las sesiones vigentes de ese usuario. Además, desde una misma
  dirección se aceptan 20 ingresos fallidos por minuto (`LOGIN_RATE_LIMIT`), en un minuto que
  empieza con el primer intento de ingreso desde ella, correcto o no: pasado ese número, el API
  rechaza todo ingreso desde ella, aun con la contraseña correcta, hasta que termine ese minuto. Los
  ingresos correctos no cuentan, así que un equipo que llega desde una sola dirección nunca queda
  fuera por ingresar. Cada respuesta 429 pide en español que se espere, y la cabecera `Retry-After`
  dice cuántos segundos faltan. La dirección es la que ve el nginx de la web: la que un cliente
  escribe en `X-Forwarded-For` no cuenta. Un usuario tiene como máximo 10 flujos de la actualización
  en vivo abiertos a la vez (`EVENTS_MAX_STREAMS`).
- **Lo que más trabajo da se hace por turnos**, para que ni un equipo ni un desconocido detengan a los demás.
  Las contraseñas se comprueban de una en una: muchos ingresos a la vez se esperan entre ellos, y lo que
  hace quien ya ingresó tarda a lo sumo unas décimas de segundo más. El dashboard de un equipo se calcula como
  máximo dos veces a la vez, y el de todos los equipos, con la mitad de las conexiones a la base de datos
  (`DB_CONNECTION_LIMIT`): así quedan para lo demás. Los archivos van de uno en uno (ver
  [Exportar casos y reportes](#exportar-casos-y-reportes)). A quien espera demasiado se le pide intentarlo en
  un momento.
- **Antes del API, el nginx de la web** corta una avalancha: hasta 30 000 solicitudes y 120 ingresos
  por minuto, y 500 solicitudes a la vez, desde cada dirección (`NGINX_API_RATE_LIMIT`,
  `NGINX_LOGIN_RATE_LIMIT` y `NGINX_MAX_CONNECTIONS`). Pasado un límite responde 429, también con
  `Retry-After`. Una conexión que no termina de enviar lo suyo se cierra a los pocos segundos.
  Contra un ataque desde muchas direcciones no alcanza (ver [Límites conocidos](#límites-conocidos)).
- **Con Docker Desktop (Windows, macOS)**, el nginx de la web ve llegar a todos los equipos de la red
  desde una sola dirección interna, la de Docker. Los 20 ingresos fallidos por minuto son entonces de
  toda la instalación: cualquier equipo de la red que los gaste deja a todos sin poder ingresar
  hasta que termine ese minuto (quien ya tiene la sesión abierta sigue trabajando), y los cinco
  seguidos que bloquean a un usuario lo bloquean para todos los equipos. Docker Engine en
  Linux, o un proxy con HTTPS delante y `TRUST_PROXY_HOPS=2` (ver
  [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)), dan a cada equipo su dirección real.
- **API keys de IA** cifradas en la base de datos con AES-256-GCM y una clave que sale de
  `APP_SECRET`: quien lee la base de datos o un respaldo no las ve, y una key alterada ahí no se
  acepta, ni una copiada de otro espacio o de otro proveedor. Una key solo se envía al servidor con el
  que se guardó.
- **El servidor de IA compatible**, cuya dirección escribe un administrador, no puede ser de la red
  interna: el API resuelve el nombre, rechaza las direcciones de la propia máquina, de la red
  privada, de los demás contenedores y de los metadatos de una nube, y se conecta a la misma que
  revisó, sin seguir redirecciones. Solo pasan los que quien administra la instalación puso en
  `AI_ALLOWED_HOSTS` (ver [Inteligencia artificial](#inteligencia-artificial)). De su respuesta lee
  hasta 5 MB, y cada equipo tiene como máximo 10 solicitudes a la IA en curso, con cualquier
  proveedor. Las imágenes que se analizan a la vez suman como máximo 32 MB por equipo y 64 MB en toda la
  instalación. Así, ni un servidor que responde sin fin ni muchos análisis a la vez agotan la memoria del
  API, que es la de todos los equipos.
- **Adjuntos** servidos siempre como descarga, nunca interpretados por el navegador.
- **Datos de entrada revisados** antes de que el API haga nada con ellos: cada campo contra las
  reglas de su ruta, y un campo que la ruta no admite se rechaza, de modo que nadie escribe lo que
  ninguna pantalla ofrece. El 400 dice en español qué campo falla, con el nombre que tiene en el API
  (`El campo «username» debe ser un texto`, `El campo «role» no se admite`). También en español: una
  ruta que no existe (`La ruta no existe.`), una sesión que terminó o un token que no vale (`La
  sesión terminó o no es válida. Vuelve a ingresar.`), un cuerpo de más de 100 KB o en otra
  codificación que UTF-8, y una dirección con caracteres mal codificados.
- **Subidas con límites de memoria.** Los adjuntos se escriben en disco a medida que llegan, en una
  carpeta aparte (`.incoming`), y pasan a la de los adjuntos solo si el caso existe; sus registros
  se guardan juntos, y si algo falla no queda ningún archivo suelto. La hoja que se importa espera en esa
  misma carpeta a que le toque, y las imágenes para la IA pasan por ella y se borran al terminar. Antes
  de abrir un `.xlsx`, el API comprueba cuánto ocupa descomprimido y que cada parte descomprima a lo que dice
  (un archivo pequeño hecho para inflarse a gigas se rechaza). Lo abre en un proceso aparte, con un límite de
  memoria y de tiempo, sin las claves de la instalación: uno hecho para agotar cualquiera de los dos no detiene
  a los demás. De un CSV deja de leer pasadas las filas que se pueden importar. El nginx de la web no acepta solicitudes de más de 1 MB, salvo en las rutas que
  reciben archivos: 151 MB para los adjuntos y la importación de casos (el envío más grande: 10
  adjuntos de 15 MB), 34 MB para las imágenes de la IA y el logo, y 9 MB para cada parte de un espacio
  que se importa. El contenedor del API tiene 1,5 GB de memoria como máximo, sin swap. Los límites se
  explican en español al que los supera.
- **El archivo de otra instalación no se cree sin revisarlo.** Antes de escribir nada, el API comprueba
  los nombres y el tamaño de cada parte (ni rutas hacia fuera, ni enlaces, ni un archivo que se infle a
  gigas), el SHA-256 de cada adjunto de un paquete, cada campo, y que cada fila que otra nombra esté en el
  archivo. Un respaldo de la 1.0.0 no trae hashes: de sus adjuntos compara lo que pesan. El
  espacio nuevo recibe números nuevos en todo, los adjuntos también otro nombre, y nadie llega como
  superadministrador ni con un permiso que su rol no tenía. Un paquete cifrado lo está con AES-256-GCM,
  con la clave que sale de la frase de paso por scrypt: si falta o cambia un byte, no se abre. Las API
  keys de la IA no salen nunca de su instalación, y las contraseñas, solo en un paquete cifrado.
- **Archivos que adjunta el asistente.** El servidor MCP solo sube los de los tipos que acepta, de
  hasta 15 MB y con su ruta completa, nunca uno oculto o de una carpeta oculta (`.env`, `.ssh`...)
  ni de una ruta de red, y con `SUPPORT_ATTACH_DIRS` solo de esas carpetas (ver
  [Asistentes de IA](#asistentes-de-ia-mcp-y-skills)).
- **Logo** visible sin iniciar sesión, porque lo usa la pantalla de ingreso; con varios espacios,
  esa pantalla no lo muestra, y la imagen se sirve solo a quien tiene su dirección exacta. El
  servidor solo acepta imágenes PNG, JPG o WebP comprobadas por su contenido; un SVG se convierte en
  imagen en el navegador antes de enviarse.
- **Auditoría.** El API anota en la tabla `AuditLog` quién hizo qué, cuándo y desde dónde (la
  dirección IP y el navegador): los ingresos y los fallidos, los bloqueos, los cambios de contraseña,
  de usuarios, de catálogos y de configuración, las importaciones, las exportaciones y los casos
  eliminados. No guarda contraseñas, claves de la IA ni el logo, y de un ingreso fallido con un
  usuario que no existe guarda solo una huella de lo que se escribió, porque puede ser una contraseña
  puesta en la casilla equivocada. Las filas no se cambian ni se borran: la base de datos lo rechaza,
  también al dueño de la tabla. Tiene dos límites: quien entra a PostgreSQL como superusuario puede
  quitar esa protección, y restaurar un respaldo deja la auditoría que traía el respaldo. No se borra
  sola con el tiempo. Quién la ve y cómo, abajo, en [Auditoría](#auditoría).
- **Alertas.** Muchos ingresos fallidos seguidos, un superadministrador en un espacio que no es suyo, un
  superadministrador nuevo o un espacio que se suspende, se elimina o se exporta avisan a quien
  administra, en la aplicación y, si quieres, en otro sistema (ver [Alertas](#alertas)).
- **Respaldos.** Tienen todos los datos, y van sin cifrar salvo que les pongas una clave pública en
  `BACKUP_AGE_RECIPIENT`. Con ella, solo los abre la clave privada, que se guarda fuera de la máquina (ver
  [Cifrar los respaldos](#cifrar-los-respaldos)).
- **Contenedores.** El API corre sin privilegios de administrador y la base de datos no publica su
  puerto fuera de Docker.
- **Base de datos.** El API se conecta a PostgreSQL con un usuario propio, `support_app`, que no es
  superusuario ni dueño de ninguna tabla: lee y escribe filas (las de la auditoría y las alertas
  solo las lee y las agrega), y nada más (ni TRUNCATE, ni tablas nuevas en el esquema de la
  aplicación, ni el historial de las migraciones; las tablas temporales de su propia conexión, como
  todo usuario de PostgreSQL, sí). Cada arranque comprueba, conectado como ese usuario, que sus
  permisos son exactamente esos. Las migraciones las aplica el arranque del contenedor como
  `support`, cuya URL el proceso del API nunca recibe; `docker exec` y `docker inspect` sí la
  muestran, porque es la configuración del contenedor. Además, la seguridad por filas de PostgreSQL
  le deja ver y escribir solo los datos del espacio en el que trabaja cada solicitud, y reserva al
  arranque la marca de superadministrador. Una consulta del API se corta a los 30 segundos, y una
  transacción abierta sin actividad, a los 60. Si la base de datos le niega un permiso al API, la
  respuesta es el mismo 404 de un registro que no existe, que no dice si la fila está ahí, y el log
  del API lo registra como error, con la ruta. Si el API se conectara como superusuario o con
  BYPASSRLS, que se saltan la seguridad por filas, su log lo avisa. Ver
  [Base de datos](#base-de-datos).

Si encuentras una vulnerabilidad, repórtala en privado con **Security > Report a vulnerability** en
el repositorio de GitHub, no en un issue público.

### Auditoría

![La auditoría de un equipo](docs/img/auditoria.png)

Los administradores de un espacio ven la suya en **Configuración > Auditoría**: lo que pasó en ese
espacio, y nada de los demás ni de la instalación. Es del rol Administrador, no de un permiso: un rol
propio del espacio no la da, aunque tenga los once. Los superadministradores ven la de todos los espacios
y la de la instalación en **Consola > Auditoría**, que dice además en qué espacio pasó cada cosa y cuánto
ocupa la tabla en la base de datos.

La lista empieza por lo más nuevo. Cada línea dice quién hizo qué y cuándo, y al abrirla, lo demás: los
datos del cambio, la dirección IP, el navegador, el código del evento y su número. Se filtra por fechas (los
días completos, en la hora de tu navegador), por persona y por lo que hizo. **Cargar más** trae los
eventos anteriores. Los nombres de las empresas, los responsables y los demás catálogos son los de ahora.

Solo se lee: ni la aplicación ni el API tienen cómo cambiar o borrar un evento, tampoco para un
superadministrador. Para una consulta que los filtros no hacen, quien tiene acceso al servidor la lee en la
base de datos: `docker compose exec db psql -U support -d support`, y ahí algo como esto.

```sql
-- Lo último que pasó
SELECT "createdAt" AT TIME ZONE 'UTC' AS fecha, "actorUsername", "action", "targetType", "targetId", "details", "ip"
FROM "AuditLog" ORDER BY "id" DESC LIMIT 50;

-- Lo que hizo una persona, por su nombre de usuario
SELECT "createdAt" AT TIME ZONE 'UTC' AS fecha, "action", "targetType", "targetId", "details", "ip"
FROM "AuditLog" WHERE "actorUsername" = 'ana' ORDER BY "id" DESC;

-- Los ingresos fallidos y los bloqueos de los últimos 7 días
SELECT "createdAt" AT TIME ZONE 'UTC' AS fecha, "action", "details", "ip", "userAgent"
FROM "AuditLog"
WHERE "spaceId" IS NULL AND "action" IN ('auth.login_failed', 'auth.login_failed_summary', 'auth.username_locked', 'auth.address_blocked')
  AND "createdAt" > now() AT TIME ZONE 'UTC' - interval '7 days'
ORDER BY "id" DESC;
```

`createdAt` está en UTC; `AT TIME ZONE 'UTC'` la muestra en la hora de la instalación. Cada fila
guarda el nombre de usuario que tenía quien lo hizo: `system` es el propio API, por ejemplo al
arrancar, y `anonymous`, quien todavía no ha ingresado. `details` dice lo demás: en una edición, solo
lo que cambió, antes y después.

| `action` | Qué guarda |
| --- | --- |
| `auth.…` | Los ingresos, los fallidos y los cambios de la propia contraseña, los bloqueos de un usuario o de una dirección, y las entradas a un espacio (`auth.space_entered`): al ingresar o al elegirlo, y de un superadministrador, una por sesión y espacio. Si hay más de 30 de una misma clase en un minuto, el resto solo se cuenta, en una fila `auth.login_failed_summary`. |
| `users.…` y `memberships.…` | Un usuario creado, su nombre, otra contraseña (no cuál), su rol, si se desactivó o se volvió a activar, cuándo lo quitaron del espacio, y cuándo un superadministrador lo puso en uno o lo sacó de él. `users.create_conflict`, un usuario que alguien quiso crear y ya existía. |
| `roles.…` | Un rol del espacio creado, cambiado (su nombre y los permisos que ganó o perdió) o eliminado. |
| `user.…` y `superadmin.…` | Lo que un superadministrador hace con una cuenta de la instalación, que no es de un solo espacio. Una contraseña nueva (no cuál) queda además en cada espacio de esa persona. |
| `space.…` | Un espacio creado, renombrado, suspendido, vuelto a abrir, hecho el predeterminado, eliminado, exportado (si el paquete iba cifrado y si llevaba las contraseñas) o importado (cuándo empezó y cuándo terminó, o por qué no): dos filas, una de toda la instalación y otra del espacio. `space.purged`, solo de la instalación, dice cuándo terminó de borrarse lo que tenía uno eliminado. |
| `catalog.…` | Lo que se agrega, se edita o se elimina en las empresas, los responsables (también el usuario de cada uno), los tipos de soporte y los módulos. |
| `config.…` | Los cambios del SLA, de los recordatorios, del logo y de la IA (de una API key, solo si se puso o se quitó). |
| `import.completed` y `export.…` | Las hojas importadas, con cuántos casos, y los archivos de casos y del dashboard que alguien descargó, con sus filtros. |
| `ticket.deleted` | Un caso eliminado, con su código: su historial se va con él. |
| `seed.…` | Lo que el arranque hizo con los usuarios de `ADMIN_USERNAME` y `MCP_USERNAME`. En `seed.superadmin_restored`, `"inUse": true` dice que no fue el primer arranque, ni el primero después de actualizar. Si el arranque hace asistente a un superadministrador, queda también una fila `superadmin.revoked`, y si a la cuenta que hace asistente le quita el responsable del que era usuario, una `catalog.assignee.updated` del espacio, hecha por `system`. |

`spaceId` es el espacio donde pasó. Va vacío en lo que es de toda la instalación, como los ingresos;
un ingreso fallido de un usuario que existe queda dos veces, ahí y en su espacio.

De un caso, aquí solo queda que se eliminó. Los cambios de su estado, sus responsables y sus demás
datos están en su historial, mientras el caso existe. Eliminar una observación o un adjunto, y cambiar
la respuesta al cliente o los tiempos, no se anota en ninguno de los dos. Tampoco se anota quién mira
qué, ni las preferencias de cada uno, ni la vista previa de una importación.

Para guardarla en un archivo CSV, en la carpeta de los respaldos, abre `psql` con el servicio
`backup`:

```bash
docker compose run --rm backup psql
```

y escribe, con la fecha de hoy (se sale con `\q`):

```text
\copy (SELECT "id", "createdAt", "spaceId", "spaceSlug", "actorUserId", "actorUsername", "asSuperadmin", "action", "targetType", "targetId", "details", regexp_replace("ip", '^[=+@\s-]', '''\&') AS "ip", regexp_replace("userAgent", '^[=+@\s-]', '''\&') AS "userAgent" FROM "AuditLog" ORDER BY "id") TO '/backups/auditoria-2026-01-31.csv' CSV HEADER
```

Es una sola línea. El navegador (`userAgent`) lo escribe quien hace la solicitud, también quien no ha
ingresado, y una hoja de cálculo toma por fórmula un texto que empieza por `=`: por eso el comando le
pone un apóstrofo delante. Aun así, no abras el archivo con doble clic: impórtalo desde la hoja de
cálculo con todas las columnas como texto (en Excel, **Datos > Desde texto/CSV**).

El servicio de respaldos no borra ese archivo. Hazlo antes de restaurar un respaldo: la restauración
reemplaza la tabla por la que traía.

### Alertas

Lo que conviene saber sin ir a buscarlo en la auditoría. No hay que activar nada, y un espacio no puede
apagarlas.

| Cuándo | Quién la ve |
| --- | --- |
| 10 ingresos fallidos en 15 minutos con un mismo usuario | Los superadministradores, y los administradores de cada espacio donde está esa persona. Si nadie tiene ese nombre, solo los superadministradores, y la alerta dice cuántos caracteres tenía, no cuál era. |
| 10 ingresos fallidos en 15 minutos desde una misma dirección, con cualquier usuario | Los superadministradores |
| Más de 5 usuarios, o más de 5 direcciones, llegan a esos 10 a la vez, como en un ataque desde muchos equipos | Los superadministradores, en una sola alerta que dice cuántos van |
| Un superadministrador entra a un espacio del que no es miembro | Los administradores de ese espacio y los superadministradores |
| Alguien recibe o pierde el superadmin, también cuando es el arranque quien se lo da, se lo devuelve o se lo quita. No cuenta el que crea una instalación nueva, ni el que nombra el primer arranque después de actualizar desde la v1 | Los superadministradores |
| Un espacio se suspende | Los superadministradores, y los administradores de ese espacio cuando se reactiva |
| Un espacio se elimina | Los superadministradores |
| Se exporta un espacio entero (no sus casos en Excel o PDF) | Los administradores de ese espacio y los superadministradores |

**Dónde.** Los administradores de un espacio las tienen en la campana, en una sección propia que solo
aparece cuando hay alguna, y el número de la campana cuenta también las que no han leído. Llegan solas,
sin un aviso que interrumpa. Los superadministradores las tienen en **Consola > Auditoría**, con cuántas hay
sin leer junto al nombre de la pantalla, que se pone al día cada dos minutos. Ahí están las 20 más nuevas de
los últimos 30 días y, aparte, las 10 más nuevas de ingresos fallidos: esas las puede provocar cualquiera,
también sin una cuenta, y no tapan a las demás. **Marcar como leídas** vale para esa persona, en cualquier
navegador, y las suyas no le cuentan como nuevas: quien entró a un espacio ya lo sabe. En la misma campana,
el usuario de un responsable tiene además **Asignados a ti**, que no son alertas sino los casos que otra persona
le asignó (ver [Cómo funciona un caso](#cómo-funciona-un-caso)).

**Qué cuenta como ingreso fallido.** Cada uno, también los que la auditoría solo resume por ser muchos en un
minuto, y la contraseña actual equivocada de quien cambia la suya en **Mi cuenta**. No cuentan los intentos
que se rechazan durante un bloqueo, ni el ingreso con la contraseña correcta de quien no está en ningún
espacio.

**Sin repetirse.** Un mismo usuario, una misma dirección o una misma persona que entra a un mismo espacio
da una alerta y no otra hasta que pasan 15 minutos. Si en ese tiempo son más de 5 los usuarios, o las
direcciones, con muchos ingresos fallidos, solo los 5 primeros tienen una alerta propia y otra dice cuántos
son; los nombres que nadie tiene se cuentan aparte, y los administradores de un espacio siempre ven la de
cada persona de su equipo. Los números de ingresos y de minutos se cambian en el `.env`, para toda la
instalación, con `ALERT_USER_FAILURES`, `ALERT_ADDRESS_FAILURES` y `ALERT_WINDOW_MINUTES` (ver
[Configuración](#configuración)). Si varias personas salen a internet por una misma dirección, como en una
oficina, súbele el límite a la dirección. La cuenta de los ingresos fallidos empieza de cero cuando el API
se reinicia.

**En otro sistema.** Con `ALERT_WEBHOOK_URL`, cada alerta de los superadministradores se envía además a esa
dirección, en un POST con este JSON:

```json
{
  "id": 42,
  "kind": "space.entered",
  "createdAt": "2026-12-16T15:04:05.000Z",
  "text": "«admin» entró como superadmin al espacio «Equipo Norte», del que no es miembro.",
  "space": { "id": 2, "slug": "equipo-norte", "name": "Equipo Norte" },
  "details": {}
}
```

`text` es lo mismo que dice la aplicación. `space` es `null` en lo que es de toda la instalación.
`kind` es `login.user_failures`, `login.address_failures`, `login.many_failures`, `space.entered`,
`superadmin.granted`, `superadmin.revoked`, `space.suspended`, `space.deleted` o `space.exported`, y
`details` trae sus datos: cuántos ingresos fallidos y en cuántos minutos, el usuario o la dirección, o
cuántos son. Nunca una contraseña, ni lo que alguien escribió como un usuario que no existe.

El envío va aparte: nadie lo espera, y si ese servidor no responde, la aplicación sigue igual. Espera 5
segundos, hace hasta tres intentos, no sigue redirecciones y, si no puede, lo dice el log del API una vez
por minuto como máximo, sin la dirección, que suele llevar una clave. Guarda hasta 100 alertas en espera, y
de ingresos fallidos solo mientras haya menos de 50. La alerta queda siempre en la consola.
Si ese servidor está en tu red interna, ponlo también en `ALERT_WEBHOOK_ALLOWED_HOSTS`, con su puerto: sin
eso, el API solo llama a direcciones de internet, como con la [IA](#inteligencia-artificial).

### Cambiar los secretos

Hay que hacerlo si alguien pudo leer `.env`, y conviene cuando deja la instalación quien la administraba.
Cambia el valor en `.env` (`openssl rand -hex 32` da uno nuevo para `JWT_SECRET` y `APP_SECRET`) y vuelve a
crear los contenedores que lo usan:

```bash
docker compose up -d
```

| Secreto | Qué pasa al cambiarlo |
| --- | --- |
| `JWT_SECRET` | Se cierran todas las sesiones, de todos los usuarios y en todos los espacios. Quien conoce este secreto puede hacerse una sesión de cualquiera, sin su contraseña: si se filtró, es lo primero que hay que cambiar, y después revisa la [auditoría](#auditoría). Cada persona vuelve a ingresar con su contraseña de siempre, y el servidor MCP ingresa solo. No cambia nada más. |
| `APP_SECRET` | Las API keys de IA guardadas ya no se pueden leer, en ningún espacio: hay que ingresarlas otra vez en **Configuración > IA**. Si `APP_DB_PASSWORD` está vacía, la contraseña del usuario del API en la base de datos sale de él, y el arranque la cambia. |
| `MCP_PASSWORD` | El arranque se la pone al usuario asistente y cierra sus sesiones. El servidor MCP la lee al iniciar: reinicia el asistente de IA. |
| `ADMIN_PASSWORD` | Nada, si el usuario ya existe. Su contraseña se cambia en **Configuración > Mi cuenta**. |
| `POSTGRES_PASSWORD` | PostgreSQL solo la lee al crear la base de datos. Cámbiala primero ahí, con `docker compose exec db psql -U support -d support` y `\password support`, y después en `.env`. |

Quien pudo leer `.env` pudo leer también los respaldos de la misma máquina y la base de datos. Cambiar los
secretos no recupera lo que ya se llevó.

### Límites conocidos

- **No trae HTTPS.** En la misma red se pueden capturar las contraseñas y las sesiones de quien usa la
  aplicación por HTTP. Un proxy con HTTPS lo evita (ver
  [Acceso desde otras máquinas](#acceso-desde-otras-máquinas)), y es lo que hay que poner antes de publicarla
  en internet. Que lo traiga la propia instalación queda para otra versión.
- **No hay segundo factor.** Quien tiene la contraseña de un superadministrador entra a todos los espacios.
  Que sea larga y no se use en otro sitio. El segundo factor para esa cuenta queda también para otra versión.
- **Un superadministrador puede leer y cambiar todo**, en todos los espacios. Cada entrada queda en la
  auditoría y avisa a los administradores del espacio, pero nada se lo impide. Lo mismo, y sin dejar rastro,
  quien tiene acceso a Docker en la máquina: puede leer `.env`, los respaldos y la base de datos. Si un equipo
  no debe quedar al alcance de esa persona, dale su propia instalación.
- **Un ataque desde miles de direcciones a la vez** llena la conexión antes de que la aplicación pueda
  rechazar nada. Se frena fuera del servidor: no publicándola en internet, o con un servicio de mitigación
  delante. Desde unas quince, quien prueba contraseñas sin parar no detiene la aplicación, pero ingresar tarda
  varios segundos mientras dura. Quien ya tiene la sesión abierta sigue trabajando.
- **Los nombres de usuario son de toda la instalación.** Quien crea un usuario con un nombre que ya tiene
  alguien de otro espacio recibe que ya existe, sin saber de quién es ni dónde está. Las veces que se puede
  probar están limitadas, y cada una queda en la auditoría.
- **Los números internos también.** El código de un caso es de su espacio, pero el `id` con el que lo nombra el
  API sale de una sola cuenta. Con él no se llega a nada de otro espacio, aunque quien lo mira puede calcular
  cuántos casos se registran en toda la instalación.
- **Un Excel con miles de casos** detiene las demás solicitudes mientras se escribe: cerca de un segundo y medio
  con el más grande que se admite.

## Contribuir

Las contribuciones son bienvenidas: reportes de errores, ideas y pull requests. Lee
[CONTRIBUTING.md](CONTRIBUTING.md) para preparar el entorno y conocer las convenciones del código.

## Licencia

[MIT](LICENSE). Puedes usar, modificar y distribuir el software, también con fines comerciales,
conservando el aviso de copyright.
