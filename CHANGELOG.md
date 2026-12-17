# Registro de cambios

Aquí se anotan los cambios de Soporte que notan quienes la instalan, la usan o la modifican. El
formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones siguen
[Versionado Semántico](https://semver.org/lang/es/).

Lo que entra a `develop` se anota en **Sin publicar**. Al pasar a `main`, esa sección se convierte
en la versión nueva, con su fecha y su etiqueta (`v2.0.0`); cómo se pasa de una rama a la otra está
en [CONTRIBUTING.md](CONTRIBUTING.md#ramas-y-versiones).

## [Sin publicar]

### Agregado

- La integración continua corre también en cada push y pull request a `develop`, la rama donde se
  integra el trabajo en curso.
- Pruebas de actualización: un fixture de la v1.0.0 con datos inventados, que se regenera con
  `npm run fixture:v1` a partir de la etiqueta `v1.0.0`, y dos suites nuevas de Playwright: `fresh`,
  sobre una instalación nueva, y `upgrade`, que restaura la v1.0.0, la actualiza y comprueba que no
  se pierde nada. La CI corre las tres suites (`main`, `fresh` y `upgrade`) en paralelo.
- `npm run test:db` en `api/`: pruebas contra una base de datos PostgreSQL, que empiezan por aplicar
  todas las migraciones sobre una base vacía y sobre la de la v1.0.0, y comprueban que no cambia lo
  que dice cada caso, sus notas ni su historial. `npm test` sigue sin necesitar base de datos.
- La CI se puede lanzar a mano, en cualquier rama, desde la pestaña Actions de GitHub.
- Comandos nuevos en `e2e/` para revisar una pila de pruebas:
  - `npm run stack:upgrade -- --dump <archivo> --uploads <carpeta> --app-secret-file <archivo>`
    restaura el respaldo de otra versión, también una copia de una instalación real guardada fuera
    del repositorio, y lo actualiza con este código;
  - `npm run stack:psql` abre `psql` en la base de datos de la pila;
  - `npm run stack:backup-check` corre una vez el respaldo de la pila, hacia
    `e2e/.backup-check-<proyecto>/`, y comprueba el dump y los adjuntos que deja.
- Variables opcionales `APP_DB_USER` y `APP_DB_PASSWORD` (el usuario de PostgreSQL con el que se
  conecta el API y su contraseña), y `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT` (sus conexiones a la
  base de datos). Ver **Configuración** y **Base de datos** en el README.
- `npm run db:roles` en `api/` prepara el usuario de la base de datos del API: lo crea si falta, con
  la contraseña de su `DATABASE_URL`, y le da sus permisos y sus tiempos límite. `npm run start:dev`
  y `npm run start:debug` lo corren antes de iniciar el API.
- `node scripts/stack.mjs entrypoint-check` en `e2e/`: arranca la imagen del API de una pila con
  otras variables (un comando propio, el `migrate deploy` del README, ninguna URL, un pool que no
  sirve, solo la del dueño, un usuario propio, `APP_DB_USER` y `APP_DB_PASSWORD`) y comprueba cada
  arranque; la integración continua lo corre en la suite `fresh`. `npm run stack:up` y
  `npm run stack:upgrade` comprueban además el usuario con el que se conecta el API, y
  `npm run stack:backup-check`, que el respaldo no traiga permisos.
- Espacios, la base para que una instalación tenga varios equipos separados
  ([docs/multi-tenant.md](docs/multi-tenant.md), fase 1B): cada caso, catálogo, configuración y
  preferencia guarda su espacio (`spaceId`), en la tabla nueva `Space`, y lo que es de toda la
  instalación va en `InstanceSetting`. Después de actualizar hay un solo espacio, «Espacio 1», con
  todos los datos, y nada cambia para quien usa la aplicación.
- `GET /api/tickets/by-code/:code` responde un caso por su código (`SOP-00012`, `sop-12`, `12`…),
  igual que `GET /api/tickets/:id`, o el 404 "El caso no existe". Cada caso que responde el API trae
  además su `number`.
- `npm run test:db` prueba también los espacios contra PostgreSQL: las claves de dos columnas, el
  trigger que impide cambiar de espacio, el nombre repetido de un catálogo, la numeración de los
  casos con altas a la vez, y los archivos de los adjuntos y el logo de cada espacio.
- Variante `many-cases` del fixture de la v1 (20 000 casos más), con su propia pasada de la suite
  `upgrade`, también en la CI, y `npm run fixture:v1 -- --variants`, que escribe de nuevo solo las
  variantes del fixture y lo que agrega cada una.
- El API sabe en qué espacio trabaja cada solicitud, y lee y escribe los datos de un equipo solo en
  ese espacio ([docs/multi-tenant.md](docs/multi-tenant.md), fase 1C); lo que corre fuera de una
  solicitud (el arranque, el aviso en vivo, el logo de la pantalla de ingreso) nombra el suyo. Nada
  cambia para quien usa la aplicación.
- `npm run test:db` prueba también ese contexto contra PostgreSQL (`tenant-context` y
  `guc-defaults`), y una prueba e2e nueva, `tests/uploads-space.spec.ts`, comprueba que los archivos
  que se suben, también los que llegan lentos y en trozos, quedan en el espacio de la solicitud.
- Superadministrador: la cuenta de quien administra la instalación, que los demás administradores no
  pueden cambiar (ver **Cambiado**). Es el usuario de `ADMIN_USERNAME`, y lo marca el arranque.
- Roles y membresías, la base para que un usuario tenga un rol en cada espacio
  ([docs/multi-tenant.md](docs/multi-tenant.md), fase 1D): las tablas `SpaceRole` y `Membership`,
  con los roles Administrador y Agente de siempre, y 11 permisos. La sesión (`GET /api/auth/me` y el
  ingreso) trae además `space`, `spaceRole`, `permissions`, `superadmin` y `viaSuperadmin`;
  `GET /api/users`, `spaceRole`, `superadmin` y `assistant`; y `GET /api/roles` lista los roles.
  `role` sigue donde estaba en las respuestas (ver **Cambiado**).
- `npm run test:db` prueba también los roles, las membresías y lo que el arranque hace con los
  usuarios (`memberships` y `accounts`); una prueba e2e nueva, `tests/roles-space.spec.ts`, que
  nadie toma la cuenta del superadministrador; y un `accounts.spec.ts` nuevo en las suites `fresh` y
  `upgrade`, las cuentas de una instalación nueva y el rol, el estado y las sesiones de cada usuario
  de la v1. `upgrade` tiene una pasada más en la CI (`no-active-admin`).
- Auditoría ([docs/multi-tenant.md](docs/multi-tenant.md), fase 1E): la tabla `AuditLog` guarda quién
  hizo qué, cuándo y desde qué dirección y navegador: los ingresos y los fallidos, los bloqueos, los
  cambios de contraseña, de usuarios, de catálogos y de configuración, las importaciones, las
  exportaciones, los casos eliminados y lo que el arranque hace con los usuarios de `ADMIN_USERNAME` y
  `MCP_USERNAME`. La base de datos no deja cambiar ni borrar sus filas. No guarda contraseñas ni
  claves. Cómo verla está en el README (**Auditoría**).
- `npm run test:db` prueba también la auditoría (`audit`): que nadie cambia una fila, tampoco el dueño
  de la tabla, y quién puede escribir las de toda la instalación; que dos ediciones de lo mismo a la vez
  dejan cada una la suya (`concurrent-edits`); y que la lista de casos y la campana responden recién
  importados miles de casos (`large-import`).
- Seguridad por filas de PostgreSQL ([docs/multi-tenant.md](docs/multi-tenant.md), fase 1F): la
  migración `20261215160000_row_level_security` la activa en las tablas con los datos de un equipo, en
  la de los usuarios y en la de la auditoría (ver **Seguridad**). Nada cambia para quien usa la
  aplicación, ni para quien entra a la base de datos como `support`.
- `npm run test:db` prueba también la seguridad por filas (`rls`), tabla por tabla, y falla si una
  tabla nueva con datos de un espacio no la tiene. Las demás pruebas de `npm run test:db` que pasan
  por los servicios del API se conectan con su usuario, al que esas políticas alcanzan.
- Pruebas e2e nuevas: `tests/audit.spec.ts`, la fila que deja cada acción en la auditoría, y
  `database-rules.spec.ts` en las suites `fresh` y `upgrade`, la seguridad por filas y la auditoría en
  la base de datos de una instalación nueva y en la de una v1 actualizada. `npm run stack:backup-check`
  comprueba además que el respaldo traiga la auditoría.
- `npm run stack:upgrade` acepta `--admin-username <usuario>`, el `ADMIN_USERNAME` de la instalación
  de la que sale la copia.
- Sesión en varios espacios, en el API ([docs/multi-tenant.md](docs/multi-tenant.md), fase 2): quien
  está en varios elige uno al ingresar, y cada petición dice el suyo en `X-Space`. Sin esa cabecera,
  el API trabaja en el único espacio del usuario, como hasta ahora, y responde 409 `SPACE_REQUIRED` a
  quien tiene varios. Rutas nuevas: `GET /api/auth/spaces`, `POST /api/auth/space`,
  `POST /api/auth/session` y `POST /api/auth/logout`. El ingreso acepta `space` y responde además
  `space`, `spaces` (solo si hay que elegir) y `multiSpace`, que está también en
  `GET /api/auth/me`. La auditoría anota cada entrada a un espacio (`auth.space_entered`).
- Varios espacios, en la web: quien está en varios elige uno al ingresar y pasa a otro con «Cambiar
  de espacio»; el menú dice en cuál está, y a un superadministrador, además, un aviso con «Salir del
  espacio». Desde el segundo espacio, las direcciones llevan el suyo (`/o/equipo-norte/casos`), así
  que dos pestañas pueden estar en dos, y las de antes (`/casos`…) siguen sirviendo. Con un solo
  espacio nada de eso aparece: las direcciones, los textos y las pantallas son los de siempre.
- El enlace a un caso puede llevar su código, `/casos?caso=SOP-00012`, y así son los de la campana.
  Uno guardado con el id sigue sirviendo.
- `GET /api/branding/space`, el logo del espacio de quien lo pide. `GET /api/branding`, sin sesión,
  da el del equipo mientras haya un solo espacio en uso, y ninguno si hay más: la pantalla de
  ingreso es de todos.
- Variables opcionales `EVENTS_MAX_STREAMS`, `NGINX_API_RATE_LIMIT`, `NGINX_LOGIN_RATE_LIMIT`,
  `NGINX_MAX_CONNECTIONS` y `AI_ALLOWED_HOSTS` (ver **Seguridad**, y **Configuración** en el README).
- Crear y administrar espacios, con el API y solo para un superadministrador: `GET` y
  `POST /api/admin/spaces`, `PATCH /api/admin/spaces/:id` para suspender uno o volver a abrirlo, y
  `PUT` y `DELETE /api/admin/spaces/:id/members/:userId` para sus miembros. Todo queda en la
  auditoría. Un espacio nuevo empieza sus casos en `SOP-00001`, y los que ya había siguen su
  numeración sin repetir ni reordenar ningún código. Antes de crear el segundo, lee **Espacios y
  superadmin** en el README.
- Cada caso de `GET /api/tickets` trae `createdByName`, el nombre de quien lo registró, también si ya no
  está en el equipo.
- Consola de superadmin en `/consola` ([docs/multi-tenant.md](docs/multi-tenant.md), fase 3), para
  crear, renombrar, suspender y eliminar espacios, elegir el predeterminado, manejar a todos los
  usuarios de la instalación y preparar el asistente MCP de cada espacio. Con un solo espacio, lo único
  nuevo es la entrada «Consola» en el menú de la cuenta del superadministrador: los administradores y
  los agentes no ven ningún cambio. Cómo se usa, en **Espacios y superadmin** del README.
- Eliminar un espacio borra todo lo que tenía, en segundo plano, y sigue donde iba si el API se
  reinicia. Se conservan las cuentas de sus usuarios, la auditoría y los respaldos de antes.
- Un superadministrador puede nombrar a otros, y poner a cualquiera una contraseña temporal. Quien
  ingresa con una contraseña que le dieron en la consola tiene que cambiarla por una suya antes de hacer
  otra cosa. El último superadministrador que puede ingresar no se puede quitar ni desactivar.
- Un usuario asistente por espacio, con una contraseña al azar que se muestra una sola vez y un archivo
  `soporte-<espacio>.env` para su servidor MCP (`SUPPORT_ENV_FILE`).
- Las rutas de la consola, solo para un superadministrador: `PATCH /api/admin/spaces/:id` acepta
  `name`; `PUT /api/admin/default-space`; `DELETE /api/admin/spaces/:id`, con su nombre escrito;
  `GET /api/admin/spaces/:id/roles`; `GET` y `POST /api/admin/users`, `PATCH /api/admin/users/:id` y
  `POST /api/admin/users/:id/password`; y `GET /api/admin/assistants` y
  `/api/admin/spaces/:id/assistant`. `GET /api/admin/spaces` dice además cuántos miembros y casos tiene
  cada espacio, cuál es el predeterminado y cuál se está eliminando.
- `npm run test:db` prueba también los espacios como los maneja un superadministrador (`admin-spaces`),
  con casos que se registran justo mientras se crea el segundo, la eliminación de uno, cortada en
  cualquier punto y con otro al lado que no cambia en nada (`space-purge`), los usuarios, los
  superadministradores y los asistentes que maneja la consola (`admin-accounts`), y las API keys de la IA
  ligadas a su espacio (`ai-keys`). `space-purge` falla si una tabla nueva con datos de un espacio no
  está en lo que se borra al eliminarlo.
- Prueba e2e nueva, `superadmin-console`, de la consola y del cambio obligatorio de la contraseña. Las de
  accesibilidad, tamaños de pantalla, pantallas bajas y cabeceras de seguridad recorren también esas
  pantallas.
- Roles propios de un espacio ([docs/multi-tenant.md](docs/multi-tenant.md), fase 4; README, **Roles y
  permisos**): además de Administrador y Agente, que no cambian, un equipo tiene los que necesite, hasta 50
  en total, cada uno con los permisos que se elijan entre los 11. Se crean en **Configuración > Roles**, una
  pestaña nueva, y se dan en **Usuarios**, donde el rol de cada persona es ahora un select. En el API,
  `POST /api/roles` con `{"name": "…", "permissions": […]}`, `PATCH` y `DELETE /api/roles/:id`, para quien
  tiene `usuarios.gestionar`. Un cambio vale al momento para todos los que tienen el rol, sin ingresar de
  nuevo, y uno que alguien tiene no se puede eliminar (409). Quien administra a los usuarios sin ser
  administrador no puede dar, ni cambiar en nadie, más de lo que su propio rol permite. La auditoría anota
  cada rol que se crea, se cambia y se elimina (`roles.…`).
- Cada pantalla muestra solo lo que el rol de la persona deja hacer: el menú, las pestañas de
  Configuración, los botones y los estados a los que puede pasar un caso. Un caso que no puede cambiar se
  lee como texto, sin campos. Quien no ve los casos entra a la primera pantalla que le corresponde, sin
  que la aplicación pida ninguno, y si abre el enlace de uno, un aviso lo dice. Cuántos casos tiene cada
  empresa, cada responsable y cada tipo de soporte (`tickets`, en el API) solo lo recibe quien ve los casos o el
  dashboard, o edita los catálogos.
- En **Usuarios**, la fila de quien trabaja también en otro espacio ya no ofrece a un administrador cambiar su
  nombre ni su contraseña, que el API rechaza con un 403. `GET /api/users` lo dice en `accountEditable`, y en
  `accountActive` si la cuenta no está desactivada en todos los espacios.
- Los permisos de un caso se piden por lo que cambia: `casos.cerrar` para resolverlo o volver a abrirlo,
  `casos.archivar` para archivarlo, `casos.editar` para lo demás. Valen igual al registrarlo y al
  importarlo: una fila que ya viene Resuelta se rechaza si quien importa no puede cerrar casos, y crear los
  nombres que faltan en los catálogos pide `catalogos.editar`. Los administradores y los agentes tienen
  todos esos permisos: no notan nada.
- `DELETE /api/users/:id/membership` quita a alguien del espacio. Su nombre queda en lo que hizo, su cuenta
  y sus demás espacios no cambian, y un superadministrador lo puede agregar otra vez desde la consola. En
  **Usuarios** es **Quitar del espacio**, un botón que solo está cuando la instalación tiene varios.
- `npm run test:db` prueba también los roles de un espacio (`space-roles`): que nadie reciba un rol que se
  está eliminando, ni cree un usuario después de que a su rol le quitaron el permiso.
- Visor de la auditoría ([docs/multi-tenant.md](docs/multi-tenant.md), fase 5). **Configuración > Auditoría**,
  para los administradores de un espacio, y **Consola > Auditoría**, para los superadministradores, que ven la
  de todos los espacios y la de la instalación, con lo que ocupa la tabla. Cada evento dice en español quién
  hizo qué, con sus datos al abrirlo, y se filtra por fechas, por persona, por lo que hizo y, en la consola,
  por espacio. En el API, `GET /api/audit` y `GET /api/admin/audit`, cada una con `/actors`: solo leen, y no
  hay ninguna ruta que cambie o borre un evento.
- Alertas (README, **Alertas**): muchos ingresos fallidos de un mismo usuario o desde una misma dirección, un
  superadministrador que entra a un espacio que no es suyo, un cambio de superadministradores, también el que
  hace el arranque, y un espacio suspendido o eliminado. Los administradores del espacio las ven en la campana, que las cuenta, y los
  superadministradores, en la consola; cada quien las marca como leídas. Sin ninguna, nada cambia en la
  pantalla. Un ataque desde muchas direcciones, o con muchos nombres, da unas pocas alertas y una que dice
  cuántos son, sin sacar de la lista a las demás. `ALERT_USER_FAILURES`, `ALERT_ADDRESS_FAILURES` y `ALERT_WINDOW_MINUTES` dicen desde cuántos
  ingresos fallidos, y `ALERT_WEBHOOK_URL`, con `ALERT_WEBHOOK_ALLOWED_HOSTS` si está en la red interna, a
  dónde enviarlas además.
- `npm run test:db` prueba también lo que se lee de la auditoría (`audit-viewer`, con 100 000 filas) y las
  alertas (`alerts`). En `e2e/`, `tests/roles-permissions.spec.ts` reemplaza a `tests/roles.spec.ts` y
  recorre lo que ve y puede hacer cada rol; `tests/audit.spec.ts` prueba también las dos pantallas de la
  auditoría, y `tests/alerts.spec.ts`, nueva, las alertas en la campana, en la consola y en un webhook de
  mentira que la pila de pruebas tiene ahora (`webhook`).
- Exportar un espacio entero en un archivo, e importarlo como un espacio nuevo en esta instalación o en otra
  ([docs/multi-tenant.md](docs/multi-tenant.md), fase 6; README, **Exportar un espacio** e **Importar otra
  instalación como espacio**): casos con su código, observaciones, historial, fechas, autores, adjuntos,
  catálogos, configuración, roles y usuarios. También se importa el respaldo de una instalación 1.0.0, así que
  varias, una por equipo, pueden quedar en una. Se puede cifrar con una frase de paso, y solo así lleva las
  contraseñas, sin las de los superadministradores; las API keys de la IA no viajan nunca. Lo que falla a la mitad no deja nada. Cada una queda en la
  auditoría, y una exportación da una alerta.
  - En **Consola > Espacios**: **Exportar** en la fila de cada uno, e **Importar instalación**, que muestra lo
    que trae el archivo y pregunta quién es cada usuario antes de escribir nada. Un archivo de hasta 20 GB
    se sube por partes y, si se corta, sigue desde donde iba.
  - Uno más grande se copia en la carpeta `importar/` del proyecto, o en la de `IMPORT_DIR` (nueva y
    opcional), que el API solo lee.
  - Desde la terminal, con `node dist/cli.js` en el contenedor del API: `space:list`, `space:export` y
    `space:import`.
- Varios servidores MCP a la vez, uno por espacio ([docs/multi-tenant.md](docs/multi-tenant.md), fase 7; README,
  **Varios espacios**): cada uno trabaja en el de `SUPPORT_SPACE`, o en el de `MCP_SPACE` del archivo de
  `SUPPORT_ENV_FILE`, que ya lo trae el que descarga la consola. Con un usuario que está en varios y sin esa
  variable, no hace nada y dice cuáles son. Si pasan a su usuario a otro espacio mientras trabaja, lo dice y
  no hace nada más hasta que se reinicie.
- `npm run test:db` prueba también esos paquetes y el respaldo de la v1.0.0 (`space-package`), y las rutas de
  la consola con las que se exporta y se importa (`space-transfer`). En `e2e/`, `tests/space-import.spec.ts` y
  `tests/mcp-space.spec.ts`, y `npm run fixture:package`, que hace el paquete que importan; hace falta
  `npm ci` también en `mcp/`.
- Pruebas e2e nuevas: `spaces-isolation` (nada de un espacio se ve, se encuentra ni se cambia desde
  otro), `space-selector`, `session-cookie`, `limits` y `mcp-version`; y `single-space`, en las
  suites `fresh` y `upgrade`, que una instalación con un solo espacio muestra lo mismo que la v1. La
  suite principal corre ahora con un segundo espacio, que crea el proyecto `setup`.

### Cambiado

- El servidor MCP pasa a la versión 2.0.0. Una configuración anterior sigue igual, sin cambiar nada, mientras
  haya un solo espacio. Lo que el API responde sobre un espacio (que hay que elegir uno, que está suspendido o
  que ya no es del usuario) le llega al asistente como es, y no se reintenta.
- La guía de estilo propia (`api/assets/estilo-respuestas.local.md`) vale solo en el espacio predeterminado,
  para la IA de la aplicación y para los asistentes; los demás espacios usan la general. Con un solo
  espacio, nada cambia.
- La pregunta de confirmar se desplaza cuando no cabe en la pantalla: con un nombre largo en una pantalla
  muy baja, o al 400 % de zoom, sus botones quedaban fuera.
- La imagen del API trae el cliente de PostgreSQL 17, que lee los respaldos de la v1.0.0 (8 MB más).
- En `e2e/`, `npm test` corre solo la suite principal, `chromium`, y `npm run test:ui` muestra solo
  esa; antes corrían todas las pruebas. `fresh` y `upgrade` se corren con `npm run test:fresh` y
  `npm run test:upgrade`, cada una sobre una pila hecha para ella.
- Los archivos de cada pila de pruebas llevan el nombre de su proyecto de Docker Compose:
  `e2e/.stack.env` y `e2e/.auth/` pasan a `e2e/.stack.<proyecto>.env` y `e2e/.auth-<proyecto>/`.
  Una pila levantada antes del cambio se sigue encontrando: `stack.mjs` renombra su `.stack.env`.
- `npm run stack:down` y `npm run stack:up` se niegan a tocar un proyecto de Docker que no sea una
  pila de pruebas (con la etiqueta `soporte.e2e=true`, o con su `.stack.<proyecto>.env`), y los
  valores del `.env` de una pila se escriben para que Docker Compose no expanda un `$`.
- El ingreso como administrador con el que empiezan las pruebas ya no es el `globalSetup` de
  Playwright sino un proyecto `setup` (`support/admin.setup.ts`), del que solo depende `chromium`.
- `prisma` y `@prisma/client` quedan en la línea 6.19 (`~6.19.3`, antes `^6.19.3`): Prisma 7 saca
  `directUrl` del esquema, y el paso a esa versión se revisa después de la 2.0.0.
- El API se conecta a PostgreSQL con un usuario propio (`support_app`, o el de `APP_DB_USER`), que
  no es dueño de ninguna tabla ni tiene SUPERUSER ni BYPASSRLS. El arranque del contenedor
  (`api/docker-entrypoint.sh`) aplica las migraciones como dueño (`support`), prepara ese usuario en
  cada inicio y solo entonces inicia el API, conectado como él. Una instalación que se actualiza no
  cambia su `.env`: la contraseña sale de `APP_SECRET`. Una con un `docker-compose.yml` propio que
  solo le da al API la `DATABASE_URL` del dueño sigue funcionando así, con un aviso en el log,
  siempre que el servicio `api` corra el arranque de la imagen: un `command:` propio (como el
  `migrate deploy && node dist/main.js` de antes) tiene que pasar a `sh docker-entrypoint.sh`,
  porque el CLI de Prisma ya no corre con una sola de las dos URLs (error P1012).
- El API usa como máximo 10 conexiones a la base de datos, y una solicitud espera hasta 10 s a que
  se libere una (antes, Prisma abría hasta el doble de los núcleos de la máquina más una). Una
  consulta del API se corta a los 30 s y una transacción abierta sin actividad, a los 60 s; una
  importación tiene hasta 120 s por consulta.
- Los respaldos ya no guardan permisos (`pg_dump --no-privileges`), y **Restaurar** del README usa
  `pg_restore --no-privileges` y termina comprobando el API y su log. El `migrate deploy` a mano de
  "Pasar a Docker" pasa a `docker compose run --rm --no-deps api sh docker-entrypoint.sh --migrate-only`,
  que aplica las migraciones con el `docker-compose.yml` nuevo y con uno anterior, sin iniciar el API.
- Si la base de datos le niega un permiso al API (SQLSTATE 42501), la respuesta es el 404 "El
  registro no existe" y el log del API lo registra como error, con el método, la ruta y lo que dijo
  PostgreSQL, que nombra la tabla; antes llegaba como un 500.
- En desarrollo, `api/.env` lleva dos URLs: `DIRECT_DATABASE_URL`, la del dueño de las tablas, para
  las migraciones, y `DATABASE_URL`, la de `support_app`, para el API. Un `api/.env` anterior
  necesita las líneas nuevas de `api/.env.example`: sin `DIRECT_DATABASE_URL`, `npm run db:migrate`
  falla con P1012.
- `npm run test:db` necesita un PostgreSQL que pida contraseña y una conexión de superusuario, y el
  servicio `postgres-test` de la integración continua pide contraseña (SCRAM) en lugar de confiar
  en toda conexión. Con un `api/.env` presente, necesita `DIRECT_DATABASE_URL` y `DATABASE_URL`
  de prueba, las dos.
- El desarrollo en local necesita Node.js 22.9 o posterior (`engines` de `api/package.json`).
- La migración `20261209120000_spaces` pasa todo lo que hay al espacio 1. Los nombres de los
  catálogos, los números de los casos y las filas de configuración, SLA, IA y preferencias pasan a
  ser únicos dentro de cada espacio, y una fila solo puede apuntar a otra de su espacio. En la base
  de datos, un módulo en uso o con submódulos ya no se puede borrar (antes los casos y los
  submódulos quedaban sin él); el API nunca borra un módulo, así que en la aplicación no cambia.
- El código de un caso sale de su número dentro del espacio (`Ticket.number`), no de su id.
  Mientras haya un solo espacio, el número es el id: los códigos no cambian.
- Los adjuntos se guardan en una carpeta por espacio, `UPLOAD_DIR/<espacio>/` (`/data/uploads/1/`
  en Docker, `api/uploads/1/` en desarrollo). Al arrancar, el API pasa ahí los que siguen sueltos
  en la carpeta de adjuntos; mientras tanto, la aplicación los encuentra igual.
- El servicio de respaldos copia los adjuntos a `backups/adjuntos/<espacio>/` y conserva las copias
  sueltas de antes en `adjuntos/`, enlazadas en `adjuntos/1/` sin ocupar el doble de disco (o
  copiadas, con un aviso, si la carpeta no admite enlaces). Antes de su primer respaldo espera a que
  el API responda. **Restaurar** del README copia la carpeta `adjuntos/1`.
- El servidor MCP busca los casos por su código (`GET /api/tickets/by-code/:code`) en lugar de leer
  los dígitos del código como id, no hace nada si el API responde con otro caso, y envía
  `X-Soporte-Client: mcp/2` en cada petición. Sigue funcionando con un API v1.0.0, y un servidor MCP
  anterior sigue funcionando con este.
- `GET /api/branding/logo?v=<versión>` busca el logo por su versión (`Space.logoHash`), que el API
  completa al arrancar.
- `npm run stack:upgrade` dice cuánto tardó la actualización frente al tiempo que da el healthcheck
  del api, avisa si pasa de dos tercios y, si el API no arranca, dice si se pasó.
  `npm run stack:backup-check` comprueba además las carpetas por espacio, los enlaces a las copias
  de antes y que el servicio espere al API. El job `upgrade` de la CI tiene 40 minutos.
- "Pasar a Docker los datos de la base de desarrollo", en el README, carga los datos con
  `pg_dump --inserts --on-conflict-do-nothing`: las migraciones ya crean el espacio de la
  instalación, y sin esas opciones la carga se detendría en él.
- La migración `20261214120000_space_guc_defaults` cambia el default de `spaceId` en las 14 tablas
  de un espacio: una fila que se escribe sin espacio toma el de su transacción (`app.space_id`), y
  sin él la base de datos la rechaza; antes iba al espacio 1. Un `INSERT` a mano en esas tablas
  tiene que dar su `spaceId`.
- Si el API no consigue a tiempo una conexión a la base de datos (todas ocupadas por más de
  `DB_POOL_TIMEOUT`), o una consulta se pasa del tiempo que tiene, responde 503; antes era un 500.
  Una consulta, o un cambio que se deshizo entero, dice «El sistema está ocupado con otra operación y
  no se guardó nada», como ya lo hacía una transacción que se pasa de su tiempo. Un cambio que pudo
  quedar guardado antes de la falla dice «El sistema está ocupado y no pudo terminar la operación.
  Revisa si el cambio quedó guardado antes de intentarlo de nuevo.», para no guardarlo dos veces.
  Esos 503 quedan en el log del API como aviso, con la ruta y la causa, también el de una
  importación que se pasa de su tiempo. Una escritura que deja sin valor una columna obligatoria,
  como el espacio, queda además en el log del API como error.
- Lo que una solicitud pide a la base de datos en varias consultas (la lista de casos, la campana, el
  alta y la edición de un caso con sus catálogos, la plantilla de importación) va en una sola
  transacción, por una sola conexión. Las lecturas con las que una importación compara la hoja van
  en una, y la escritura de los casos en otra, nunca las dos a la vez. Las lecturas agrupadas, las de
  la importación también, tienen 30 s por cada una, lo que tenía cada una suelta, porque en la
  transacción corren una tras otra. Cada sentencia de una transacción se corta, a más tardar, el
  tiempo de la transacción después de empezar (30 s si es menor; en la escritura de una importación,
  120 s), y no sigue ocupando la conexión hasta terminar.
- Al arrancar, el API pasa cada adjunto que sigue suelto en la carpeta de adjuntos a la carpeta del
  espacio de su caso, y solo los que ningún adjunto nombra a la del espacio por defecto (mientras hay
  un solo espacio, es la misma).
- En `api/`, los servicios usan `TenantPrisma` en lugar de `PrismaService`, las rutas que reciben
  archivos declaran sus interceptores con `@Uploads`, y las pruebas corren dentro de un espacio
  (`inSpace`, `fakeTenantPrisma` de `src/common/testing.ts`); `npm test` falla si `PrismaService`
  aparece fuera de los archivos que lo necesitan, o si una consulta se llama de forma encadenada.
  Ver CONTRIBUTING.
- Una solicitud `HEAD` (o `OPTIONS`) cuenta como lectura: ya no avisa de un cambio a los demás
  navegadores.
- **Otro administrador ya no puede cambiar la contraseña, el nombre, el estado ni el rol del
  superadministrador**, el usuario de `ADMIN_USERNAME`: en Usuarios ve su fila sin botones, y el API
  responde 403 «Solo un superadministrador puede cambiar esta cuenta.». Con el rol fijo del asistente
  y los dos nombres de usuario reservados (más abajo), es lo único que un equipo nota de esta fase,
  además de que el primer arranque crea el usuario de `ADMIN_USERNAME`, como administrador y
  superadministrador, si todavía no existe, aunque el equipo ya tenga administradores. Si
  el superadministrador olvida su contraseña, se recupera desde el servidor (README, **Usuarios y
  roles**).
- La migración `20261215120000_roles_memberships` pasa el rol de cada usuario a su membresía del
  espacio 1 y quita `User.role`. Nadie pierde su rol, su estado ni su sesión abierta. "Desactivar", en
  Usuarios, escribe ahora la membresía; `User.active` deja fuera de toda la instalación.
- En cada arranque, los demás usuarios del servidor de PostgreSQL pierden el permiso de llamar a las
  funciones del esquema de la aplicación, y `support_app` recibe solo las que usa. Una función propia
  puesta en ese esquema necesita un `GRANT EXECUTE` para el usuario que la llame.
- Cada cambio se guarda junto con su fila de la auditoría, en una sola transacción: quedan los dos o
  ninguno. Guardar los recordatorios, que eran dos escrituras sueltas, va también en una. Dos personas
  que guardan lo mismo a la vez (una entrada de un catálogo, un usuario, la configuración) van una
  después de la otra, y la última fila dice lo que quedó. Dos proveedores de IA activados a la vez ya
  no quedan activos los dos.
- El ingreso con un usuario que trae caracteres que la base de datos no admite (el NUL) responde 400
  «El usuario tiene caracteres que no se admiten»; antes era un 500.
- Restaurar un respaldo reemplaza la auditoría por la que traía: el README dice cómo exportarla antes a
  un archivo CSV (**Auditoría**). Los pasos para restaurar terminan la base de datos con `ANALYZE`:
  sin sus estadísticas, la lista de una instalación con miles de casos puede tardar demasiado durante
  el primer minuto. "Pasar a Docker los datos de la base de desarrollo" tiene ese comando y otro, que
  deja los triggers de la auditoría como los puso la migración.
- Con la seguridad por filas, otro usuario de PostgreSQL que lee las tablas (uno para informes, por
  ejemplo) recibe `permission denied for function app_space_id` hasta que `support` le da BYPASSRLS
  (`ALTER ROLE informes BYPASSRLS;`). Y en un servidor donde el dueño de las tablas no es
  superusuario, `pg_dump` necesita otro usuario, superusuario o con BYPASSRLS (README, **Base de
  datos**).
- El arranque busca el usuario de `ADMIN_USERNAME` cuando ningún superadministrador puede ingresar, no
  ya cuando ningún administrador puede: en el primer arranque después de actualizar lo hace
  superadministrador si es un administrador activo, y lo crea si no existe. Conviene revisar
  `ADMIN_USERNAME` antes de actualizar (README, **Actualizar**).
- Al usuario asistente del MCP no se le puede dar otro rol que Agente (409), y su fila de Usuarios ya
  no ofrece «Hacer administrador»; antes se podía, y el siguiente arranque lo devolvía a agente. Los
  nombres de usuario de `ADMIN_USERNAME` y `MCP_USERNAME` no se pueden crear desde Usuarios,
  aunque nadie los use: responden el 409 de un nombre repetido.
- Si `MCP_USERNAME` nombra a un usuario que ya existía y no era el asistente, el arranque avisa en el
  log que le puso la contraseña de `MCP_PASSWORD` y el rol Agente. Al cambiar `MCP_USERNAME`, el
  asistente de antes pasa a ser un agente como los demás, al que se le puede dar otro rol.
- `GET /api/users` responde a un agente solo el `id` y el nombre de cada usuario.
- **Una contraseña nueva tiene al menos 10 caracteres** (antes, 6), no es de las más usadas ni igual
  al nombre de usuario. Las que ya existen siguen sirviendo para ingresar. Si `ADMIN_PASSWORD` o
  `MCP_PASSWORD` no cumplen eso, el API inicia igual y lo avisa en el log.
- Cinco ingresos fallidos seguidos bloquean al usuario un minuto solo para quien llega desde esa
  dirección, no ya para todos: así nadie deja fuera a otro desde su equipo. Cien en 15 minutos, vengan
  de donde vengan, lo bloquean un minuto en todas partes, menos en las direcciones desde las que ya
  ingresó (las últimas 20, hasta que el API se reinicia).
- **Otro rol, o desactivar y volver a activar a un usuario, ya no cierra sus sesiones**: el cambio
  vale desde su siguiente solicitud, sin ingresar de nuevo, la pantalla que tenga abierta se pone al
  día sola, y a quien se desactiva el API deja de atenderlo en ese momento. Una contraseña nueva las
  sigue cerrando todas.
- Al volver a ingresar después de que la sesión termina sola, cada uno sigue en la pantalla donde
  estaba, y quien abre un enlace sin haber ingresado llega a él después de ingresar; antes, los dos
  iban siempre a la lista de casos. **Salir** la cierra ahora en el API: si no responde, la sesión
  sigue abierta y un aviso lo dice; antes, la web salía igual.
- Desde que una instalación tiene dos espacios, el API responde 409 al usuario asistente si su servidor
  MCP es de la versión 1 y pide un caso o un adjunto por su id: leía el id del código, y con varios
  espacios sería el de otro caso. Hay que actualizarlo antes de crear el segundo espacio; con uno solo,
  sigue funcionando igual.
- El API no arranca si la carpeta de adjuntos tiene archivos de un espacio que no está en la base de
  datos (un respaldo restaurado de antes de crearlo), ni si hay más de un espacio y se conecta como un
  superusuario o con BYPASSRLS. Con un solo espacio, lo segundo sigue siendo un aviso en el log.
- El nginx de la web pasa al API el `Host` con su puerto, y un proxy propio delante de la web tiene que
  pasarlo también, o decirlo en `X-Forwarded-Host` (README, **Acceso desde otras máquinas**).
- **La IA de un servidor compatible de la red interna necesita `AI_ALLOWED_HOSTS`**: el API ya no
  llama a una dirección de la propia máquina, de los demás contenedores ni de la red si no está ahí.
  Sin la variable, Docker Compose deja pasar un Ollama de la misma máquina
  (`host.docker.internal:11434`). Cualquier otro servidor propio deja de funcionar al actualizar
  hasta que se agregue. Los proveedores de internet siguen igual.
- El nginx de la web acepta hasta 1 MB por solicitud, salvo en las rutas que reciben archivos (151
  MB para adjuntos e importación, 34 MB para la IA y el logo); antes, 151 MB en todas.
- Lo que cada persona elige en su navegador (las columnas, los filtros a la vista) se guarda por
  espacio.
- La sesión (`GET /api/auth/me` y el ingreso) trae además `mustChangePassword`: quien tiene una
  contraseña que le dio un superadministrador la cambia antes de hacer nada más, y hasta entonces las
  demás rutas le responden 403 `PASSWORD_CHANGE_REQUIRED`. Una que pone un administrador en Usuarios
  sirve como siempre.
- El usuario asistente de `MCP_USERNAME` sigue en el espacio donde está aunque otro pase a ser el
  predeterminado. En el arranque vuelve al predeterminado solo si no está en ninguno; antes, uno al que
  habían sacado de su espacio seguía fuera.
- `POST` y `PATCH /api/users` reciben el rol en `roleId`, el id de uno de los que lista `GET /api/roles`,
  y ya no su nombre en `role` (400). Las respuestas siguen trayendo `role`: `ADMIN`, `AGENT` o, con un rol
  propio del espacio, `null`. Un usuario que se crea sin `roleId` sigue siendo Agente.
- Un `PATCH /api/tickets/:id` que no cambia nada del caso no cuenta como movimiento, y el caso sigue
  olvidado si ya lo estaba; antes, sí contaba. La web solo envía los campos que cambiaron.
- En `api/`, cada ruta declara quién puede usarla con un decorador de `src/common/auth.ts` (`@Member`,
  `@Permission`…), en lugar de `@AdminOnly` solo en algunas; en `web/`, `Auth.can('<permiso>')`
  reemplaza a `Auth.isAdmin()`. Ver CONTRIBUTING.

### Seguridad

- Cada API key de la IA queda cifrada junto con su espacio y su proveedor: quien pueda escribir en la
  base de datos, pero no tenga el `APP_SECRET`, ya no puede pasarle a un equipo la de otro. El primer
  arranque vuelve a cifrar las que había, sin que nadie las escriba de nuevo; una que no se puede leer
  queda como está, con un aviso en el log. Una versión anterior del API no lee las nuevas: para volver a
  ella se restaura el respaldo de antes, como siempre.
- La base de datos separa por sí misma los datos de cada espacio: aunque una consulta del API olvide
  el suyo, solo ve y escribe las filas del espacio en el que trabaja la solicitud, y sin ninguno, no ve
  ninguna. Tampoco deja que el API, fuera del arranque, nombre o quite un superadministrador, borre un
  usuario, ni que un administrador cambie la cuenta de un superadministrador o la de quien también está
  en otro espacio. Una instalación cuyo API se conecta todavía como el dueño de las tablas, con solo su
  `DATABASE_URL`, no tiene esta protección: el log lo avisa.
- A quien le quitan la administración de los usuarios, lo desactivan o le ponen otra contraseña no le
  queda nada a medio hacer en **Configuración > Usuarios**: lo que pidió y todavía no se había guardado
  se rechaza. Antes, una cuenta que estaba creando en ese momento quedaba hecha.
- Revisión de dependencias: Dependabot propone cada semana las actualizaciones de npm, de las
  imágenes de Docker y de las acciones de GitHub, y la CI corre `npm audit` y escanea las imágenes
  construidas. Las versiones de Node, PostgreSQL y nginx se cambian a mano: Dependabot no propone
  la siguiente rama estable de nginx, que sale cada abril, como tampoco la versión mayor de Node.
- Una regla de ESLint en `api/` rechaza `$queryRawUnsafe`, `$executeRawUnsafe` y `Prisma.raw`: el
  SQL escrito a mano pasa siempre sus valores como parámetros.
- Otra regla de ESLint en `api/` rechaza `connect` y `connectOrCreate` de Prisma, que con las claves
  de dos columnas copiarían el espacio de la fila conectada, aunque sea de otro. La base de datos
  rechaza además una referencia a una fila de otro espacio, y todo cambio del espacio de una fila.
- El API solo lee, mueve o borra el archivo de un adjunto si su nombre es uno de los que él mismo
  genera: un nombre con `..` o con una ruta, que solo una edición a mano de la base de datos podría
  dejar, nunca sale de la carpeta de su espacio.
- Dependencias con vulnerabilidades altas o críticas conocidas, actualizadas: en `api/`,
  `deepmerge-ts` y `effect` (del CLI de Prisma) y `unzipper` (de exceljs), con `overrides` en
  `package.json` mientras los paquetes que los traen no pidan la versión corregida; en `mcp/`,
  `cross-spawn`.
- `npm run stack:upgrade` no usa una copia de una base real, sus adjuntos ni su `APP_SECRET` si
  están dentro del repositorio en una ruta que `.gitignore` no excluye.
- La imagen del API ya no trae npm, npx, corepack ni yarn: el npm de la imagen base arrastra
  paquetes con vulnerabilidades altas y críticas, y nada lo usa al ejecutar. Al arrancar, el API
  aplica las migraciones con `node node_modules/prisma/build/index.js migrate deploy`; un comando de
  Prisma dentro de su contenedor se corre igual, no con `npx prisma`. La imagen web actualiza sus
  paquetes de Alpine al construirse.
- El proceso del API no recibe la URL del dueño de las tablas ni `APP_DB_PASSWORD` (`docker exec` y
  `docker inspect` siguen mostrando la configuración del contenedor), ni el certificado de cliente
  o las `options` de esa URL; la de su usuario le llega por el entorno, nunca en una línea de
  comandos. A PostgreSQL solo llega un verificador SCRAM-SHA-256 de la contraseña de su usuario,
  nunca la contraseña. El log del API avisa si se conecta como superusuario o con BYPASSRLS.
- El arranque del API se detiene si su usuario de PostgreSQL no sirve: con CREATEROLE, CREATEDB o
  REPLICATION, dueño de la base, del esquema o de una tabla (o miembro de quien lo es), miembro de un
  usuario con SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE o CREATEDB, o miembro de `pg_read_all_data`,
  `pg_write_all_data`, `pg_maintain`, `pg_read_server_files`, `pg_write_server_files` o
  `pg_execute_server_program`. Le quita los permisos de más que tuviera (también CREATE en el
  esquema y en la base de datos, y privilegios por defecto, también los dados para todos los
  esquemas), comprueba conectado como él que tiene exactamente los del API, y avisa en el log de
  otros usuarios con permisos sobre las tablas. En producción, su contraseña sigue las reglas de los
  demás secretos. `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT` tienen que ser un número entero desde
  1, y se comprueban antes de aplicar las migraciones, también cuando `DATABASE_URL` es la del
  dueño. En la `DATABASE_URL` del dueño de una instalación de antes, el arranque solo avisa de un
  valor que Prisma acepta, como `0`, y se detiene con uno que no es un número entero, como `diez`.
- `docker-compose.yml` baja las imágenes base en cada construcción (`pull: true`), y **Actualizar**
  del README baja también la de PostgreSQL (`docker compose pull db`) y construye las imágenes de
  cero (`docker compose build --pull --no-cache`, luego `docker compose up -d`): una actualización
  recibe los mismos arreglos que revisa la integración continua. La reversión del README también
  construye de cero.
- El API no corre una consulta de los datos de un equipo sin saber de qué espacio es: sin el
  contexto de una solicitud, o en uno sin espacio, lanza un error antes de llegar a la base de datos,
  y una fila que nombra otro espacio no se escribe. Una consulta de los usuarios o de los espacios
  no llega por sus relaciones a los datos de un equipo, con o sin espacio. Las rutas que reciben
  archivos vuelven a entrar al contexto de la solicitud después de leerlos.
- El navegador guarda la sesión en una cookie que ningún script puede leer (`HttpOnly`,
  `SameSite=Strict`, y `Secure` con HTTPS), no ya en `localStorage`, y el API acepta con ella un cambio
  solo si viene de la propia web. Los demás clientes, como el servidor MCP, siguen con su token en
  `Authorization: Bearer`. Los tokens se firman y se comprueban solo con HS256.
- El navegador no guarda las respuestas del API (`Cache-Control: no-store`), salvo el logo: con
  **Atrás** mostraba las del último espacio bajo la dirección de otro.
- Un proveedor de IA compatible no puede ser una dirección de la red interna: el API resuelve el
  nombre, revisa cada dirección (la propia máquina, la red privada, los demás contenedores, los
  metadatos de una nube), se conecta a la que revisó y no sigue redirecciones. `AI_ALLOWED_HOSTS`
  nombra los permitidos. De su respuesta lee hasta 5 MB, y cada espacio tiene como máximo 10
  solicitudes a la IA en curso (429 a la que pasa): muchas a la vez, o una respuesta muy grande,
  agotaban la memoria del API.
- El nginx de la web limita las solicitudes, los ingresos y las conexiones de cada dirección, y
  cierra la que no termina de enviar lo suyo. Los valores dejan sitio a unas 30 personas detrás de
  una misma dirección. La web no arranca con un límite que no es un número, y su log lo dice.
- Un usuario tiene como máximo 10 flujos de la actualización en vivo abiertos a la vez
  (`EVENTS_MAX_STREAMS`); el que pasa recibe 429, y los que ya tenía siguen.
- El id de algo de otro espacio responde lo mismo que uno que no existe, y un espacio ajeno, lo
  mismo que uno que no existe.
- Crear un usuario con un nombre que ya existe queda en la auditoría (`users.create_conflict`), y quien
  lo hace 10 veces en 15 minutos espera a que pasen (429): así nadie averigua a fuerza de intentos quién
  está en los otros espacios.
- Las contraseñas se guardan con bcrypt de costo 12 (antes, 10), y la de cada usuario se vuelve a
  guardar con él cuando ingresa, sin cerrar sus sesiones.
- Una ruta del API que no dice quién puede usarla se rechaza a todos, y `npm test` falla si alguna
  no lo dice. El token de una sesión ya no lleva el rol: el API lo lee de la base de datos en cada
  solicitud, como antes, y los tokens ya emitidos siguen sirviendo.

## [1.0.0] - 2026-12-08

Primera versión: una instalación para un solo equipo, con Docker Compose.

### Agregado

- Casos en una tabla, con búsqueda, filtros y columnas a elección de cada persona, y su detalle:
  prioridad, módulo, tipos de soporte, varios responsables, tiempo con cronómetro, SLA, promesa de
  entrega, observaciones, adjuntos e historial de cambios.
- Catálogos propios de empresas, responsables, módulos y tipos de soporte; archivar casos, tablero
  Kanban, avisos de casos olvidados o vencidos, y dashboard con su reporte en Excel y PDF.
- Actualización en vivo, importación de hojas de cálculo (.xlsx o .csv) con vista previa y
  exportación a Excel o PDF con los filtros activos.
- IA opcional con la API key de cada instalación (Anthropic, OpenAI, Google Gemini o un servidor
  compatible con la API de OpenAI), y un servidor MCP con su skill para asistentes de IA.
- Roles de agente y administrador, logo propio, tema claro y oscuro, diseño para teléfono y
  escritorio con el objetivo de WCAG 2.2 AA, y respaldos automáticos de la base de datos y los
  adjuntos.

[Sin publicar]: https://github.com/Nmv1968/tickets-support-application/compare/v1.0.0...develop
[1.0.0]: https://github.com/Nmv1968/tickets-support-application/releases/tag/v1.0.0
