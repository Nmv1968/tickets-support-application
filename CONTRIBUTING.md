# Cómo contribuir

Gracias por tu interés en mejorar Soporte. Esta guía explica cómo reportar un problema, proponer una
idea y enviar cambios.

## Reportar un error o proponer una mejora

Abre un issue en GitHub. Para un error, incluye:

- Qué hiciste, qué esperabas y qué pasó.
- Cómo usas la aplicación: Docker o desarrollo local, y el navegador.
- El mensaje de error, si lo hay. Con Docker: `docker compose logs api`.

Antes de pegar una captura o un log, quita los datos de tus clientes y cualquier contraseña o API key.

**Vulnerabilidades de seguridad:** no abras un issue público. Usa **Security > Report a
vulnerability** en el repositorio.

## Preparar el entorno

Sigue la sección [Desarrollo en local](README.md#desarrollo-en-local) del README. En resumen: Node.js
22.9 o posterior (`npm run db:roles` usa `--env-file-if-exists`, que llegó en esa versión),
`devdb/` para la base de datos, `api/` y `web/` cada uno en su terminal.

## Enviar cambios

1. Haz un fork y crea una rama a partir de `develop` (`main` guarda solo lo ya validado; ver
   [Ramas y versiones](#ramas-y-versiones)).
2. Haz el cambio, con sus pruebas.
3. Comprueba que todo pasa:

   ```bash
   cd api && npx tsc --noEmit -p tsconfig.json && npm run lint && npm test
   cd web && npm run lint && npx ng build && npm run test:ci
   cd mcp && npm test
   ```

   Si el cambio toca la base de datos (`api/prisma/`, una consulta escrita a mano), corre también
   `npm run test:db` en `api/`, con un PostgreSQL desechable (ver [API](#api-api)). Si toca algo
   que una persona hace en la pantalla, corre también las pruebas de extremo a extremo (ver
   [Pruebas](README.md#pruebas)): `cd e2e && npm run stack:up && npm test`, y al terminar
   `npm run stack:down`. Si toca el arranque del API, una migración o lo que se guarda, corre además
   las suites `fresh` y `upgrade` (ver
   [Pruebas de extremo a extremo](#pruebas-de-extremo-a-extremo-e2e)); si toca el arranque del
   contenedor (`api/docker-entrypoint.sh`, `api/src/db-roles.ts`, `api/Dockerfile`), también
   `node scripts/stack.mjs entrypoint-check` en `e2e/`.

4. Actualiza la documentación que el cambio toca (`README.md`, `CONTRIBUTING.md`, `mcp/GUIA.md`,
   `docs/`) y agrega su línea a [`CHANGELOG.md`](CHANGELOG.md), bajo "Sin publicar" (si la sección no
   está, créala arriba de la última versión): van en el mismo pull request que el cambio (paso 5). Lo
   que una instalación con un solo equipo nota al actualizar va además en el README, en la sección de
   esa versión.
5. Abre un pull request hacia `develop` que explique qué cambia y por qué. Si cambia algo que se
   ve, agrega una captura (con datos inventados).

Un pull request pequeño y con un solo propósito se revisa mucho más rápido que uno grande.

### Ramas y versiones

- `develop` recibe el trabajo en curso. La integración continua corre en cada push y pull request.
- `main` guarda solo lo validado: de ahí salen las versiones y las instalaciones en uso.
- `develop` pasa a `main` al [publicar una versión](#publicar-una-versión), con el visto bueno de quien
  mantiene el proyecto. Cada versión se marca con una etiqueta (`v2.0.0`), que es lo que instala y
  actualiza el README.
- Una corrección urgente sale de `main`, vuelve a `main`, se publica como `v2.0.1`, `v2.0.2`… y después
  se fusiona en `develop`.

### Publicar una versión

En `develop`, antes del pull request:

1. **Versión.** El mismo número en `api/package.json`, `web/package.json` y `mcp/package.json`, y en sus
   `package-lock.json` (`npm version 2.1.0 --no-git-tag-version` en cada carpeta cambia los dos). Mayor, si
   quien actualiza tiene que hacer algo que antes no; menor, si solo hay algo nuevo; la tercera cifra, si solo
   se corrige. El paquete de un espacio lleva la de `api/`.
2. **CHANGELOG.** "Sin publicar" pasa a ser la versión, con su fecha y el enlace a su Release al final del
   archivo. Léela como quien administra una instalación: qué hacer antes y después de actualizar, qué es
   nuevo, qué cambia y qué límites tiene. Lo que solo importó mientras se desarrollaba se quita.
3. **README.** Los `git checkout v…` de **Actualizar** y de **Actualizar el servidor MCP** nombran la
   versión nueva, y hay una sección «Actualizar a la versión…» si quien actualiza tiene que saber algo más.
4. **Capturas** de `docs/img`, si cambió alguna pantalla de las que muestran. En `e2e/`, sobre una pila
   recién hecha, que ninguna prueba usó:

   ```bash
   npm run stack:up
   npm run screenshots
   npm run stack:down
   ```

   Las hace `tests/screenshots/readme.spec.ts`, con datos inventados. Usa el Chromium completo de Playwright,
   en español; con `E2E_CHANNEL=chrome`, el Chrome instalado. Míralas antes de guardarlas.
5. **La actualización, seguida al pie de la letra** en un proyecto desechable: se instala la versión
   anterior con su README, se cargan datos, se actualiza con el README nuevo y se vuelve atrás. Todos los
   comandos, tal como están escritos, en bash y en PowerShell.
6. **La copia de una instalación real**, si hay migraciones nuevas: `npm run stack:upgrade -- --dump <copia>
   --uploads <carpeta> --app-secret-file <archivo> --admin-username <usuario>` y `npm run test:upgrade`. La
   copia vive fuera del repositorio y se borra al terminar (ver [Datos de prueba](#datos-de-prueba)). Lo que
   tarda tiene que caber con margen en el `start_period` del servicio `api`.
7. **Integración continua en verde** en `develop`, sus siete jobs.

Después, quien mantiene el proyecto:

8. Escribe la fecha del CHANGELOG y abre el pull request de `develop` a `main`. Se fusiona con un **merge
   commit**, sin squash, para que las correcciones urgentes se puedan fusionar después sin conflictos.
9. Etiqueta ese commit de `main`, y solo ese, y publica la etiqueta. Una que ya se publicó no se mueve: lo
   que falte va en la versión siguiente.

   ```bash
   git checkout main
   git pull
   git tag -a v2.0.0 -m "v2.0.0"
   git push origin v2.0.0
   ```

10. Crea el Release de esa etiqueta en GitHub, con la sección del CHANGELOG y un enlace a la sección del
    README que dice cómo actualizar.
11. Fusiona `main` de vuelta en `develop`.
12. Comprueba desde fuera: en una carpeta nueva, `git clone`, `git checkout v2.0.0` e instalar como dice el
    README.

## Convenciones del código

- **Idiomas.** Todo lo que lee una persona en la aplicación está en español. El código, los nombres y
  los comentarios están en inglés.
- **Comentarios.** Explican por qué, no qué. Si el código necesita un comentario para entender qué
  hace, suele poder escribirse más claro.
- **Simple primero.** La solución más pequeña que resuelve el problema completo. Sin capas ni
  abstracciones que todavía no hacen falta.
- **Reutiliza.** Antes de crear un tipo, una constante o un componente, busca si ya existe uno.

### API (`api/`)

- NestJS con un módulo por parte del API (`TicketsModule`, `CatalogsModule`, `TransferModule`,
  `AiModule`, `AuthModule`…), que `AppModule` reúne con lo que vale para toda solicitud: los guards
  globales, el interceptor de los avisos en vivo y los filtros de errores de Prisma y de las rutas.
  `PrismaModule` es global y el único que da `PrismaService` y los clientes de los espacios
  (`TenantPrisma` y `ScopedPrisma`, ver abajo). Un controlador nuevo se registra en el
  módulo de su carpeta: `src/app.module.spec.ts` falla si alguno queda fuera. Los controladores
  validan la entrada con DTO de `class-validator`.
- Al detenerse (`SIGTERM` de `docker stop`, o Ctrl+C), `main.ts` cierra la aplicación antes de
  terminar el proceso (`closeOnStopSignals` de `src/app.setup.ts`): Nest llama a los
  `beforeApplicationShutdown` (los flujos de `/api/events` terminan, o el servidor esperaría por
  ellos), el servidor termina las solicitudes que tiene y después los `onApplicationShutdown`
  (`PrismaService` cierra sus conexiones). Lo que deba cerrarse al detenerse va en esos ganchos: un
  temporizador o una conexión que quede abierta no impide que el proceso termine, pero se corta.
- Un controlador declara sus rutas, lee la solicitud (los parámetros, el cuerpo, el usuario de la
  sesión) y escribe lo propio de HTTP, como los encabezados de un archivo, y nada más: las reglas y
  las lecturas y escrituras de la base de datos están en el servicio de su carpeta (`*.service.ts`),
  junto con los DTO que lee, y las pruebas llegan a ellas sin HTTP. `src/app.module.spec.ts` falla
  si un controlador recibe un cliente de la base de datos (`PrismaService`, `TenantPrisma` o
  `ScopedPrisma`), salvo el de los avisos en vivo, que solo revisa en cada latido que la sesión de
  su flujo siga en pie.
- Un archivo por tarea. En `src/tickets/`, la entrada de un caso (`ticket-input.ts`), los filtros de
  la lista (`ticket-filters.ts`), lo que se responde de un caso (`ticket-mappers.ts`), lo que escribe
  una edición (`ticket-update.ts`), los permisos que pide cada campo (`ticket-permissions.ts`) y el
  servicio, que solo lee y escribe en la base de datos. En `src/transfer/`, la lectura del archivo, los
  catálogos de nombres, la importación, la plantilla y cada exportación, con `TransferService` como
  entrada del controlador. Lo que comparten los PDF
  del API (el encabezado y el pie de cada página, los colores) está en `src/common/pdf.ts`; las
  hojas de Excel (el encabezado, el formato de las fechas), en `src/common/xlsx.ts`, y todo archivo
  que el API entrega (la descarga con su tipo y su nombre con la fecha, y el límite de casos que se
  cuenta antes de armarlo, `refuseOverLimit`), en `src/common/exports.ts`. Las pruebas van al lado
  del archivo que prueban; lo que comparten las de una carpeta, en su `testing.ts`, y lo que
  comparten las de varias (la fecha de un caso, el administrador de prueba, el texto de una
  sentencia SQL, la aplicación armada como en `main.ts`), en `src/common/testing.ts`. La compilación
  deja fuera todos los `testing.ts` (`tsconfig.build.json`).
- Lo que se repite se escribe una vez, junto a lo que lo produce, y se importa: un mensaje (el 404
  de un caso, `TICKET_NOT_FOUND`; el 400 de una entrada que no está en su catálogo, `MISSING_ENTRY`,
  que es el mismo texto que da el catálogo), un límite (`TEXT_MAX`, lo más largo de una descripción,
  una observación o una respuesta), una regla (`tooLong` de `src/common/validation.ts` para el texto
  demasiado largo de un campo; `byName` y `namesText` de `src/common/labels.ts` para el orden
  y el texto de los tipos de soporte y de los responsables). Un nombre de usuario se guarda con `loginName` y una
  contraseña con `hashPassword` (`src/users/credentials.ts`), en el ingreso, en Configuración >
  Usuarios y en el arranque: un solo costo de bcrypt, el de `DUMMY_HASH`. Los usuarios que crea el
  arranque (el asistente y el primer administrador) se leen del .env con `seededUsernames`, el mismo
  para el arranque y para `checkEnv`, que no deja que sean uno solo. Si una sesión sigue en pie
  lo dice `sessionStands` (`src/common/session-token.ts`), para `JwtGuard` y para el flujo de avisos.
- `npm run lint` (ESLint con typescript-eslint, en `eslint.config.mjs`) revisa el código sin
  cambiar nada, y no el formato: Prettier no corre en el lint ni en la integración continua.
  `.prettierrc` tiene el ancho de línea del código (170 columnas), para que `npm run format` o el
  formateo del editor no partan cada línea larga; aun así reacomoda parte de los archivos, así que
  úsalo solo sobre lo que cambias.
- Los mensajes de error que llegan al usuario van en español. Los de validación también, sin hacer
  nada: el `ValidationPipe` global (`validationPipe()` de `src/common/validation.ts`) escribe en
  español cada regla de `class-validator` que no trae mensaje propio, con el nombre del campo en el
  API (`El campo «name» no puede estar vacío`, `«items.0.hours»` dentro de una lista), y deja tal
  cual el mensaje propio de un decorador, que se escribe cuando el nombre del campo no basta. Un
  campo que el DTO no declara se rechaza (`El campo «x» no se admite`). Una regla de
  `class-validator` que todavía no se usa lleva su frase en `SENTENCES` (sin ella, la respuesta dice
  que el valor no es válido) y un valor que la rompa en `BREAKERS` de
  `src/common/dto-messages.spec.ts`: esa prueba carga todo `src/`, recorre cada DTO con valores que
  rompen cada regla de cada campo y falla si una respuesta trae un texto de `class-validator` en
  inglés. Un id de la URL se lee con `IdPipe` (`src/common/id.pipe.ts`), nunca con `ParseIntPipe`,
  cuyo 400 está en inglés. El código de un caso en la URL (`GET /tickets/by-code/:code`) no es un
  id: lo lee el servicio con `parseTicketCode` (`src/common/labels.ts`), que acepta `SOP-00012`,
  `sop-12` o `12`, y un texto que no es un código recibe el mismo 404 que un caso que no existe.
  Un 401 de una sesión que no vale se lanza con `sessionOver()` (`src/common/auth.ts`), nunca con
  `new UnauthorizedException()`, cuyo texto es `Unauthorized`. Lo que
  Nest y Express responden antes de llegar a una ruta también sale en español: la ruta que no existe
  y el parámetro de la URL mal codificado (`RouteErrorsFilter`, `src/common/route-errors.filter.ts`),
  y lo que rechaza body-parser, por tamaño, codificación o JSON inválido (`bodyErrorsInSpanish`, en
  `src/common/validation.ts`, justo después de los dos lectores del cuerpo de `configureApp`).
- Un cambio en `prisma/schema.prisma` lleva su migración (`npx prisma migrate dev --name ...`). Si
  la migración mueve datos que ya existen, se termina a mano para que no se pierdan. La integración
  continua aplica todas las migraciones en una base vacía y falla si el resultado no es lo que dice
  `schema.prisma` (`prisma migrate diff --exit-code`). Además, `npm run test:db`
  (`src/database/migrations.db-spec.ts`) las aplica con `prisma migrate deploy`, como el contenedor
  del API al arrancar, sobre una base vacía y sobre el respaldo de una instalación de la v1.0.0
  (`e2e/fixtures/v1`): falla si cambia el número de filas de una tabla de la v1, si cambian los
  códigos de los casos (con sus huecos) o el del siguiente, si cambia algo de lo que lee
  `e2e/scripts/upgrade-invariants.sql` antes y después de las migraciones (lo que dice cada caso:
  descripción, fechas, respuesta al cliente, creador; el texto, el autor y la fecha de sus notas;
  su historial, los usuarios, los catálogos y la configuración), si una fila de la v1 no queda en el
  espacio 1 o un caso no queda con su id como número, o si el resultado no es lo que dice
  `schema.prisma`.
- El API se conecta a PostgreSQL con un rol propio, sin SUPERUSER ni BYPASSRLS, que no es dueño de
  ninguna tabla ([docs/multi-tenant.md](docs/multi-tenant.md), 3.6), también en desarrollo. `api/.env`
  (copiado de `api/.env.example`) tiene dos URLs: `DIRECT_DATABASE_URL`, la de `support`, el dueño
  de las tablas, con la que el CLI de Prisma aplica las migraciones (el `directUrl` del esquema), y
  `DATABASE_URL`, la de `support_app`, con la que corre el API. Sin `DIRECT_DATABASE_URL`,
  `prisma migrate dev` y `prisma migrate deploy` fallan con P1012: un `api/.env` copiado antes de
  las dos URLs necesita las líneas nuevas. `npm run start:dev` y `npm run start:debug` corren antes
  `npm run db:roles` (`prestart:dev` y `prestart:debug`), que lee el `.env` de la raíz y `api/.env`
  y, con la conexión del dueño, crea `support_app` con la contraseña de su URL si no existe y, en
  cada corrida, le da sus permisos y sus tiempos límite; su log va a la terminal, con el prefijo
  `[db-roles]`. `devdb` muestra las dos URLs al arrancar. En Docker lo mismo lo hace `api/docker-entrypoint.sh`, el `CMD` de la imagen:
  comprueba sin conectarse las URLs y su pool (`node dist/db-roles.js --check-urls`, para que un
  `connection_limit` que no sirve se diga en español y no con el P1013 de Prisma), aplica las
  migraciones como dueño, corre `node dist/db-roles.js`, que prepara el rol y escribe su
  URL por la salida estándar, e inicia el API solo con esa URL (`DATABASE_URL` y
  `DIRECT_DATABASE_URL` iguales, sin `APP_DB_PASSWORD`), que le pasa por el entorno y nunca como
  argumento de un comando: un argumento se ve en la lista de procesos. Es un `CMD` y no un
  `ENTRYPOINT` para que `docker compose run --rm api <comando>` corra el comando y no el API. Con
  `--migrate-only` (`sh docker-entrypoint.sh --migrate-only`), solo aplica las migraciones: es la
  forma de correrlas a mano con cualquiera de las dos URLs, la que el `docker-compose.yml` le dé al
  servicio `api`, ya que el CLI de Prisma solo exige las dos.
- La URL del API que arma `db-roles` toma de `DIRECT_DATABASE_URL` solo los parámetros de
  `APP_URL_PARAMETERS` (`src/db-roles.ts`): el esquema, el pool y cómo llegar al servidor. El
  certificado de cliente del dueño (`sslidentity`, `sslpassword`) y sus `options`, que pasarían por
  encima de los tiempos límite del rol, se quedan con el dueño, y el log avisa de los que dejó. En
  Prisma, `sslcert` es el certificado contra el que se comprueba el del servidor, no uno de cliente,
  y sí pasa. Los parámetros del pool de una `DATABASE_URL` del dueño (una instalación de antes de
  las dos URLs) no se rechazan: solo se avisan.
- Una tabla o una secuencia nueva no lleva GRANT en su migración: los privilegios por defecto del
  dueño (`ALTER DEFAULT PRIVILEGES`, que pone `db-roles`) se los dan al crearla, y cada arranque
  vuelve a aplicar los permisos de todas. Una función nueva tampoco: cada arranque le quita EXECUTE a
  `PUBLIC` sobre todas las del esquema (PostgreSQL se lo da al crearlas, y un respaldo con
  `--no-privileges` no guarda que se le quitó) y se lo da al rol del API solo sobre las que son para
  él, las que se llaman `app_…` (las de las políticas, ver abajo) y `audit_insert_global`
  (`APP_FUNCTIONS`). Lo primero (`closeFunctions`) lo hace también con una `DATABASE_URL` del dueño,
  cuando no prepara ningún rol. Una función de un trigger no necesita ninguno. Los roles no se crean en una
  migración: son de todo el servidor, y la base sombra de `migrate diff` los repetiría. El rol del
  API corta una consulta a los 30 s y una transacción inactiva a los 60 s; una tarea que necesite
  más sube su `statement_timeout` solo dentro de su transacción, como la importación
  (`IMPORT_STATEMENT_TIMEOUT` de `src/transfer/sheet-import.ts`, con `set_config(…, true)`, que
  equivale a `SET LOCAL`). Una transacción (`tenantTransaction`, ver abajo) espera una conexión
  libre lo mismo que una consulta suelta, `maxWait: transactionMaxWait()` (`src/prisma.service.ts`):
  el `pool_timeout` de `DATABASE_URL` (10 s si no lo trae; `DB_POOL_TIMEOUT` en
  `docker-compose.yml`). Con los 2 s de Prisma fallaría con un 503 cuando el pool está ocupado,
  mientras la consulta suelta todavía espera. Su `timeout` es de 5 s, salvo que la llamada dé otro:
  las que solo agrupan lecturas de una solicitud dan `readTransaction(n)`, 30 s por cada una de sus
  `n` lecturas, lo que cada una tenía suelta (en la transacción corren una tras otra, por su única
  conexión); la importación y `eachCasePage`, 120 s, y el renombre de una empresa con casos, 30 s.
  Cada sentencia de la transacción se corta en ese tiempo, o en los 30 s del rol si es menor: el
  primer `set_config` de `tenantTransaction` fija su `statement_timeout`. El `timeout` de Prisma
  solo no corta la sentencia que corre, que seguiría ocupando su conexión.
- `db-roles` deja al rol del API con exactamente sus permisos, no solo con ellos. Antes de tocarlo,
  rechaza un rol que no sirve: SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE o CREATEDB; dueño de la
  base, del esquema o de una tabla, o miembro (directo o heredado, `pg_has_role(…, 'MEMBER')`) de
  quien lo es; miembro de un rol con SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE o CREATEDB (con
  `SET ROLE` los tendría: un atributo no se hereda, pero `SET ROLE` lo toma entero); miembro de
  `pg_read_all_data`, `pg_write_all_data`, `pg_maintain`,
  `pg_read_server_files`, `pg_write_server_files` o `pg_execute_server_program`. Un SQL que su
  mensaje pida correr nombra al rol con `quote_ident` del servidor, entre comillas dobles si tiene
  mayúsculas. Al dar los permisos, quita
  antes todos los del rol sobre el esquema, sus tablas, sus secuencias, los privilegios por defecto
  (del esquema y globales, sin `IN SCHEMA`) y CREATE en la base de datos (`REVOKE ALL`), y avisa en
  el log de cualquier otro rol con permisos o privilegios por defecto en el esquema (el usuario que
  la instalación usaba antes, el de otra instalación). Después se conecta con la URL del API y
  comprueba, con `has_table_privilege`, `has_sequence_privilege`, `has_function_privilege`,
  `has_schema_privilege` y `has_database_privilege` (sin CREATE en la base), que no le falta ni le sobra
  nada, y que `PUBLIC` no puede llamar a ninguna función del esquema: un permiso que viene de
  `PUBLIC`, de otro rol o de otro otorgante (que el `REVOKE` no quita), o un `GRANT` del usuario de
  `DIRECT_DATABASE_URL` que no es dueño de las tablas (PostgreSQL solo avisa con un WARNING, que
  Prisma no muestra), detienen el arranque. La contraseña del rol, en producción, sigue las reglas
  de los secretos de `src/common/env-check.ts` (`src/common/secret-rules.ts`), y no puede tener
  caracteres que SASLprep cambia: `saslPrep` de `src/db-roles.ts` no implementa las tablas de
  Unicode 3.2 que usa PostgreSQL, y una contraseña que no queda igual podría no coincidir.
- Si `prisma migrate dev` borra la base de desarrollo, o corres `prisma migrate reset`, el esquema
  se crea de nuevo sin los permisos ni los privilegios por defecto del rol del API, y el API
  responde 404 a todo (sus consultas reciben 42501) hasta que `npm run db:roles` los vuelve a dar.
  `npm run start:dev` lo corre al iniciar: basta reiniciarlo.
- Las tablas con datos de un espacio y `User` tienen seguridad por filas (RLS, la migración
  `20261215160000_row_level_security`; docs/multi-tenant.md, 3.5): aunque una consulta olvide el
  espacio, la base de datos solo le deja ver y escribir las filas del que nombra su transacción
  (`app.space_id`), y sin él, ninguna. `TenantPrisma` filtra igual, y sigue haciendo falta: un dueño
  de las tablas que es superusuario, el de una instalación con solo su `DATABASE_URL`, se salta las
  políticas.
  - **Una tabla nueva con `spaceId`** lleva en su migración `ENABLE` y `FORCE ROW LEVEL SECURITY` y sus
    cuatro políticas, como las de esa migración: `SELECT` con `"spaceId" = "app_space_id"() OR
    "app_all_spaces"()`, e `INSERT`, `UPDATE` y `DELETE` solo con `"spaceId" = "app_space_id"()`.
    Prisma no las escribe ni `migrate diff` las compara: `src/database/rls.db-spec.ts` lee el catálogo
    de PostgreSQL y falla con una tabla que no las tenga, o que las tenga distintas.
    Dos tablas mezclan filas de un espacio y de toda la instalación, `AuditLog` y `Alert`, y tienen
    políticas propias: el API solo lee y agrega las de su espacio, y las otras entran por una función
    `SECURITY DEFINER`.
    La tabla se agrega además a lo que borra la eliminación de un espacio:
    1. en `SPACE_TABLES`, con una fila de ejemplo en `NEW_ROWS` (`src/database/testing.ts`). Sin ella
       falla `src/database/space-purge.db-spec.ts`, que compara esa lista con las tablas que tienen
       `spaceId` en la base de datos;
    2. en `STEPS` de `src/admin/space-purge.service.ts`, en su orden (más abajo). Con la fila de ejemplo y
       sin su paso, la misma prueba encuentra esa fila después de eliminar el espacio, o el borrado se
       detiene en la clave foránea que la apunta.

    Y se decide si viaja en el paquete de un espacio: en `TABLES` de `src/spaces/package/package-format.ts`,
    con sus columnas, o en `NOT_IN_PACKAGE`, con el motivo. Lo mismo vale para una columna nueva de una
    tabla que ya está. `package-format.spec.ts` falla con cualquiera de las dos sin decidir, y también
    con una migración posterior a `PACKAGE_MIGRATION`: se cambia por la nueva después de mirarlo. Qué más
    hay que hacer está en **El paquete de un espacio**, en [API](#api-api).
  - **Una migración que cambia datos** de una de esas tablas corre como su dueño, y `FORCE` también lo
    alcanza a él si no es superusuario (una instalación con su propio PostgreSQL): no vería ninguna fila
    y terminaría bien sin cambiar nada. Antes de su `UPDATE` pone
    `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`, y al final, `FORCE` otra vez. Una que agrega una
    columna por la que se filtra, o que cambia muchas filas, termina con `ANALYZE` de sus tablas, como
    la de RLS: sin estadísticas, PostgreSQL espera una fila donde la política deja miles, y la lista de
    una instalación grande no responde hasta que pasa autovacuum.
  - **Las funciones** que leen el contexto (`app_space_id()` y las demás) son una sola expresión
    `STABLE`, para que PostgreSQL la ponga en su lugar y use los índices que empiezan por `spaceId`. Una
    función `SECURITY DEFINER` fija su `search_path`, como `app_user_other_spaces`.
  - **`User`** es de toda la instalación: se ve a uno mismo, a quien tiene o tuvo una membresía en el
    espacio y a los superadministradores. Un alta no puede leer la fila que acaba de escribir, así que
    va con `createMany` y un id ya reservado (`createAccount`). La política de `UPDATE` repite la regla
    de `refuseProtectedAccount`, y `isSuperadmin` e `isAssistant` solo cambian con `app.console`, que
    pone el arranque; el dueño de las tablas los cambia a mano, como explica el README.
- Si la base de datos le niega un permiso al API (SQLSTATE 42501: una tabla sin GRANT, o una escritura
  que una política rechaza), `PrismaExceptionFilter` responde el mismo 404 que P2025,
  para no decir que la fila existe, y lo registra como error con el método, la ruta sin su query
  string y lo que dijo PostgreSQL, que nombra la tabla (`permission denied for table …`, `new row
  violates row-level security policy for table "…"`). Prisma 6.19 lo da de dos formas: el SQL crudo
  falla con P2010 y el SQLSTATE en `meta.code`; una consulta de un modelo o un lote de
  `$transaction([...])` o de una transacción interactiva, con un `PrismaClientUnknownRequestError`
  que solo lo trae en el texto del mensaje (`PostgresError { code: "42501", … }`).
  `src/database/db-roles.db-spec.ts` y `src/database/rls.db-spec.ts` pasan por el filtro los errores
  reales de cada forma, así que una versión de Prisma que los escriba de otro modo falla ahí.
  `HealthService` lee en cada chequeo con qué rol se conecta el API y lo escribe en el log la
  primera vez y cada vez que cambia; si ese rol tiene SUPERUSER o BYPASSRLS, como aviso.
- Una consulta que esperó una conexión más que el `pool_timeout` (P2024), una transacción que se
  pasó de su tiempo o esperó de más una conexión (P2028), o una sentencia cortada por su
  `statement_timeout` (SQLSTATE 57014), responde 503 (`src/common/prisma-exception.filter.ts`).
  Una solicitud GET, y un P2028, cuya transacción se deshizo o no empezó, dicen `BUSY_MESSAGE`: no
  se guardó nada. Las demás escrituras dicen `UNFINISHED_MESSAGE`, que no promete nada y pide
  revisar antes de repetir: P2024 y 57014 pueden venir de la lectura que sigue a un commit (el alta
  de un caso lee el caso nuevo después de su transacción), y repetirla guardaría lo mismo dos veces.
  Queda en el log como aviso, con el código, el método, la ruta y lo que dijo Prisma, porque Nest no
  registra un 503 que responde el filtro; el P2028 de una consulta que llegó a una transacción ya
  terminada es trabajo que `fn` dejó corriendo, y queda como error. La importación responde su
  propio 503 cuando su transacción se pasa de su tiempo, y lo registra igual; uno sin conexión a
  tiempo lo responde el filtro.
- Una escritura que deja sin valor una columna obligatoria (P2011) responde el 500 de siempre y queda
  en el log como error, con la columna, el método y la ruta. Con el default de `spaceId` (abajo), es una
  escritura de los datos de un espacio hecha sin su contexto por un API que se conecta como
  superusuario: con su propio rol, la política la rechaza antes (42501).
- El SQL escrito a mano va con las plantillas de Prisma (`` $queryRaw`…` `` y
  `` $executeRaw`…` ``), que envían cada valor como un parámetro de la sentencia, nunca unido a su
  texto. `npm run lint` falla con `$queryRawUnsafe` y `$executeRawUnsafe` sobre cualquier objeto, en
  el código y en las pruebas (`no-restricted-properties`, en `eslint.config.mjs`): reciben el SQL
  como texto, y un valor unido a ese texto es la puerta de una inyección. Por la misma razón falla
  con `Prisma.raw`, que mete su texto tal cual dentro de una plantilla. Las sentencias que no reciben
  parámetros (`CREATE ROLE`, `ALTER ROLE`, `GRANT`) toman sus valores (el nombre de un rol, el
  verificador de una contraseña) de `set_config('<prefijo>.<nombre>', ${valor}, true)`, donde van
  como parámetros, y se arman dentro de un bloque `DO` sin parámetros con `format(%I, %L)`, que pone
  las comillas: así lo hacen `src/db-roles.ts` y `withSettings` de `src/database/testing.ts`, y en
  JS nada se une al texto. La excepción es el nombre de una base de datos de prueba en
  `src/database/testing.ts`: se revisa contra una lista de caracteres permitidos antes de escribirlo
  con `Prisma.raw`, y esa sola línea apaga la regla con
  `// eslint-disable-next-line no-restricted-properties` y su motivo. La otra excepción es
  `src/database/migrations.db-spec.ts`: corre con `$queryRawUnsafe` el archivo del repositorio
  `e2e/scripts/upgrade-invariants.sql`, una consulta que no recibe ningún valor, y apaga la regla
  en esa línea de la misma forma.
- Toda columna de `Ticket` por la que la lista, las exportaciones, el dashboard o la campana filtran
  u ordenan los casos tiene un índice en `schema.prisma`, que empieza por `spaceId`: la lista mira
  los casos de un espacio, así que `@@index([spaceId, status])` sirve al estado y
  `@@unique([spaceId, number])` al número. Para eso la consulta tiene que nombrar el espacio:
  PostgreSQL 17 no aprovecha un índice que empieza por `spaceId` en una consulta sin él, y lee y
  ordena toda la tabla. Por eso la lista, la campana, las exportaciones y el dashboard arman su
  consulta con `spaceWhere` (`src/tickets/ticket-filters.ts`), que agrega `spaceId` a la de los
  filtros (`buildWhere`). `src/tickets/tickets.service.spec.ts` recorre las consultas de la lista
  con cada filtro y cada orden, y las de la campana, y falla si una no nombra el espacio o si una
  columna queda sin índice. Las que no lo llevan a propósito están en su lista `UNINDEXED`, con el
  motivo: la prioridad, de cuatro valores, y el texto de la búsqueda, que se busca con `contains`.
- Lo que necesita todos los casos de una selección, sin un límite de página (el dashboard, su reporte
  y las exportaciones), los lee de mil en mil y en una sola transacción, con `src/tickets/every-case.ts`.
  `eachCasePage` da cada página a una función: es la que se usa para contar o para escribir sin guardar los
  casos en memoria. `everyCase` los devuelve todos, solo para un archivo que los necesita juntos. Las dos
  leen primero los ids, y aparte los catálogos y lo que cada caso tiene de ellos: una relación no va en su
  `select`. Un `findMany` de todos a la vez, con sus responsables o sus observaciones, falla desde unos
  8.000 casos (SQLSTATE 54001): Prisma busca lo de cada caso por el par de su clave foránea,
  `(id, spaceId)`, y PostgreSQL lee esa lista como una condición por caso. Por lo mismo, la importación, que
  compara la hoja con todos los casos, lee de cada uno el id de su empresa y toma el nombre del catálogo.
  También los lee por páginas, y de cada uno guarda solo un hash (`caseKey`). En las pruebas, `caseTables` de
  `src/common/testing.ts` simula las tablas que leen.
- Lo que arma o lee un archivo entero en memoria (un Excel, un PDF, la hoja que se importa) corre
  dentro de `files.run(…)` (`FileQueue`, `src/common/file-queue.ts`): uno a la vez en toda la instalación,
  porque la memoria del API es la de todos los espacios. Cada espacio tiene `MAX_FILES` lugares, y el que pasa
  recibe un 429 con `Retry-After`: su controlador lleva `@UseFilters(RetryAfterFilter)`. También lo recibe el que
  esperó `FILE_WAIT_MS`: nginx corta a los 180 s, y el API haría el archivo para nadie. Como la espera puede
  durar minutos, `files.run` recibe quién lo pide (`@Asking()`, de `src/common/auth.ts`) y, cuando le toca,
  vuelve a comprobar su sesión, su espacio y lo que pide la ruta: el trabajo usa el usuario que `run` le da, no
  el de la petición. Nada se carga en memoria mientras se espera: la hoja de una importación queda en
  `.incoming`. Un archivo que puede crecer con lo que la gente escribe tiene además un tope de texto, que se
  comprueba antes de leer los casos (`src/common/exports.ts`).
- Lo que ocupa una conexión a la base de datos durante segundos no puede tomarlas todas: hay
  `DB_CONNECTION_LIMIT`, diez, para todos los espacios. Las lecturas del dashboard pasan por `DashboardReadings`
  (`src/dashboard/dashboard-readings.ts`): dos a la vez por espacio, y entre todas la mitad de las conexiones.
  Quien pide lo mismo que otro ya espera recibe la misma lectura, porque el dashboard de cada persona se vuelve
  a leer con cada cambio de un caso. Nunca una que ya había empezado: podría no tener ese cambio.
- Lo que el API lee de una hoja (`src/transfer/`) tarda y ocupa en proporción a su tamaño, diga lo que diga: las
  filas, las columnas y el texto de cada celda tienen un tope (`sheet-cells.ts`), ninguna expresión regular
  recorre dos veces lo mismo, y cada mil filas se deja atender a los demás. ExcelJS no cumple eso (con una celda
  combinada sobre la hoja entera, 2 KB le piden toda la memoria), así que corre en otro proceso,
  `xlsx-process.ts`, con un tope de memoria y de tiempo (`inLimitedProcess`, `src/common/limited-process.ts`): un
  hilo no siempre se deja detener. Ese proceso no recibe el entorno del API, y lo que se importa en él no puede
  traer nada del resto de la aplicación.
- Un PDF se dibuja igual, con `drawPdf` (`src/common/draw-pdf.ts`) y nunca en el proceso del API: pdfmake lo
  compone de una vez, y mide cada línea con todo el texto que le queda al párrafo. Con palabras de 5.000 letras,
  una exportación detenía a todos los espacios dos minutos. Lo que escribe una persona va con `pdfText`
  (`src/common/pdf.ts`), que parte los párrafos y las palabras largas. El documento viaja a otro proceso, así que no
  lleva funciones: los bordes y los márgenes de una tabla se nombran en `TABLE_LAYOUTS`.
- Una lista de casos no cuenta lo de cada uno con `_count`: Prisma agrupa entonces las observaciones de
  todo el espacio y las une a los casos, y mientras PostgreSQL no tiene estadísticas (el primer minuto
  después de una importación grande) rehace los grupos por cada caso, más de 30 s con 20.000. Los cuenta
  aparte, con un `groupBy` de los casos de la página (`countsOf` de `src/tickets/tickets.service.ts`).
- Las empresas, los tipos de soporte y los responsables no repiten nombre dentro de un espacio,
  comparado sin mayúsculas, tildes ni espacios (`searchKey`), y un módulo no repite el de otro del
  mismo lugar (los submódulos de un módulo, o los módulos principales). Lo asegura la base de datos:
  cada catálogo guarda la clave del nombre (`Company.sortKey`, `nameKey` en los demás) con un
  índice único junto a `spaceId`, y el API convierte su rechazo (P2002, `violatesUnique` en
  `src/common/prisma-exception.filter.ts`) en el 409 de cada catálogo, también para un cambio de
  nombre y para dos peticiones simultáneas. Con RLS, PostgreSQL no le dice al rol del API qué columnas
  se repiten, y el `meta.target` de Prisma llega vacío: `violatesUnique` reconoce entonces el error por
  su modelo, así que solo sirve en una tabla con un único índice que una petición pueda repetir.
  Toda escritura de un nombre escribe su clave al lado; sin ella, la creación no compila. La
  importación agrega lo que falta con `skipDuplicates` y toma la entrada que alguien registró
  mientras tanto.
- El índice de los módulos es `NULLS NOT DISTINCT`, para que los módulos principales (sin padre)
  tampoco repitan nombre. Prisma no sabe escribirlo en `schema.prisma` ni lo compara, así que solo
  está en las migraciones (`20261114120000_unique_catalog_names`, y `20261209120000_spaces`, que
  lo rehízo con `spaceId`): una migración que rehaga ese índice tiene que conservarlo a mano.
  `src/database/spaces.db-spec.ts` lo comprueba.
- Esos tres son un mismo catálogo de nombres: `NamedCatalogService` (`src/common/named-catalog.ts`)
  lista, crea, edita y elimina las entradas de cualquiera de ellos (el orden, los espacios del
  nombre, el nombre repetido, el nombre reservado, la entrada que no se elimina mientras tiene
  casos), y cada uno le da sus reglas en su `*.service.ts` (`COMPANIES`, `ASSIGNEES`,
  `SUPPORT_TYPES`): su tabla, sus mensajes, lo que guarda además del nombre (la clave de orden de
  una empresa, el color de un tipo), cómo lo nombra la auditoría y qué anota de él (`audit`), y lo que
  un cambio de nombre arrastra a los casos (`renameWrites`, que responde cuántos cambió). La
  importación agrega lo que falta con el `newEntry` de esas mismas reglas. Un cambio en cómo se
  guarda o se compara un nombre se hace ahí, una vez; los módulos usan de ahí el nombre reservado
  y el nombre obligatorio.
- Los datos de un equipo son de un espacio ([docs/multi-tenant.md](docs/multi-tenant.md), fases 1B a
  2). Las 15 tablas de los casos, sus avisos, los catálogos y la configuración llevan `spaceId`, y también
  `SpaceRole` y `Membership`; `User`, `Space` e `InstanceSetting` son de toda la instalación. Una
  instalación empieza con un solo espacio, el que nombra la fila `defaultSpaceId` de
  `InstanceSetting`, y nada da por hecho el id 1: un superadministrador puede elegir otro y eliminar
  ese. Solo lo usan el arranque (los usuarios del `.env`)
  y el paso de los adjuntos sueltos a su carpeta, con `readDefaultSpaceId` de
  `src/spaces/default-space.ts`. Ninguna solicitud trabaja en él por serlo: una con sesión trabaja
  en el espacio que nombra (`X-Space`) o en el único donde puede trabajar su usuario, y las dos
  rutas públicas del logo buscan el suyo (el único en uso, o el de la versión que se pide).
- Un usuario (`User`) es uno solo en toda la instalación: su nombre de usuario, su nombre y su
  contraseña. En qué espacio trabaja, con qué rol y si está activo ahí lo dice su membresía
  (`Membership`), y el rol es una fila de `SpaceRole` de ese mismo espacio. `User.active` en falso lo
  deja fuera de todos los espacios; "Desactivar", en Usuarios, escribe `Membership.active`.
  - Cada espacio tiene dos roles de sistema, Administrador y Agente, que crean la migración y
    `SpaceProvisioner`. Se buscan por `systemKey` (`ADMIN` o `AGENT`), nunca por un id. Ningún
    `UPDATE` los cambia: lo rechaza un trigger, que tampoco deja borrarlos sin su espacio. Por eso sus
    permisos no están en su fila, que queda vacía, sino en `SYSTEM_PERMISSIONS`
    (`src/common/permissions.ts`), y los de cualquier rol se leen con `rolePermissions(rol)`.
  - Dónde trabaja un usuario y qué puede hacer ahí lo decide `spaceAccess` (`src/spaces/access.ts`),
    para el ingreso, `JwtGuard` y el latido de los avisos en vivo. Hace falta una membresía activa, sin
    baja (`removedAt`) y de un espacio activo; sin ninguna, la respuesta es el 401 de siempre, el de una
    contraseña incorrecta en el ingreso. Un superadministrador (`User.isSuperadmin`) entra a cualquier
    espacio que no esté eliminado, también a uno suspendido, con todos los permisos.
  - El espacio de una solicitud es el de su cabecera `X-Space`, con el slug, y nada más de la
    solicitud lo elige. Sin ella, es el único donde el usuario puede trabajar; el de un
    superadministrador, solo si la instalación tiene un espacio y es miembro de él. Quien tiene varios
    y no nombró ninguno recibe 409 `SPACE_REQUIRED` en las rutas de un espacio, y las de `@NoSpace()`
    le responden sin espacio (`space` en `null`, sin permisos). Un slug que no existe, el de un
    espacio eliminado, el de uno donde no trabaja y, para un miembro, el de uno suspendido reciben el
    mismo 404 `SPACE_NOT_FOUND`, también en las rutas de `@NoSpace()`. El código va en `code`, en el
    cuerpo de la respuesta, y las dos excepciones están en `src/spaces/space-errors.ts`.
  - Los demás espacios los crea un superadministrador, con las rutas `/admin/spaces` de `src/admin`
    (`@Superadmin()`), que también los suspenden y ponen o quitan a sus miembros. El espacio va en la
    ruta, nunca en `X-Space`, y cada cambio corre en él con `{ console: true }`: en la auditoría queda
    con `asSuperadmin`. Un espacio se crea en una sola transacción, con sus roles y su SLA
    (`SpaceProvisioner.fill`), sin módulos ni miembros, y su slug no cambia nunca. El API responde 409 si
    se conecta con un usuario al que no alcanza la seguridad por filas, y por lo mismo no arranca con más
    de un espacio (`src/spaces/boot-checks.ts`, que corre antes que todo lo demás del arranque). Tampoco
    arranca si `UPLOAD_DIR` tiene la carpeta de un espacio que no está en la base de datos: el próximo
    espacio tomaría su id y sus archivos.
  - Cambiar el espacio predeterminado (`PUT /admin/default-space`) no mueve a nadie. El arranque deja al
    usuario de `MCP_USERNAME` en el espacio donde está (`assistantSpace`, en `seed.service.ts`) y solo
    sin ninguno lo pone en el predeterminado, si ese no tiene un asistente creado en la consola; y a un
    superadministrador que puede ingresar no lo agrega a ninguno. El predeterminado no se elimina ni se
    suspende (409): las tres ediciones toman antes el candado `defaultSpace`, para que dos a la vez no
    dejen la instalación sin él.
  - Eliminar un espacio solo le pone `deletedAt`, deja su fila en la auditoría, cierra sus flujos y
    responde 202. Desde ahí no existe para nadie (404), aunque su slug sigue ocupado. Lo que tenía lo
    borra `SpacePurge` (`src/admin/space-purge.service.ts`), fuera de la solicitud y por lotes, cada uno
    en su propia `tenantTransaction` bajo `withSpace(id, …, { console: true })`: el filtro y la seguridad
    por filas no la dejan tocar otro espacio. El orden es el de `STEPS`, y lo mandan las claves foráneas,
    todas `RESTRICT`: los casos, de a 200 (`CASES_PER_BATCH`), y antes que cada lote lo que cuelga de él
    (historial, observaciones, adjuntos, responsables, tipos de soporte y avisos del caso); después los catálogos
    (empresas, responsables, tipos de soporte, y los módulos desde los que no tienen otro adentro), las
    membresías, los roles, la configuración, el SLA, la IA y las preferencias, y las alertas, con
    `app_alert_purge()`, porque el API no puede borrar filas de `Alert`. Una tabla nueva va antes que
    las que apunta: si puede tener miles de filas, por lotes, y si cuelga de un caso, dentro del lote de los
    casos (`someCases`). Al final van la fila de `Space`, con `space.purged` en la
    auditoría, y la carpeta de adjuntos. Se puede cortar en cualquier punto: cada paso busca lo que
    queda, el arranque retoma las pendientes sin esperarlas, y lo que falla queda en el log y se intenta
    otra vez a los pocos minutos y en el arranque siguiente. Lo que guarda mientras tanto una solicitud que
    ya estaba en curso lo encuentra la clave foránea de un paso posterior (P2003) o un interbloqueo
    (40P01): los pasos se repiten desde el primero, hasta `MAX_PASSES` veces. La transacción que borra la
    fila de `Space` anota la carpeta en `InstanceSetting` (`purgedSpaceFolder:<id>`,
    `src/spaces/purged-folders.ts`): así el arranque distingue la que quedó por un corte de la de un
    respaldo equivocado, y la borra.
  - Todo lo que la consola cambia de los espacios y sus miembros (`admin-spaces.service.ts`), de las
    cuentas (`admin-users.service.ts`) y de los asistentes (`admin-assistants.service.ts`) empieza su
    transacción con `lockSuperadmins(tx, session)` (`src/users/admins.ts`): el candado 7314, antes que
    `lockAdmins` (7310) y que `lockEdit` (7313). Con él se comprueba otra vez lo que ya vio el guard, con
    la sesión de la solicitud (`@CurrentSession()`) y no con su usuario: si mientras esperaba otro le quitó
    el superadmin, lo desactivó o le puso otra contraseña, responde 401, o 403 si la sesión sigue pero ya no
    es superadministrador, y no cambia nada. `refuseLastSuperadmin` responde 409 a lo que dejaría la
    instalación sin uno que pueda ingresar. Una escritura nueva de la consola lo toma también.
  - Un espacio tiene como máximo un asistente, y un asistente es de un solo espacio. La contraseña la hace
    el API (`randomBytes`), va una sola vez en la respuesta (`credentials`) y no queda ni en un log ni en la
    auditoría. El archivo `soporte-<slug>.env` lo arma la web. El del espacio donde trabaja
    `MCP_USERNAME` lo prepara el arranque, y la consola no lo toca (409). El arranque anota quién es en
    `InstanceSetting` (`envAssistantId`): así, al cambiar `MCP_USERNAME`, el nuevo toma el lugar del de
    antes, y nunca el de uno creado en la consola. Con uno de esos en el espacio, no toca a ninguno de los
    dos y lo avisa en el log.
  - El arranque solo hace superadministrador al usuario de `ADMIN_USERNAME` cuando ninguno puede ingresar.
    El primero que encuentra o deja a alguien que administre lo anota en `InstanceSetting` (`inUse`). Desde
    entonces, cada vez que lo hace lo dicen la auditoría (`inUse`) y una alerta.
  - El nombre de un espacio no se repite (409, sin contar mayúsculas ni tildes), porque con él se elige a
    cuál entrar y cuál eliminar. No hay un índice único: lo comprueba `refuseTakenName` bajo el candado
    7314, que toma todo lo que cambia un nombre. El de uno que se está eliminando ya está libre.
  - Las rutas que ponen una contraseña desde la consola comparten un límite por superadministrador
    (`PasswordLimit`, en memoria: 20 por minuto, 429), que se descuenta justo antes del hash. Una prueba
    e2e que crea usuarios ahí usa su propio superadministrador (`newSuperadmin`).
  - **El paquete de un espacio** (`src/spaces/package`, `export` e `import`; docs/multi-tenant.md, 6.2) está
    descrito en `package-format.ts`: las tablas con el tipo de cada columna, el manifiesto, las versiones y
    los límites. Es un `.zip` (ZIP64 si hace falta), o ese mismo `.zip` cifrado (`package-cipher.ts`), con:

    ```
    data/<Tabla>.jsonl          las filas de cada tabla de TABLES, un objeto JSON por línea
    attachments/<storedName>    el archivo de cada adjunto, tal cual
    attachments.jsonl           uno por línea, el nombre, el tamaño y el SHA-256 de cada uno de esos archivos
    manifest.json               las versiones, el espacio, y las filas, el tamaño y el SHA-256 de cada .jsonl
    ```

    El manifiesto es lo único que se lee entero en memoria, y por eso su límite es de 1 MB: lo que crece con
    los datos va en un `.jsonl`, que se lee por líneas.

    Con una **tabla nueva** de un espacio, o una **columna nueva** de una que ya está:

    1. Se pone en `TABLES` con su tipo, o en `NOT_IN_PACKAGE` con el motivo, y `PACKAGE_MIGRATION` pasa a
       ser la migración que la agrega. Todo texto lleva su `max`, el de la base de datos o el del índice en el
       que va, si lo tiene, y una clave única va en `unique`: así la vista previa dice la fila que no cabe o que
       se repite, y no falla la importación a la mitad. Dos pruebas comparan las dos cosas con el esquema, y otra
       falla con un texto sin límite: unos pocos cientos bastaban para agotar la memoria del API. De esos `max`
       sale lo que puede pesar una línea de cada tabla (`rowBytes`). Un número con el que la aplicación sigue
       sumando lleva también su `max`, más bajo que el de la columna.
    2. Una columna lleva su `fallback`, lo que vale para un paquete hecho antes de que existiera, y con eso
       se siguen leyendo. `PACKAGE_VERSION` solo sube cuando quien lee la versión anterior entendería mal el
       paquete; entonces también se vuelve a hacer `e2e/fixtures/v2/espacio-1.zip` (`npm run fixture:package`).
    3. Una columna que nombra otra fila dice de qué tabla es (`of`): `inspect` comprueba que esa fila esté, y
       `RowMapper` le da su id nuevo.
    4. Se lee en `SpaceExporter`, se escribe en `SpaceImporter` y, si la v1 la tenía, sale de `v1-source.ts`.
       Si la aplicación solo acepta un rango (las horas del SLA, los recordatorios), el importador usa la misma
       constante que el DTO, y deja el valor inicial en lugar de uno que no se podría guardar.
       `space-package.db-spec.ts` compara cada columna antes y después, y `V1_TABLES` de
       `e2e/tests/space-import.spec.ts` cuenta las filas que llegan de la v1.

    `SpaceExporter` escribe el paquete en un archivo, en una sola transacción `REPEATABLE READ`, y la
    descarga es aparte: una conexión lenta no la deja abierta. El importador (`SpaceImporter`) recibe un paquete y un
    respaldo de la v1 como la misma `ImportSource`, un flujo de filas con la forma de las del paquete: lo
    que es de la v1 termina en `v1-source.ts`. Nada del archivo se cree sin comprobarlo: `CheckedZip`
    revisa nombres, tamaños, CRC y enlaces; `PackageSource`, las filas y los hashes, sin interpretar una línea
    con más valores de los que tiene una fila (`isFlat`); e `inspect`, que cada fila que otra nombra esté, que
    nada se repita, que no haya más filas de las que se pueden mostrar, y cuántos adjuntos no pesan lo que
    dice su fila, que es lo único que se sabe de los archivos de una v1. Solo después
    se pregunta, y solo entonces se escribe. `RowMapper` se niega a pasar un id del archivo que no tenga uno
    nuevo, porque aquí ese número es una fila de otro espacio. Cada transacción lleva hasta 500 casos u
    observaciones, o 2.000 filas de lo demás, y menos si sus textos son largos (`batches.ts`, 8 millones de
    caracteres): Prisma ocupa unas diez veces eso para escribirlas. Un nombre que viene del archivo pasa por
    `plainText` (`src/common/plain-text.ts`) antes de salir en un mensaje o en la terminal.
    Lo que no llega al final lo deshace el propio importador, con `SpacePurge`, o `SpaceImporter.recover`, por
    la nota `spaceImport:<id>` de `InstanceSetting`: la de la consola, en el arranque siguiente; la de la
    terminal, cuando lleva 10 minutos sin señales (`SILENCE_MS`), antes de cada vista previa y de cada
    importación, y cada 5 minutos en el API (`LOOK_MS`). Las exportaciones y las importaciones de la consola viven
    en la memoria del API (`SpaceExports` y `SpaceImports`, de a una), y sus archivos en `.exports` y
    en `.imports/work` de `UPLOAD_DIR`, que se vacían al arrancar. Lo que se sube llega por partes a
    `.imports/uploads` (`ImportUploads`), y un reinicio también lo olvida. `ImportFolder` lista la carpeta
    `importar/` (`IMPORT_DIR`), solo lo que está directamente en ella y no es un enlace. `src/cli.ts` hace lo
    mismo desde la terminal, en otro proceso que se conecta con el usuario del API; lo que hace cada comando
    está en `src/spaces/space-commands.ts`, sin base de datos en sus pruebas. Su carpeta de trabajo está en la
    temporal (`work-folder.ts`), y la de uno que murió la borra el siguiente.
    La contraseña de alguien viaja solo si está en el espacio y no es superadministrador, y se lee solo si el
    manifiesto dice que las hay, que es solo en uno cifrado: lo comprueban el exportador, `PackageSource` y
    `SpaceImporter`, cada uno por su cuenta.
  - `pg_restore` lee los respaldos de la v1 y no toca ninguna base de datos: corre sin shell, sin nada del
    entorno del API y con un límite de tiempo, de silencio y de salida (`pg-restore.ts`): con un byte dañado
    en el respaldo puede quedarse releyendo lo mismo para siempre. La imagen del API lo trae, de la
    misma versión mayor que la base de datos. Para desarrollar sin Docker hace falta en el `PATH`.
  - Lo que un servicio guarda en memoria de cada espacio (`SettingsService`, `BrandingService`) lo olvida
    cuando `EventsService.spaceClosed$` dice que se cerró. Una caché nueva por espacio hace lo mismo.
  - Un usuario que ya existe, en este espacio o en otro, recibe el mismo 409 al crearlo desde Usuarios. Es
    la única señal de quién está en los otros espacios: por eso cada uno queda en la auditoría
    (`users.create_conflict`), y quien llega a 10 en 15 minutos (`CreateConflicts`, en memoria) recibe
    429 hasta que pasen.
  - Lo que se hace con una cuenta está en `src/users/`: `createAccount` crea el usuario con su
    membresía, y `refuseProtectedAccount` es la única regla de quién puede cambiar a quién
    (`accounts.ts`): solo un superadministrador cambia a otro, o la cuenta de quien también está en
    otros espacios. La base de datos la repite en la política de `User`; `otherSpacesOf` cuenta esos
    espacios con `app_user_other_spaces`, porque las políticas no dejan ver sus membresías. Toda
    escritura que puede quitarle un administrador a un espacio toma antes su candado, `lockAdmins`
    (`admins.ts`). Crear o editar a alguien desde Usuarios comprueba otra vez, dentro de la transacción y
    con la sesión de la solicitud, que quien lo pide sigue administrando a los usuarios del espacio
    (`stillManages`, en `managers.ts`: 401 o 403). Antes detiene las ediciones de su propia cuenta con
    `holdEdits` (`edit-lock.ts`), el mismo candado de `lockEdit` en modo compartido: todo lo que le quita
    esa administración espera a que termine, o esto a eso, y sus demás solicitudes no esperan. Los candados
    de dos cuentas se toman en el orden de sus ids (`lockAccount`).
  - Los roles de un espacio los maneja `roles.service.ts`. Lo que escribe apoyándose en un rol lo detiene
    con `lockRoles` (`managers.ts`), antes de leerlo: el que se asigna, también desde la consola, y el de
    quien lo pide, que `stillManages` agrega solo. Editar o eliminar un rol toma ese candado para sí. El
    orden es siempre el mismo: primero las cuentas, después los roles (el id más bajo antes) y al final la
    lista de roles del espacio, que solo toma quien crea uno, para contarlos.
  - Quien administra a los usuarios con un rol del equipo no da lo que no tiene: `refuseBeyond`
    (`managers.ts`) recibe el rol que se crea, se cambia, se elimina o se asigna, y el de la persona que
    se cambia, y responde 403 si tiene un permiso que falta en el de quien lo pide. Administrador siempre
    lo tiene. Una ruta nueva que asigne un rol o cambie a un usuario la llama también.
  - Para listar o buscar usuarios se empieza por la membresía
    (`membership.findMany({ where: { removedAt: null }, include: { user: true, role: true } })`):
    `prisma.user` no se filtra por espacio, y un id de la solicitud puede ser de alguien de otro.
- Cada solicitud corre en un contexto propio (`src/spaces/space-context.ts`, un `AsyncLocalStorage`):
  lo abre `spaceContextMiddleware`, que `configureApp` pone después de los lectores del cuerpo, y
  `JwtGuard` le pone el usuario, el espacio de su membresía y sus permisos, y lo guarda también en la
  solicitud. `currentSpaceId()` responde el espacio del contexto, y lanza un error sin contexto, en
  uno sin espacio, como el de una ruta `@Public()`, o en uno cuyo espacio no es un id (`undefined`,
  `NaN`, un texto): Prisma descarta un filtro `undefined`, y la consulta leería todos los espacios.
  `TenantPrisma` y su `set_config` lo rechazan igual, y `fillRequestStore` no deja entrar un
  espacio ni un usuario así. Lo que corre fuera de una solicitud nombra su contexto:
  `withSpace(id, fn)` para leer y escribir en un espacio (lo que el arranque da a cada espacio, el
  logo de la pantalla de ingreso), `allSpaces(fn)` para leer de todos sin escribir (el paso de los
  adjuntos a su carpeta, la búsqueda del usuario en el ingreso), `forUser(id, fn)` para leer solo a
  un usuario y sus membresías, de cualquier espacio (`JwtGuard`, y el ingreso con la contraseña ya
  comprobada), y `asConsole(fn)`, sin espacio (el arranque). Lo que necesita un espacio y además la
  consola, como el arranque al marcar al superadministrador o al asistente, usa
  `withSpace(id, fn, { console: true })`. Esperan `fn` dentro del contexto, y
  ninguno se usa dentro de una transacción: lanzan un error. En `allSpaces` y en `forUser`,
  `TenantPrisma` rechaza toda escritura, también de `User` y `Space`, y además el SQL escrito a mano
  y `tenantTransaction`, que podrían escribir. Dentro de un
  temporizador o de un pipe de RxJS no se lee el contexto, que ahí puede faltar: se toma al empezar,
  como hace el flujo de `/api/events` con su espacio y su usuario, y lo que corre después lo nombra
  con `withSpace`.
  `src/spaces/context-callers.spec.ts` tiene la lista de los archivos que pueden usar `allSpaces`,
  `forUser`, `asConsole`, `detached`, `inOtherSpace` y `{ console: true }`, con el motivo de cada uno, y
  falla si otro los usa: cada uno abre en la base de datos más que el espacio de una solicitud.
- Los servicios usan `TenantPrisma` (`src/spaces/tenant-prisma.ts`), nunca `PrismaService` ni
  `ScopedPrisma`, que solo usa `tenantTransaction`:
  `constructor(private readonly prisma: TenantPrisma)`, con un import de valor y no `import type`,
  porque Nest necesita el token. Fuera de una transacción, cada consulta de una tabla de un espacio
  lleva `AND spaceId` en su `where` y `spaceId` en sus filas nuevas, y corre en un lote después de
  `set_config('app.space_id', …, true)`; el SQL escrito a mano va en ese mismo lote. Sin contexto, o
  en uno sin espacio, lanza un error antes de correr, y una fila nueva que nombra otro espacio
  también. El `cursor` de una lectura lleva también el espacio, porque Prisma busca su fila sin el
  `where`, y un `cursor` dentro de una relación (la página de un `include` o de un `select`)
  lanza un error. Las tablas globales van sin filtro, en el mismo lote cuando hay un contexto (las
  políticas de `User` leen de él el usuario y el espacio) y también sin uno, pero una consulta que
  sigue una relación desde una de ellas hacia una tabla de un espacio (`include: { created: true }`
  en `User`, un `_count`, un filtro, un orden o una escritura anidada) lanza un error antes de
  correr: esas filas serían de cualquier espacio. Se consulta esa tabla por su cuenta. La única
  excepción es una lectura de `User` en `allSpaces` o en `forUser`, que puede traer `memberships` y, de
  cada una, `role` y `space`, y nada más: `JwtGuard` y el ingreso leen así el usuario y su acceso en
  una sola consulta de Prisma (`SESSION_USER`, en `forUser`). El ingreso, solo después de comprobar la
  contraseña: antes lee únicamente la cuenta, porque Prisma hace más SELECT para quien tiene
  membresías, y lo que tarda la respuesta diría qué usuarios existen.
  `TenantPrisma` no tiene `$transaction` ni las variantes `Unsafe` del SQL, ni admite llamadas
  encadenadas (`findUnique(…).notes()`): se usa `include` o `select`. Una tabla nueva va en
  `TENANT_MODELS` o en `GLOBAL_MODELS` de `src/spaces/prisma-extension.ts`, o toda consulta suya
  falla: `src/spaces/prisma-extension.spec.ts` compara las dos listas con el esquema. Una consulta
  de Prisma lee el contexto cuando se espera, no cuando se crea: se arma y se espera dentro de él.
- Una solicitud que hace varias consultas las hace en una transacción,
  `this.prisma.tenantTransaction(async (tx) => …, opciones)`: una sola conexión, con el espacio
  nombrado una vez (`Promise.all` adentro está bien). Dentro, toda llamada a `TenantPrisma`, también
  la de otro servicio, va a esa transacción, a su conexión y a su rollback. No se anida: adentro no
  se llama a un método que abre la suya (casi todos los que guardan un cambio: el alta, la edición o la
  eliminación de un caso, de un usuario, de un módulo o de una entrada de un catálogo, y la
  configuración) ni a `withSpace` y los demás, que lanzan un error, y no se abre en `allSpaces`.
  `fn` espera todo lo que empieza: lo que queda corriendo cuando termina falla con P2028, porque la
  transacción ya se cerró. Una consulta sola no la necesita: `TenantPrisma` ya la corre con su
  espacio. Una función que recibe el cliente se tipa con `ScopedClient` si sirve dentro o fuera de
  una transacción (`xlsxExport`), y con `ScopedTx` si tiene que correr dentro de una
  (`allocateTicketNumbers`, que toma un candado hasta el INSERT): ahí `TenantPrisma` no compila.
- La auditoría (`src/audit`, tabla `AuditLog`) anota quién hizo qué, cuándo y desde dónde. Un servicio
  recibe `AuditService`, que es global, y la escribe de una de dos formas:
  - Un cambio, con `await this.audit.record(tx, { action, target, details })` dentro de la
    `tenantTransaction` que lo guarda, después de sus escrituras: la fila y el cambio quedan los dos o
    ninguno. Nada lento va ahí adentro: se hace antes de abrirla (el hash de una contraseña). De una
    edición, `changedFields` (`src/common/changed-fields.ts`) saca solo lo que cambió, con su valor de
    antes y el de ahora, y responde `null` si no cambió nada: entonces no hay fila. Antes de leer el
    valor de antes, la edición toma su candado con `await lockEdit(tx, 'company', spaceId, id)`
    (`src/spaces/edit-lock.ts`), o sin el id para lo que un espacio tiene uno solo: sin él, la segunda
    de dos ediciones opuestas a la vez no ve ningún cambio, no deja fila, y la auditoría termina
    diciendo lo contrario de lo que hay. Un caso lo toma también, aunque su edición no se audite: qué
    permiso pide depende del estado que tiene. Algo nuevo que se edite agrega su nombre a `EditedKind` y su
    caso a `src/database/concurrent-edits.db-spec.ts`. El número de cada candado consultivo del API
    (7310 a 7314) está en el comentario de `EDITS_LOCK`.
  - Lo que no es un cambio (un ingreso, una exportación), con
    `this.audit.recordDetached({ action, target, details })`, sin `await`: se escribe después de
    responder, nunca lanza un error, y si no se puede escribir lo dice el log. Quien puede anotarla
    otra vez, como `JwtGuard` con la entrada de un superadministrador, da `lost`, que se llama
    entonces. Al detenerse, el API espera un momento a las que falten.

  Las acciones y la forma de los `details` de cada una están en `src/audit/actions.ts`: un dato de
  más no compila, y una acción nueva se agrega ahí (`AuditDetails` y `AUDIT_SCOPES`, que dice si su
  fila es del espacio del contexto, de toda la instalación o una de cada una, `both`, como
  `space.suspended`). `record(tx, evento, [2, 5])` la copia además en esos espacios, dentro de la misma
  transacción: es para lo que la consola hace con la cuenta de alguien y sus espacios tienen que saber,
  como `user.password_reset`. Nunca van una contraseña, una clave ni su pista, los bytes de un archivo ni el
  texto de un caso; `sanitizeDetails` quita además lo que tenga un nombre así y recorta los textos
  largos. Quién, el espacio, la dirección y el navegador salen del contexto; solo lo que el contexto
  no sabe (el ingreso, el arranque) da su `actor`. Las filas no se cambian ni se borran, tampoco
  como dueño de la tabla: en una base de pruebas se van con la base.

  Una acción nueva lleva además su frase en español en `web/src/app/core/audit-sentences.ts`
  (`ACTIONS`), que es lo que muestra **Auditoría**: su grupo y su nombre en el filtro, lo que dice la
  línea y, en `facts`, los datos que se ven al abrirla. Sin ella falla `src/audit/sentences.spec.ts`, que
  compara las dos listas. `GET /api/audit` y `GET /api/admin/audit` (`audit-reader.ts`) solo leen, por
  páginas que siguen desde un id: las fechas son instantes que arma la web con la hora del navegador. Una
  edición guarda solo lo que cambió, y por eso el nombre de una empresa, un responsable, un tipo o un
  módulo se busca al leer.
- Las alertas (`src/alerts`, tabla `Alert`) salen de la auditoría, y ningún otro servicio sabe que
  existen: `AlertService` mira cada evento que pasa por `AuditService` y, si alguien tiene que enterarse,
  escribe la alerta en la misma transacción que su fila. Lo que cambia quién es superadministrador deja
  siempre una fila que sea una alerta, también en `SeedService`. Una nueva se agrega en tres lugares: su tipo, para
  quién es y lo que dice, en `alerts.ts`; y cuándo aparece, en `alertsOf` de `alert.service.ts`. Los
  ingresos fallidos se cuentan en memoria (`FailureWindow`), y `dedupeKey` evita que un reinicio repita
  una. Se cuentan todos: el que `LoginAudit` no anota, por su límite de filas por minuto, pasa por
  `AuditService.withoutRow`, que se lo muestra a `AlertService` y escribe solo la alerta. Una alerta que no
  se pudo guardar la da el fallo siguiente (`lost`), y solo los primeros usuarios y direcciones de cada
  ventana tienen la suya (`OWN_ALERTS`): cualquiera puede provocarlas. Una alerta nueva que alguien sin
  cuenta pueda causar necesita un tope parecido, y un tipo que empiece por `login.`, que en la lista y en el
  webhook va aparte. Cuando la alerta ya está guardada se avisa a los navegadores abiertos, con un evento
  `alerts` sin datos que solo reciben los administradores de ese espacio, y al webhook
  (`alert-webhook.ts`), que sale por `guardedFetch` como las peticiones a la IA. Nada de eso demora ni hace fallar lo que la causó. Lo que
  cada uno ha leído está en una preferencia suya del espacio (`alerts.read`) y, para la consola, en
  `User.alertsReadId`.
- Los avisos de asignación (`src/notices`, tabla `Notice`) los escriben solo `TicketsService.create` y
  `update`, en su misma transacción, con `writeAssignmentNotices`: uno para el usuario de cada responsable que
  la escritura le da al caso, si no es quien actúa ni el asistente y todavía puede ver los casos del espacio.
  `planTicketUpdate` sigue puro, y dice qué responsables agrega y quita. Lo que asigne casos de otra forma decide
  si avisa: la importación de una hoja y la de un espacio no lo hacen. Toda escritura que cambia lo que muestra
  la campana de alguien avisa a sus flujos en ese espacio con `EventsService.noticesChanged`, confirmada la
  transacción y nunca antes, con un evento `notices` sin datos: dar o quitar un responsable (quitarlo borra los
  avisos sin leer de su usuario en ese caso), cambiar o quitar el usuario de un responsable (se borran los que
  no había leído de sus casos), archivar, desarchivar o eliminar un caso con avisos (`noticeHolders` dice de
  quiénes, antes de cambiarlos) y marcar avisos como leídos (`NoticesService`, solo si marcó alguno: sus otras
  pestañas y equipos los seguirían contando como nuevos). La excepción es el arranque: si convierte en el
  asistente la cuenta de alguien del equipo (`unlinkAdopted`, en `SeedService`), le quita en esa transacción el
  responsable del que era usuario, con una fila `catalog.assignee.updated` del sistema, y borra todos sus avisos
  sin leer, sin evento, porque todavía no hay flujos abiertos. `GET /api/notices` deja fuera los casos
  archivados. Lo leído es una columna de cada aviso (`readAt`), y sus rutas van bajo `/api/notices`, no bajo
  `/api/tickets`: `ChangeEventsInterceptor` le anunciaría a todo el espacio un cambio de casos.
- `src/spaces/client-guard.spec.ts` falla si `PrismaService`, `PrismaClient`, `TransactionClient`
  o `ScopedPrisma` aparecen en el código fuera de los archivos que los necesitan (el cliente raíz y
  su módulo, los clientes de los espacios, el health, `db-roles`, las pruebas de la base de datos y
  las ayudas de las pruebas; la lista, con el motivo de cada uno, está en el spec), y si una consulta
  se llama de forma encadenada (`findUnique(…).notes()`). Los comentarios y los textos no cuentan.
  Además de saltarse el espacio, el cliente raíz dentro de una transacción espera otra conexión, y
  con el pool ocupado falla con P2024; la transacción de `ScopedPrisma` se abre sin `set_config`, y
  `PrismaModule` no lo exporta.
- Las claves únicas son de cada espacio, y una búsqueda por una de ellas nombra el espacio:
  `spaceId_key` (configuración), `spaceId_priority` (SLA), `spaceId_provider` (IA),
  `userId_spaceId_key` (preferencias), `spaceId_number` (casos) y, en los catálogos,
  `spaceId_sortKey` o `spaceId_nameKey`. Un `upsert` va por la clave de su espacio
  (`where: { spaceId_key: { spaceId, key } }`): `TenantPrisma` la deja como viene, y Prisma lo corre
  en la base como una sola sentencia (`INSERT … ON CONFLICT`). La columna `spaceId` toma por
  default el espacio de la transacción (`app.space_id`, que pone `TenantPrisma`), y sin él la base
  rechaza la fila (P2011); aun así, toda escritura de primer nivel da su `spaceId`, el de
  `currentSpaceId()` o el de la fila de la que cuelga, y el SQL escrito a mano lo nombra. Los creates
  anidados en un caso (sus notas, su historial) toman el del caso. El texto de ese default en
  `schema.prisma` es el que guarda PostgreSQL, byte por byte: con otro, `migrate diff` ve una
  diferencia.
- Una fila solo apunta a filas de su espacio: las claves foráneas entre tablas de un espacio son de
  dos columnas, `(xId, spaceId)` hacia `(id, spaceId)`, así que una referencia a una fila de otro
  espacio falla igual que una a una fila que no existe (P2003, el 400 de `PrismaExceptionFilter`), y
  un trigger rechaza todo cambio del `spaceId` de una fila (SQLSTATE 23514). Por eso una escritura
  da los ids de sus relaciones (`companyId`, no `company: { connect }`): `npm run lint` falla con
  `connect` y `connectOrCreate` en `src/` (`no-restricted-syntax`, en `eslint.config.mjs`), que
  copiarían el `spaceId` de la fila conectada, aunque sea de otro espacio. Tampoco `disconnect`, que
  pondría `NULL` también en `spaceId` (P2011): se escribe `moduleId: null` o `parentId: null`. El
  módulo de un caso y el padre de un módulo son `Restrict`, como los demás catálogos: un módulo en
  uso o con submódulos no se borra (el API los desactiva). `prisma migrate diff` no ve el trigger
  ni el `NULLS NOT DISTINCT`; los prueba `src/database/spaces.db-spec.ts`, con las claves foráneas
  y sus acciones.
- El código de un caso (`SOP-00012`) sale de su número dentro del espacio, `Ticket.number`, nunca de
  su id: `ticketCode(number)` de `src/common/labels.ts`. La lista se ordena por `number` y un código
  en la búsqueda se busca por él; las rutas siguen yendo por el id. El número se asigna con
  `allocateTicketNumbers(tx, spaceId, cantidad)` (`src/spaces/ticket-numbers.ts`), dentro de la
  transacción que crea los casos: `Ticket.number` no tiene default, así que un create sin él no
  compila. Mientras la instalación tiene un solo espacio, este numera por id
  (`Space.lastTicketNumber` nulo): cada caso recibe un id de la secuencia de `Ticket` y ese mismo
  número, y se crea con los dos (`{ ...slot, ... }`), así que los códigos siguen siendo los de
  siempre, también con altas a la vez desde la web, el MCP y una importación. Con un contador, el
  número sale de `lastTicketNumber` y el id, de la secuencia; la importación, que mantiene abierta
  su transacción hasta 120 s, reserva antes su bloque de números en una transacción corta. Crear el
  segundo espacio pasa al contador, en la misma transacción, a los que numeraban por id
  (`switchToCounters`): siguen desde el mayor número que dieron, el de un caso ya eliminado también,
  y no hay vuelta atrás. Las asignaciones toman `pg_advisory_xact_lock_shared(7312, spaceId)`
  (`TICKET_NUMBERING_LOCK`), y el paso al contador lo toma en exclusivo: espera hasta 3 s a los
  casos que se están guardando y, si no terminan (una importación), el espacio no se crea (503). Con
  contador, el número de un caso ya no es su id, que es lo que el servidor MCP de la v1 daba por
  hecho: `McpClientGuard` (`src/tickets/mcp-client.guard.ts`) responde 409 al usuario asistente en
  las rutas de un caso o de un adjunto por su id, si su servidor no dice ser `mcp/2` o posterior.
  `src/database/admin-spaces.db-spec.ts` prueba el paso al contador con altas en curso, y
  `numbering.db-spec.ts`, las altas simultáneas en los dos modos, y que el historial, las
  observaciones de un caso y el SLA de una importación quedan en el espacio del caso.
- El archivo de un adjunto va en la carpeta de su espacio, `UPLOAD_DIR/<spaceId>/` (`api/uploads/1/`
  en desarrollo, `/data/uploads/1/` en Docker); las subidas en curso siguen en `.incoming`, en la
  raíz. Sus rutas salen de `src/tickets/upload-dir.ts`, nunca de unir a mano la carpeta y el nombre:
  `storedFilePath` rechaza todo nombre que no sea de los que genera `storedName()` o el
  `dup-<id>-<nombre>` que dejó la migración `20261114130000`, así que nada se lee ni se borra fuera
  de su carpeta; `locateStoredFile` busca también en la raíz, donde la v1 dejaba los archivos, y
  `removeStoredFiles` borra en los dos lugares. Al arrancar, `AttachmentsService` pasa los archivos
  que siguen en la raíz a la carpeta del espacio de su adjunto, que lee con `allSpaces`
  (`storedNameSpaces`), y los que ningún adjunto nombra, a la del espacio por defecto
  (`relocateFlatFiles`): borra de la raíz una copia que ya estaba en la carpeta con los mismos
  bytes, y uno distinto con el mismo nombre lo deja donde está y lo dice en el log.
  `src/database/attachments.db-spec.ts` lo prueba con archivos de verdad.
- El logo de cada espacio tiene su versión en `Space.logoHash` (`Logo.version`, el `?v=` que la web
  pone en su dirección), que `GET /api/branding/logo?v=<versión>` usa para encontrarlo sin sesión.
  `BrandingService` la completa al arrancar, y cambiar o quitar el logo la escribe en la misma
  transacción (`src/database/branding.db-spec.ts`).
- Lo que es de todo el equipo se guarda en `settings`, una fila por clave en cada espacio. Lo que
  cada persona elige para su propia vista (las columnas de la lista de casos, por ejemplo) va en
  `preferences`, que siempre trabaja sobre el usuario de la sesión: una preferencia nunca es global.
  Su valor es una columna `json` (no `jsonb`, que reordena las claves de un objeto): vuelve tal como
  se envió.
- Toda ruta cuenta para el límite general de `src/common/throttle.ts`, sin hacer nada: por usuario
  cuando la solicitud trae un token válido, en la cabecera o en la cookie (se revisan la firma y la
  caducidad, sin leer la base de datos) y por dirección IP cuando no. La dirección es `req.ip`, que
  sale del `X-Forwarded-For` de nginx por el `trust proxy` de `src/app.setup.ts`, agrupada con
  `clientAddress`: nunca se lee ese encabezado a mano. Antes que el API, el nginx de la web pone sus
  propios límites a cada dirección, que escribe `web/limits.sh` al arrancar el contenedor con las
  variables `NGINX_*`. Son altos porque un equipo entero puede llegar desde una sola dirección (una
  oficina, o Docker Desktop), y la suite e2e corre con los valores por defecto: si una pantalla
  nueva los alcanza, pide de más. nginx necesita la dirección antes de contar nada: la expresión de
  `limits.sh` que la saca de `X-Forwarded-For` no puede demorarse con una cabecera larga.
- El ingreso tiene además dos contadores en memoria, en `src/auth/`: los ingresos fallidos de cada
  dirección (`AddressFailures`, `LOGIN_RATE_LIMIT`) y los intentos fallidos de cada usuario
  (`LoginFailures`), que también cuentan las contraseñas actuales incorrectas de
  `POST /auth/password`: cinco seguidos desde una dirección lo bloquean para ella, y cien en 15
  minutos, para todas menos las últimas desde las que ese usuario ingresó (`KnownAddresses`), de modo
  que nadie deja fuera a otro de donde trabaja, ni con muchas direcciones. Cada intento se cuenta
  antes de comparar la contraseña, sin nada esperado entre la revisión y la cuenta, y uno correcto
  lo descuenta: así, intentos enviados a la vez no pasan juntos la revisión. Un 429 propio se lanza
  con `TooManyAttemptsException` (`src/common/retry-after.ts`), que escribe `Retry-After` con los
  segundos que faltan.
- La sesión es un JWT que solo dice quién es el usuario (`{ sub, ver }`, `src/common/session-token.ts`).
  Lo que responden sus rutas está en `src/auth/session.dto.ts`.
  - La web, que envía `X-Soporte-Client: web` en cada petición, la recibe en una cookie `HttpOnly`
    (`src/common/session-cookie.ts`) y nunca en el cuerpo. Cualquier otro cliente recibe `token` en el
    cuerpo, para `Authorization: Bearer`, y ninguna cookie. Si llegan las dos, gana la cabecera.
  - El nombre de la cookie, `st_session_` y 8 cifras hexadecimales, sale de `JWT_SECRET`: un navegador
    envía las cookies de una máquina a todos sus puertos, y con un nombre fijo, dos instalaciones en la
    misma se quitarían la sesión.
  - Una petición con la cookie que no sea GET, HEAD ni OPTIONS pasa por `requireOwnSite`
    (`src/common/own-site.ts`): pide `X-Soporte-Client: web`, y que `Sec-Fetch-Site` o, sin él, el
    `Origin` sean los de la propia web. El `Origin` se compara con el `Host` que usó el navegador, con
    su puerto, así que `web/nginx.conf` lo pasa con `$http_host`. El API no habilita CORS, y no se
    habilita: es lo que impide que otra página ponga esa cabecera.
  - `POST /auth/session` cambia el token que guardaba la web de antes por la cookie, con la misma
    caducidad. `POST /auth/space` comprueba que el usuario puede trabajar en un espacio y lo anota en la
    auditoría; no da otro token, porque cada petición nombra su espacio.
- `User.mustChangePassword` dice que la contraseña se la dio a alguien un superadministrador, desde la
  consola. Solo la consola lo enciende: ni Usuarios, donde la pone el administrador de un espacio, ni el
  asistente, que no es una persona. Lo apaga quien cambia su propia contraseña por otra distinta, y la que
  pone después un administrador en Usuarios. `AuthService.changePassword` compara la contraseña actual antes
  de su transacción, y dentro de ella, con el candado de las ediciones de ese usuario, comprueba otra vez la
  sesión (`sessionStands`): si la consola o Usuarios le pusieron otra mientras tanto, responde 401 y esa
  queda. Mientras `mustChangePassword` está encendido, `JwtGuard` solo deja pasar esa sesión a las rutas
  con `@NoSpace({ passwordPending: true })` y a las públicas; las demás responden 403 con el código
  `PASSWORD_CHANGE_REQUIRED` (`src/common/password-change.ts`). Son `GET /auth/me`,
  `POST /auth/password` y `POST /auth/session`, y `src/common/auth.spec.ts` falla si se agrega otra.
- Lo que se guarda cifrado con `APP_SECRET` (`src/common/crypto.ts`) va ligado a su lugar:
  `encryptSecret(valor, lugar)` y `decryptSecret(guardado, lugar)`, con el mismo texto, que AES-GCM
  comprueba sin guardarlo. El de una API key de la IA es `aiKeyPlace(spaceId, provider)`
  (`src/ai/ai-keys.ts`). Los valores de la v1 (sin el prefijo `v2.`) se leen todavía, y `AiKeysUpgrade`
  los vuelve a cifrar al arrancar.
- Una contraseña nueva pasa por `refuseWeakPassword` (`src/users/passwords.ts`): al menos 10
  caracteres, fuera de la lista de `assets/common-passwords.txt` (una por línea, en minúsculas) y
  distinta del nombre de usuario. `PASSWORD_COST` es el costo de bcrypt; si sube, cada contraseña se
  vuelve a guardar cuando su dueño ingresa, y `DUMMY_HASH` se calcula de nuevo con él.
- bcrypt solo se llama dentro de `passwordWork` o con `hashPassword` (`src/users/credentials.ts`), que hacen una
  contraseña a la vez: trabaja en el único hilo del API, en trozos de 100 ms, y veinte a la vez detenían cuatro
  segundos a todos los espacios. Todo lo de un ingreso va en un solo turno, para que el tiempo de la respuesta no
  diga qué usuarios hay. Uno que no encontró lugar (429) no cuenta como fallido: no se comparó nada.
- Toda ruta dice quién puede usarla con un decorador de `src/common/auth.ts`, en el método o en el
  controlador (el del método gana):

  | Decorador | Quién entra |
  | --- | --- |
  | `@Public()` | Cualquiera, sin sesión y sin espacio. |
  | `@NoSpace()` | Quien tiene sesión, también sin haber elegido un espacio: lo que es del usuario y no de un espacio (Mi cuenta, la lista de sus espacios). |
  | `@Member()` | Todos los que trabajan en el espacio. |
  | `@Permission('casos.ver', …)` | Quien tiene todos esos permisos. |
  | `@AnyPermission('casos.editar', …)` | Quien tiene al menos uno. |
  | `@SpaceAdmin()` | El rol de sistema Administrador y los superadministradores: el logo, la auditoría y las alertas del espacio, que ningún permiso cubre. |
  | `@Superadmin()` | Los superadministradores, en un espacio o en ninguno: la consola. |

  Se niega por defecto: `PermissionsGuard` rechaza a todos en una ruta sin decorador, también a un
  superadministrador, y lo registra como error. Dos decoradores en la misma ruta no dejan arrancar el
  API. Una ruta nueva lleva el suyo, según la matriz de la sección 4 de
  [docs/multi-tenant.md](docs/multi-tenant.md), y su línea en `INVENTORY` de
  `src/common/auth.spec.ts`, que falla si una ruta queda sin decorador o cambia de requisito sin que
  nadie lo decida. Los permisos son 11 y fijos (`PERMISSION_KEYS`), y se nombran siempre por su clave
  (`'casos.ver'`), también en la web; los nombres del enum de Prisma (`CASOS_VER`) solo se usan para
  leer o escribir `SpaceRole.permissions`. `casos.editar`, `casos.cerrar`, `casos.archivar` e
  `importar` traen consigo `casos.ver`.
- `@CurrentUser()` da el usuario de la sesión (`AuthUser`), como `JwtGuard` lo leyó de la base de
  datos en esa misma solicitud, nunca como lo dice el token: `superadmin`, `space`, `spaceRole`,
  `permissions` (lo que se mira para decidir) y `viaSuperadmin`, si entró al espacio sin ser miembro.
  Sin un espacio elegido, `space`, `role` y `spaceRole` son `null` y no hay permisos.
  `@CurrentSession()` da lo que dice el token, y el token mismo.
  `role` es el rol de sistema, `ADMIN` o `AGENT`, y `null` en un rol propio del espacio: queda en las
  respuestas para los clientes de la v1, y ninguna ruta lo recibe (un rol se elige con `roleId`). Quien
  no tiene el permiso recibe un 403 que escribe `noPermission`: con un rol de sistema, «Solo un
  administrador puede hacer esto.», que citan `mcp/GUIA.md` y las pruebas; con uno propio del espacio, «No
  tienes permiso para hacer esto en este espacio.», o «No tienes permiso para hacer esto.» si la
  instalación tiene uno solo. En una ruta `@Superadmin()` es «Solo un superadministrador puede hacer
  esto.».
- Lo que depende de qué trae la solicitud, y no solo de la ruta, lo pide el servicio con
  `requirePermissions(tx, user, [...])`. Los permisos de un caso los da `requiredTicketPermissions`
  (`src/tickets/ticket-permissions.ts`), la misma para el alta, la edición y cada fila de una hoja: lo que
  escriba casos de otra forma la usa también. Es una tabla con una entrada por campo de `TicketInput`: un
  campo nuevo no compila sin la suya, y lleva su fila en `ticket-permissions.spec.ts`.
- Un cambio de rol, una baja y una activación no cierran la sesión de nadie, que es la de todos sus
  espacios: valen desde la siguiente solicitud, porque `JwtGuard` lee la membresía en cada una. Lo que
  avisan, confirmada la transacción, es a los flujos de `/api/events`: `membershipChanged` (otro rol, o
  entrar a un espacio), `membershipEnded` (desactivado o fuera de él), `rolesChanged` (el rol que tiene
  dejó de ser el mismo) y `spaceClosed` (suspendido o eliminado).
- Todo lo que cambia la contraseña de un usuario, o lo deja fuera de toda la instalación, escribe además
  `END_SESSIONS` (`src/common/session-token.ts`) en el mismo `update`: sube su `tokenVersion`, y
  `JwtGuard` rechaza desde entonces todo token firmado antes. Un token se firma siempre con
  `tokenPayload(user)`, que lleva esa versión. Una vez hecha la escritura (y confirmada la
  transacción, si la hay), avisa con `EventsService.sessionsEnded(id)`: `JwtGuard` mira el token del
  flujo de `/api/events` solo al abrirlo, y ese aviso cierra al instante los flujos de ese usuario.
  Sin él quedarían abiertos hasta la siguiente comprobación del flujo, cada 25 segundos.
  `src/events/events.controller.spec.ts` busca en `src/` los archivos que importan `END_SESSIONS` y
  falla si alguno no avisa, y falla también si algún archivo escribe `tokenVersion` por su cuenta (un
  `increment`, un valor, una asignación o el SQL de una consulta escrita a mano) en vez de usar
  `END_SESSIONS`.
- Una ruta que recibe archivos fija en `limits` de multer el tamaño y el número de archivos, y los
  campos de texto que admite (`FEW_FIELDS` de `src/common/uploads.ts` si no lee ninguno), y declara
  sus interceptores con `@Uploads(limits, FileInterceptor(…))` (o `FilesInterceptor`), de ese mismo
  archivo, y ningún otro `@UseInterceptors`: antes de multer pone `uploadErrors(limits)`, porque sus
  mensajes llegan en inglés, y después `SpaceContextInterceptor`, que vuelve a entrar al contexto de
  la solicitud. Los callbacks de multer (`fileFilter`, el storage, los límites) corren fuera del
  contexto: no leen el espacio ni usan `TenantPrisma`, y lo que necesita el espacio se hace en el
  servicio. `src/spaces/route-inventory.spec.ts` falla si una ruta con archivos no usa `@Uploads`, y
  si cambian las rutas con archivos o las `@Public()` sin que nadie lo decida: una ruta pública
  corre sin espacio, y la que lee los datos de uno lo nombra con `withSpace`, como el logo de la
  pantalla de ingreso. Lo que se guarda en disco va con `diskStorage` a una carpeta temporal en el
  mismo volumen y se mueve a su lugar con sus registros, como los adjuntos
  (`src/tickets/attachments.controller.ts` y `attachments.service.ts`). El nginx de la web no deja
  pasar más de 1 MB salvo en las rutas que reciben archivos: una nueva se agrega a una de las
  `location` de `web/nginx.conf` con su propio `client_max_body_size`, o responde 413 antes de
  llegar al API. Solo el logo se recibe en memoria. Lo demás que hay que leer entero, como las
  imágenes para la IA, va al disco, y se lee cuando ya tiene su lugar (`withImages` de `AiController`). Una lectura
  más pesada en memoria se mide contra el `mem_limit` del API en `docker-compose.yml`.
- Un archivo demasiado grande para una sola petición llega por partes, como el que se importa a un espacio
  (`PUT /api/admin/imports/uploads/<id>/parts/<n>`): cada parte son sus bytes, sin formulario, así que esa
  ruta no usa `@Uploads`. Lee la petición ella misma, hasta `PART_BYTES`, y su `location` de nginx deja pasar
  poco más. Se puede repetir una parte, y quien sube pregunta cuáles llegaron para seguir desde ahí.
- Lo que el API pide a una dirección que escribió una persona va con `guardedFetch`
  (`src/ai/guarded-fetch.ts`), y hoy es solo la del proveedor de IA compatible: resuelve el nombre,
  rechaza las direcciones que no son de internet salvo las de `AI_ALLOWED_HOSTS`, se conecta a la
  que revisó, no sigue redirecciones y lee hasta `MAX_ANSWER_BYTES` de la respuesta. Con el `fetch`
  de Node, quien configura un espacio llegaría por el API a la base de datos, a los demás
  contenedores y a la red donde corre, y podría agotar su memoria con una respuesta sin fin. Por lo
  mismo, toda ruta que llama a la IA lo hace dentro de `run` de `AiController`, que no deja a un
  espacio pasar de `MAX_CALLS` a la vez. Las imágenes cuentan aparte, en bytes: ocupan unas seis veces su
  tamaño hasta que la IA responde, y las de todos los espacios tienen que caber en la misma memoria
  (`MAX_SPACE_IMAGE_BYTES` y `MAX_API_IMAGE_BYTES`).
- Un tope a lo que alguien tiene en curso a la vez (los flujos en vivo de un usuario, las solicitudes a
  la IA de un espacio) se cuenta con `Slots` (`src/common/slots.ts`), y el 429 se lanza con
  `TooManyAttemptsException`. Lo que puede esperar su turno en lugar de rechazarse (los archivos, el dashboard,
  las contraseñas) usa `Turns` (`src/common/turns.ts`): cuántos van a la vez, cuántos lugares tiene cada dueño
  (un espacio, un usuario o una dirección) y cuánto se espera. Los dueños se turnan, así que uno que pide sin
  parar no hace esperar a los demás por todo lo que pidió, y lo que pidió alguien que ya cerró la conexión
  (`Asker.left`) no se hace.
- El flujo de `/api/events` es de un espacio: toma al abrirse el espacio, el usuario y los permisos,
  y solo recibe los cambios de ese espacio (`SpaceEvent.spaceId`, que no sale del API), así que el
  navegador no tiene nada que filtrar. Los casos llegan a quien tiene `casos.ver`. Cuando cambia lo
  que el usuario puede hacer ahí, el API manda `session` y lo cierra; la web vuelve a leer quién es y
  abre otro. El flujo comprueba la sesión al abrirse y en cada latido: al abrirse, por lo que cambió
  entre `JwtGuard` y él, que ningún aviso le dijo. Cada usuario tiene hasta `EVENTS_MAX_STREAMS`
  abiertos (`src/events/open-streams.ts`). Uno cuyo navegador se fue mientras `JwtGuard` leía no se
  abre (`socket.destroyed`): Nest ya no se enteraría de que se fue.
- El navegador no guarda ninguna respuesta del API: `configureApp` les pone
  `Cache-Control: no-store` a todas. La dirección es la misma en todos los espacios, y con **Atrás**
  el navegador muestra lo que guardó sin volver a pedirlo: los casos del último espacio, bajo la
  dirección de otro. Solo una respuesta que vale igual para todos dice otra cosa en su ruta, como el
  logo, que se pide por su versión.
- Las pruebas de `npm test` no usan base de datos: sustituyen `TenantPrisma` por un objeto con las
  llamadas que esperan, armado con `fakeTenantPrisma(tablas)` de `src/common/testing.ts`
  (`new Servicio(db.client)`, o `{ provide: TenantPrisma, useValue: db.client }`), que le agrega un
  `tenantTransaction` con los controles del real. Las tablas de mentira no filtran por espacio: la
  prueba mira lo que el servicio les pasa. Una prueba que llama a un servicio corre dentro de un
  espacio, `it('…', () => inSpace(TEST_SPACE, async () => { … }))`, o lo llama a través de
  `inRequests(servicio)`, que corre así cada uno de sus métodos; la de un guard corre en
  `inRequest`. El usuario con el que actúa una prueba sale de `testUser({ role: 'AGENT' })`, de
  `ADMIN_USER` o de `AGENT_USER`; la fila que leen el ingreso y `JwtGuard`, de `storedUser` con
  `storedMembership`, o con varias `memberOf(espacio, rol)` para quien está en varios espacios,
  junto con las filas de `spaceTable(storedSpace(1), …)`; una petición de la web, con su cookie y su
  `X-Space`, de `asWeb(petición, token, 'espacio-2')`; y las tablas de usuarios, membresías y roles,
  con su rollback, de `fakeAccounts(filas)` de `src/users/testing.ts`. Un servicio que escribe en la
  auditoría recibe `audit.service`, con `const audit = fakeAudit()`, y la prueba mira
  `audit.events`: lo que anotó, en orden, con su espacio y sin lo de una transacción que falló. Una
  aplicación de prueba con un guard de mentira usa `{ provide: APP_GUARD, useValue: spaceGuard() }`,
  que llena el contexto como `JwtGuard` (las rutas con archivos lo necesitan), y una que importa el
  `AppModule`, `withFakeDatabase`, que da el mismo objeto como los tres clientes.
  `src/app.http.spec.ts` arranca el `AppModule` entero, con `configureApp` como `main.ts`, y le
  habla por HTTP con supertest: ahí se prueba lo que solo existe al unir las piezas (los guards
  globales y su orden, el `ValidationPipe`, el filtro de errores de Prisma). Jest carga el
  `@nestjs/jwt` real, que se publica solo como módulo ES: `jest.esm-transform.cjs` lo pasa a
  CommonJS (los paquetes que convierte están en `transformIgnorePatterns` de `package.json`).
  `@nestjs/config` se sustituye siempre en las pruebas, para que nunca lean un `.env`.
- Lo que solo se ve en un PostgreSQL de verdad va en un `*.db-spec.ts` de `src/database/`, que solo
  corre `npm run test:db`: las migraciones sobre los datos de una instalación (`migrations`), el rol
  del API (`db-roles`), las claves y el trigger de los espacios (`spaces`), el nombre repetido de un
  catálogo, que solo una base de verdad rechaza (`named-catalog`), la numeración de los casos con
  altas a la vez (`numbering`), los archivos de los adjuntos por espacio (`attachments`), el logo de
  cada espacio (`branding`), la sesión de quien está en varios espacios (`session`), los clientes de
  los espacios (`tenant-context`: dentro de `tenantTransaction`, una llamada de `TenantPrisma` corre
  en la conexión y la transacción de su `tx`, ve lo que no se confirmó y se deshace con ella, el
  trabajo que queda corriendo falla, cada llamada se redirige una sola vez, y un `upsert` por la
  clave de su espacio es una sola sentencia) y el default de `spaceId` (`guc-defaults`: una fila sin
  espacio se rechaza, `set_config` dura solo su transacción y no pasa a otra del pool, y los creates
  anidados toman el espacio del caso), los roles y las membresías (`memberships`: lo que rechazan
  sus triggers y sus claves, y lo que se lee en `forUser` y en `allSpaces`), las cuentas
  (`accounts`: el alta, quien también está en otro espacio, el último administrador con dos
  ediciones a la vez, y lo que hace el arranque), los espacios y sus miembros como los maneja un
  superadministrador (`admin-spaces`: varios creados a la vez, el paso al contador de los casos con
  altas en curso, el predeterminado, y lo que no deja arrancar al API), lo que borra la eliminación
  de un espacio (`space-purge`: cortada después de cada una de sus transacciones y retomada, con
  miles de casos, con otro espacio cuyas filas no cambian, y con cada tabla de un espacio que tenga
  la base), los usuarios, los superadministradores y los asistentes de la consola (`admin-accounts`:
  el último superadministrador con dos ediciones a la vez, un asistente por espacio, y que no se lea
  ni se escriba en otro), las API keys de la IA ligadas a su espacio (`ai-keys`) y la auditoría
  (`audit`: una fila no se cambia ni se borra, tampoco como dueño; quién puede escribir las de toda
  la instalación, también después de restaurar un respaldo; y lo que escribe `AuditService`), lo que
  la pantalla lee de ella (`audit-viewer`: cada espacio lo suyo, la consola todo, y las páginas de
  una tabla con 100 000 filas por el índice), las alertas (`alerts`: quién ve cada una, una sola por
  asunto y ventana, lo que cada quien ha leído, y que no queden si se deshace lo que las causó), las
  filas de auditoría que deja un cambio de la configuración (`config-audit`), el paquete de un espacio
  (`space-package`: lo que se importa es lo que se exportó, columna por columna y archivo por archivo; el
  respaldo de la v1 con los números de `fixture.json`; una importación que falla en cada tabla, que no
  deja nada; y los demás espacios, iguales), sacar un espacio y hacer otro por las rutas de la consola, con
  el API entero (`space-transfer`: cifrado, subido por partes, y lo que deja un arranque después de un
  corte), las de dos ediciones
  de lo mismo a la vez (`concurrent-edits`), la lista y la campana recién importados miles de casos,
  sin estadísticas (`large-import`), las conexiones que muchas lecturas del dashboard dejan a los demás
  espacios (`dashboard`), y la seguridad por filas (`rls`: en cada tabla de un espacio,
  qué deja leer y escribir cada contexto, sin el filtro de `TenantPrisma`; los usuarios y sus
  marcas; el índice que usa la lista de casos; un respaldo restaurado, y un dueño de las tablas que
  no es superusuario). Lo que hace el API se prueba con su rol de PostgreSQL, `apiUrl()` de la base
  de prueba, porque las políticas no alcanzan al superusuario de `url`, que prepara los datos y mira
  cómo quedaron; `urlWithContext` da a un cliente sin `TenantPrisma` el contexto que se le pida. Con
  `npm run test:db -- tenant-context` corre solo uno. El `testRegex` de `npm test` busca `.spec.ts`,
  y `.db-spec.ts` no lo cumple. Cada archivo envuelve sus pruebas en
  `describeDatabase(__filename, ...)`: `src/common/dto-messages.spec.ts` carga todo `src/` para
  encontrar los DTO, y sin esa guarda sus pruebas correrían dentro de `npm test`, que no tiene base
  de datos. Cada uno trabaja en bases propias, que crea con `createTestDatabase('<etiqueta>')` (una
  etiqueta distinta por archivo, solo minúsculas y dígitos; las que ya se usan son `empty`, `v1`,
  las que empiezan por `roles`, `spaces`, `catalogs`, `numbering`, `attachments`, `branding`,
  `tenant`, `guc`, `memberships`, `accounts`, `adminspaces`, `adminaccounts`, `spacepurge`,
  `spacepackage`, `spacetransfer`, `aikeys`, `session`, `configaudit`, `edits`, `spaceroles`, `dashboard`,
  `largeimport`, `audit`, `auditrestored`, `auditviewer`, `alerts`, `notices`, `rls`, `rlsrestored` y `rlsowned`; el rol de `apiUrl()`
  se llama como su base, con `app` al final de la etiqueta, y `auditother`, `rlsowner` y
  `rlsownedapp` son otros roles de PostgreSQL) y borra al terminar. Lo que comparten (el CLI de
  Prisma contra una base, `pg_dump`, `pg_restore`, un cliente que se cierra solo) está en
  `src/database/testing.ts`. Para correrlas basta un PostgreSQL 17 desechable en un puerto libre,
  creado como el de `docker-compose.yml`, y Docker:

  ```bash
  docker run -d --name soporte-testdb -e POSTGRES_USER=support -e POSTGRES_PASSWORD=support \
    -e POSTGRES_DB=support_test -p 55430:5432 \
    -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8" \
    postgres:17-alpine
  cd api
  export DIRECT_DATABASE_URL=postgresql://support:support@127.0.0.1:55430/support_test
  DATABASE_URL=$DIRECT_DATABASE_URL npm run test:db
  docker rm -f -v soporte-testdb    # al terminar: borra el contenedor y su volumen de datos
  ```

  En PowerShell, las variables van antes:

  ```powershell
  $env:DIRECT_DATABASE_URL = "postgresql://support:support@127.0.0.1:55430/support_test"
  $env:DATABASE_URL = $env:DIRECT_DATABASE_URL
  npm run test:db
  ```

  Las dos: si existe `api/.env` (el de desarrollo), el cliente de Prisma lo carga al importarse y
  pone en el proceso cada variable que este no tenga; la que faltara llegaría de ahí con la URL de
  desarrollo, y la corrida se detiene (ver abajo). Usan el servidor de
  `DIRECT_DATABASE_URL`, o el de `DATABASE_URL` si la primera no está; `DATABASE_URL` tiene que
  estar siempre. Crean y borran bases con los permisos de esa
  conexión, así que se niegan a correr si el nombre de la base de `DATABASE_URL`, y el de
  `DIRECT_DATABASE_URL` si está, no termina en `_test`: una URL que quedó de desarrollo, o peor, de
  una instalación, perdería una base de verdad. En ese servidor crean `<base sin _test>_<etiqueta>_test`
  (`support_empty_test`, `support_v1_test`); si una corrida interrumpida dejó una, la borran antes de
  empezar. El respaldo de la v1 se restaura con el `pg_restore` de la imagen de PostgreSQL que lo
  creó (la de `fixture.json`), en un contenedor que lo recibe por la entrada estándar: el
  `pg_restore` de la máquina puede ser de una versión anterior a la del respaldo, que no lo lee. Con
  Docker Desktop (Windows, macOS), ese contenedor llega a una base de `localhost` o `127.0.0.1` como
  `host.docker.internal`.

  Las del rol del API (`src/database/db-roles.db-spec.ts`) piden además:
  - que esa conexión sea de un superusuario, como el `POSTGRES_USER` de la imagen: crean roles, entre
    ellos dueños sin superusuario, con y sin CREATEROLE, y le dan y le quitan atributos y membresías
    (CREATEDB, REPLICATION, `pg_write_all_data`, `pg_execute_server_program`, un rol con BYPASSRLS,
    otro con REPLICATION y otro con CREATEROLE) al rol del API, y CREATE en la base de datos a PUBLIC;
  - un servidor que pida la contraseña. La imagen oficial con `POSTGRES_PASSWORD` la pide a quien
    llega por el puerto publicado, como en el ejemplo (dentro de su contenedor no la pide). Nunca
    con `POSTGRES_HOST_AUTH_METHOD=trust`: dejaría entrar una contraseña equivocada, y la prueba que
    la rechaza no probaría nada;
  - en Windows, `127.0.0.1` y no `localhost` en las URLs: con `localhost`, una corrida medida tardó
    312 s en lugar de 43 s.

  Los roles son de todo el servidor, no de una base: crean `<base sin _test>_roles…_test`
  (`support_rolesapp_test` y otros, con el mismo final) y las bases `support_roles_test`,
  `support_rolesowner_test`, `support_rolesplain_test` y `support_rolesrestored_test`, y borran todo al terminar, o al empezar la
  corrida siguiente si una quedó a medias. Una de ellas espera a que `pg_sleep(31)` se corte por el
  `statement_timeout` de 30 s mientras, a la vez, otro `pg_sleep(31)` termina dentro de una
  transacción con el límite de la importación, así que la corrida dura al menos medio minuto más.
  Otras pasan por `PrismaExceptionFilter`, en una aplicación de Nest, los errores 42501 reales de
  Prisma (SQL crudo, consulta de un modelo, lote y transacción interactiva) sobre una tabla sin
  permisos: si una versión nueva de Prisma los informa de otra forma, fallan ahí.

### Web (`web/`)

- Angular con componentes standalone, signals y detección de cambios `OnPush`, sin zone.js
  (`provideZonelessChangeDetection`). Una pantalla se vuelve a dibujar cuando cambia un signal que
  lee o tras un evento de su plantilla, no tras cualquier temporizador o promesa: lo que muestra
  una plantilla es un signal o un `computed`, nunca un campo que cambia sin avisar. Las pruebas
  corren igual, sin zonas (`src/test.ts`), y fallan si un valor de una plantilla cambió sin avisar.
  zone.js queda solo en las pruebas, para `fakeAsync`. Sin zonas, Angular también actualiza la
  pantalla por su cuenta tras un cambio, en el siguiente cuadro o la siguiente tarea del navegador,
  lo que llegue primero: una prueba que espera la siguiente tarea (`nextTask`) no sabe si esa
  actualización ya pasó. Lo que una prueba revisa a medio camino no se responde solo: lo responde la
  prueba (ver `src/app/core/loading.spec.ts`).
- `npm run lint` (ESLint con angular-eslint, en `eslint.config.mjs`) revisa el código y las
  plantillas sin cambiar nada. Exige lo que se describe aquí: `OnPush`, `input()`, `output()` y
  `viewChild()` en vez de sus decoradores, `@if` y `@for` en vez de `*ngIf` y `*ngFor`, componentes
  standalone, `inject()` y `host` en vez de `@HostBinding` y `@HostListener`, además de las reglas de
  accesibilidad de las plantillas. Una regla se apaga solo en la línea que lo necesita y con el
  motivo: `// eslint-disable-next-line regla -- por qué` (en una plantilla, en un comentario
  `<!-- … -->`).
- Estilos con Tailwind CSS. Los colores salen de las variables de `src/styles.css`, nunca de valores
  escritos en el componente, para que funcionen en tema claro y oscuro. Cada uno tiene su uso, y
  `src/styles.spec.ts` mide su contraste en los dos temas: `primary`, `success`, `warning` y `danger`
  son de texto, iconos, bordes y tintes (`bg-danger/10`), legibles como texto chico sobre la página,
  la superficie y el gris elevado (4.5:1); un fondo con texto blanco encima (un botón primario, el
  menú activo, el encabezado de la tabla, un contador) es `bg-primary-fill` o `bg-danger-fill`; el
  borde de un campo, un select o un interruptor es `control-line` (3:1 contra lo que lo rodea), y
  `line` queda para los divisores. Los gráficos tienen sus colores (`--chart-*`), que lee
  `Theme.palette`. Un elemento no se atenúa con `opacity` para decir que está inactivo: lo dice su
  insignia, y su nombre va en `text-muted`. Tampoco un grupo de campos apagados: cada campo deshabilitado lo dice
  él mismo (`.input:disabled`, en el gris elevado y con su texto en `text-muted`, como un select).
- Los iconos son `<app-icon name="…" />` (`src/app/core/icon.ts`): SVG de Material Design Icons
  (`@mdi/js`), del tamaño y el color del texto, que se les dan con clases como al texto. Solo van en
  la aplicación los de `src/app/core/icons.ts`: un icono nuevo se agrega ahí antes de usarlo. Son
  decorativos y quedan ocultos para el lector de pantalla; uno que dice algo que ningún texto a su
  lado dice lleva `label`.
- Lo que se repite en varias pantallas va a una clase de `@layer components` o a un componente.
- Los desplegables son `ng-select`, con un solo tema en `src/styles.css`: no se les da estilo en
  cada componente. Los de los campos de un caso (empresa, estado, responsables, prioridad, módulo y
  tipos de soporte) son los de `src/app/core/case-selects.ts`: cada pantalla les da sus opciones.
  Los responsables y los tipos de soporte de un caso son un conjunto, y su select es `multiple`
  (los chips con su "×", la lista abierta tras cada elección); en un filtro se elige uno solo.
  En las pruebas se manejan como lo haría una persona, con las funciones de
  `src/app/testing/ng-select.ts`. Las demás ayudas de las pruebas (un caso de ejemplo, botones,
  campos, avisos, el texto de un elemento con `textOf`, y `httpTestBed()` para la prueba que
  responde ella misma las peticiones al API, el usuario de la sesión con `sessionUser` y una fila de
  Usuarios con `listedUser`) están en `src/app/testing/`. La ventana de Karma tiene
  el ancho de un teléfono y el alto de una laptop (`src/test.ts`):
  una prueba de una pantalla que se dibuja distinto en una pantalla ancha (`wideScreen()`, de
  `src/app/core/wide-screen.ts`) elige su ancho con `provideScreenWidth`. Una prueba de si algo cabe
  en un ancho le da ese ancho al elemento del componente (`users-tab.spec.ts`): las clases de
  Tailwind de un contenedor (`@container`, `@min-[…]:`) responden a él. Una prueba de cómo se ve en
  una pantalla de cierto tamaño (un teléfono, una pantalla baja, el zoom al 400 %, que deja
  320 × 200) la elige con `resizeScreen` (`src/app/testing/viewport.ts`): las clases de la pantalla
  (`md:`, `lg:`, `short:`) responden a ella, y vuelve a su tamaño al terminar la prueba.
- Las pantallas bajas (`short:`, hasta 30rem de alto: un teléfono de lado, el zoom al 400 %) no
  dejan fijo nada que les quite el alto: la barra del teléfono, y el encabezado y el pie de los
  paneles y diálogos (`.overlay` y `.overlay-body`), se desplazan con el contenido. Ahí no hay barra
  de pestañas después del contenido, a miles de píxeles: las cuatro pantallas están detrás del botón
  "Menú" del encabezado, que las abre debajo de él (`aria-expanded`; Escape lo cierra y deja el foco
  en el botón). En un teléfono de altura normal sigue la barra de pestañas. El
  texto de las personas se parte donde haga falta (`overflow-wrap: anywhere` en el `body`): un
  contenedor flexible o una celda no crece por una palabra larga.
- Un formulario de dos columnas (el caso, el caso nuevo, el paso 2 del caso con IA, los filtros) tiene
  una sola por debajo de `xs:` (26rem, `src/styles.css`): ahí la mitad de la pantalla cortaba a media
  palabra el nombre elegido en un select. Sus campos de toda la fila llevan `xs:col-span-2`, no
  `col-span-2`, que en una columna crearía otra. El valor elegido de un select se escribe entero, en
  las líneas que necesite, y un chip de tipo de soporte (`app-type-chip`) también: nada se acorta con
  puntos suspensivos dejando el resto en un `title`.
- Lo que no se puede deshacer (eliminar) pregunta antes con el servicio `Confirm`, no con el
  `confirm` del navegador.
- Lo que una persona no puede usar (pestañas, botones) se oculta con `Auth.can('<permiso>')`, el
  mismo permiso que pide la ruta del API, o con `Auth.isSpaceAdmin()` para el logo, la auditoría y las
  alertas; no se deshabilita. Las pantallas lo preguntan a `SpaceSession` (`can`), y las de los casos, a
  `caseRights()` (`src/app/core/case-rights.ts`), que separa editar, cerrar y archivar como el API.
  Cada pestaña de Configuración declara lo que pide en `needs` (`settings.ts`), y cada pantalla del menú,
  su permiso en `SCREENS` (`screens.ts`) y en su ruta, con `permissionGuard`. El API responde 403
  de todas formas: ocultarlo es para no ofrecer lo que no va a funcionar.
  - Un caso que se puede leer y no cambiar se muestra como texto, nunca con campos apagados, y ninguna
    pantalla pide al API lo que le va a negar: una que sigue los casos en vivo lo hace con `caseEvents()`
    (`case-events.ts`), que calla cuando la persona deja de poder verlos. El rol puede cambiar con la
    pantalla abierta, y entonces el menú, los botones y las pestañas cambian con él.
  - Los nombres de los permisos, lo que dice cada uno y sus grupos están en `ui.ts` (`PERMISSION_LABEL`,
    `PERMISSION_HELP`, `PERMISSION_GROUPS`). Lo que el API no dejaría dar tampoco se ofrece:
    `withinReach` (`roles.ts`) es el `refuseBeyond` de la web.
  - En las pruebas, `provideActiveSpace()` (`src/app/testing/space.ts`) pone a un administrador en el
    espacio, con todos los botones, y `provideActiveSpace(sessionWith(['casos.ver']))`, a alguien con un
    rol que solo deja eso. Un botón o una pantalla nuevos se prueban con los dos: quien puede lo ve, y
    quien no, no.
  - En Usuarios, la fila de un superadministrador va sin botones para quien no lo es, y la del
    asistente, sin el select de su rol.
  - La configuración de la IA no se lee para saber si está lista: para eso está `Catalogs.aiReady`, que
    sale de `GET /ai/status`.
  - Un texto que manda a una pestaña de Configuración le dice a quien no la ve que eso lo hace un
    administrador, y su prueba revisa los dos casos. Un mensaje del API que llega también a quien no
    puede arreglarlo (los de la IA sin configurar, en `ai.service.ts`) dice quién puede: "Un
    administrador debe ... en Configuración > IA", o "Alguien con permiso de configuración de IA debe ..."
    a quien tiene un rol del equipo.
- La sesión es una cookie que la web no puede leer: ningún token pasa por su código ni queda en el
  navegador. `Auth` (`src/app/core/auth.ts`) guarda solo de quién es, en `st.user`, y un contador de
  renovaciones, en `st.session`, con el que una pestaña sabe que otra cambió la contraseña. Un token
  de la versión anterior, si queda alguno en `st.token`, se cambia una vez por la cookie antes de la
  primera petición (`Auth.opened`).
- Toda petición al API sale por `HttpClient`, y `authInterceptor`
  (`src/app/core/auth-interceptor.ts`) le pone `X-Soporte-Client: web` y el espacio de la pestaña.
  Un `fetch` a mano, como el de `Live`, pone él mismo `WEB_HEADERS` y `SPACE_HEADER`
  (`src/app/core/headers.ts`). Un 401 vuelve a la pantalla de ingreso, salvo cuando un cambio de
  contraseña acaba de renovar la cookie (`Auth.changePassword`, en esta pestaña o en otra del mismo
  usuario): entonces la petición sale otra vez. El cambio de contraseña mismo no espera a nada: si
  el API lo rechaza con 401, vuelve al ingreso. Un 409 `SPACE_REQUIRED` (alguien creó el segundo
  espacio con la pestaña abierta) sale otra vez con el espacio en el que estaba, y un 404
  `SPACE_NOT_FOUND` lleva a elegir otro.
- El espacio de una pestaña es el de su dirección, y lo lleva `SpaceSession`
  (`src/app/core/space.ts`). Con un solo espacio no lo nombra nadie: las direcciones son `/casos`,
  `/tablero`…, y las peticiones van sin `X-Space`. Desde el segundo, las mismas pantallas están en
  `/o/<slug>/…`, y cada petición lo nombra.
  - Una dirección de la aplicación se escribe como si hubiera un solo espacio, y pasa por
    `SpaceSession.link('/casos')`: ni `routerLink="/casos"` ni `navigate(['/casos'])`, que con
    varios espacios darían la vuelta por la redirección. Las pantallas se declaran una vez en
    `app.routes.ts` (`screens`) y valen para las dos formas.
  - Quién puede estar en cada dirección lo deciden los guards de `src/app/core/space-guards.ts`. Una
    dirección sin espacio va al de la pestaña, o al último que la persona usó en ese navegador
    (`st.space.<usuario>`), con su query; sin ninguno, a `/espacios`, y de ahí sigue.
  - Pasar a otro espacio abre otro documento (`OPEN_URL`), nunca una navegación: los catálogos, los
    avisos, el logo y todo lo que un servicio guarda en memoria es del espacio con el que se abrió
    la página. Por eso un servicio nuevo no tiene que vaciarse al cambiar de espacio. Lo que se
    guarda en `localStorage` y es de un espacio lleva su id en la clave, como las columnas
    (`st.<clave>.<espacio>.<usuario>`). El documento que se deja puede volver con **Atrás** tal como
    quedó, esperando al otro (la caché de atrás y adelante del navegador): `SpaceSession` lo carga de
    nuevo. El Chromium de las pruebas e2e no tiene esa caché, así que un cambio ahí se mira también en
    un Chrome de verdad.
  - Lo que habla de espacios (el nombre, «Cambiar de espacio», el aviso del superadministrador) se
    muestra solo si `SpaceSession.slug()` no es nulo: con un solo espacio, ningún equipo debe notar
    que existen. En las pruebas, `sessionUser()` es de una instalación con un espacio y
    `memberOf('norte')`, de una con varios; la lista para elegir sale de `listedSpace`
    (`src/app/testing/spaces.ts`).
- La consola de superadmin (`/consola`) está en `src/app/pages/console/`, con su propio marco
  (`src/app/layout/console-shell.ts`), y se carga aparte: nadie más la descarga, y `superadminGuard` manda
  a los demás a donde trabajan.
  - No es de ningún espacio: su dirección no lleva `/o/<slug>`, y ninguna de sus peticiones envía
    `X-Space`. Todo lo que pide está en `AdminApi` (`src/app/core/admin-api.ts`), con el espacio en la
    ruta (`/admin/spaces/2/roles`) y con las mismas formas que `api/src/admin/admin.dto.ts`: un cambio en
    uno va también en el otro. A un espacio se entra con **Entrar**, por `SpaceSession`, como desde la
    lista para elegir uno.
  - Un diálogo va en `<app-console-dialog>`, la carga y el error de una lista, en `<app-list-state>`, y
    un cambio, por `consoleWrites` (`writes.ts`), que avisa cómo terminó y vuelve a leer la lista, también
    después de un error. Lo que cierra un espacio, quita a alguien o cambia una contraseña pregunta antes
    y dice qué se pierde, con cuántos.
  - Una contraseña que se muestra una sola vez (`assistant-credentials-dialog.ts`) está solo en el diálogo:
    ni en un servicio, ni en `localStorage`, ni en la dirección. Una frase de paso, igual.
  - La exportación (`export-space-dialog.ts`) y la importación (`import-page.ts`, en `/consola/espacios/importar`)
    siguen en el servidor aunque se cierre la pantalla: lo que se ve es lo que el API dice que hay, con las
    formas de `src/app/core/space-transfer.ts`, y se vuelve a preguntar mientras algo está en marcha
    (`rereadWhile` de `polling.ts`). Cuánto va lo dibuja `<app-progress>`. `ImportUploads`
    (`import-uploads.ts`) corta el archivo, envía sus partes y sigue una subida a medias, aunque se cambie de
    pantalla; `import-answers.ts` tiene lo que se decide de cada usuario y qué falta. En las pruebas, los
    ejemplos salen de `src/app/testing/transfers.ts`.
- Lo que comparten un espacio y la consola recibe cuál de los dos es: `<app-audit-table scope="space">`
  (`src/app/core/audit-table.ts`) es la lista de la auditoría en Configuración y en la consola, y
  `<app-alert-list [feed]>` (`src/app/core/alerts.ts`), la de las alertas, con `Alerts` en la campana y
  `ConsoleAlerts` en la consola. La consola no tiene un flujo en vivo: pregunta cada dos minutos y al volver
  a la ventana. Una acción que la web no conoce, de una versión posterior, muestra su código y sus datos en
  líneas, nunca el JSON.
- Quien tiene una contraseña temporal (`mustChangePassword`) solo puede estar en `/cambiar-contrasena`: lo
  deciden los guards de `space-guards.ts` y, si el API responde `PASSWORD_CHANGE_REQUIRED` con la pantalla
  ya abierta, `authInterceptor`.
- El fondo oscuro de un diálogo o de un panel lateral lleva la clase `modal-backdrop` o
  `panel-backdrop` de `src/styles.css`. Por ella un desplegable abierto sabe que el clic que cierra
  su lista no debe cerrar también el diálogo. Un diálogo se cierra con un clic en su fondo con
  `(appBackdropClick)`, que no cuenta los clics dentro del diálogo.
- Accesibilidad: todo control tiene nombre, se llega a todo con el teclado y el contraste es legible.
  El objetivo es WCAG 2.2 AA, en los dos temas y desde 320 px de ancho; `e2e/tests/accessibility.spec.ts`
  (a 1280 × 800, y a 375 × 812 lo que solo muestra un teléfono) y `e2e/tests/responsive.spec.ts` (de
  320 a 1920 px de ancho, y un teléfono de lado de 360 px de alto) lo vigilan (ver "Pruebas de extremo
  a extremo"). En concreto:
  - Un botón que se deshabilita mientras tiene el foco (el que guarda y espera la respuesta, el que
    su propia acción deja sin uso, como "Restablecer") lleva `[appSoftDisabled]` de
    `src/app/core/soft-disabled.ts` en vez de `[disabled]`: queda `aria-disabled`, se ve igual que uno
    deshabilitado y no hace nada al pulsarlo, pero conserva el foco. Con `disabled`, el navegador
    manda el foco a ninguna parte. También el botón que dice por qué no se puede usar, con
    `aria-describedby` hacia un texto en pantalla: uno deshabilitado no se alcanza para leerlo.
  - El botón que envía un formulario de varios campos obligatorios (el ingreso, el caso nuevo, el
    segundo paso del caso con IA, el usuario nuevo) no se deshabilita por un campo vacío: al
    pulsarlo, cada campo que falta se marca (`aria-invalid`), dice qué necesita en un `.field-error`
    atado con `aria-describedby`, y el foco va al primero con `focusProblem` de
    `src/app/core/focus.ts`. Ese da el foco después de dibujar el mensaje, para que el lector de
    pantalla lo lea con el campo, y si el foco ya estaba en el campo dice el mensaje por el
    `Announcer` (`src/app/core/announcer.ts`). Un `.focus()` directo en el mismo paso que marca los
    campos llega antes que el mensaje. El asterisco de un campo obligatorio se
    explica una vez en el formulario ("* Obligatorio."); el campo lleva `required` o `aria-required`.
    El de un formulario corto cuyas etiquetas ya dicen lo que piden (agregar a un catálogo, una
    observación, "Cambiar contraseña" en Mi cuenta) queda en `[appSoftDisabled]` mientras falta algo.
  - Cuando un `@if` quita o cambia el control que tiene el foco (un paso de un diálogo, el botón del
    cronómetro, una fila borrada), el foco va a donde siga la persona con `focusAfterRender` de
    `src/app/core/focus.ts`, que solo actúa si el foco quedó perdido. Un panel que se cierra y no
    encuentra lo que lo abrió da el foco a la fila o la tarjeta del caso (`data-case-id`) o al
    buscador.
  - Lo que cambia sin mover el foco (la cuenta de la lista, "Cargando…", "Actualizando…") se dice en
    un `<app-status>` (`src/app/core/status.ts`), que está siempre en pantalla y cambia su texto. Llega
    vacío y su contenido entra un momento después (`STATUS_DELAY_MS`): un texto que llega junto con
    su región puede no leerse. En las pruebas, lo que dice un `<app-status>` recién dibujado se mira
    tras ese tiempo.
  - Un mensaje que aparece con sus palabras (dentro de un `@if`: un error, un aviso, "Abriendo…") no
    es una región viva: nada de `role="status"`, `role="alert"` ni `aria-live` en él. Lleva `appSay`
    (`Say` de `src/app/core/announcer.ts`), que dice sus palabras por el `Announcer` al aparecer,
    `sayAs="assertive"` si es un error, y otra vez cada vez que cambia lo que se le da
    (`[appSay]="error()"`); se quitan cuando el mensaje se va. Un botón nunca va dentro de una región
    viva (se leería con cada mensaje): el aviso "Este caso cambió en otra pantalla." dice sus
    palabras y deja fuera su "Ver la versión actual".
  - "Actualizando…" y la cuenta de la lista se dicen solo por una lectura que pidió la persona: la
    primera, un filtro, la búsqueda, una página, el orden, el periodo o el botón "Actualizar". La que
    se hace porque un caso cambió se ve igual (el icono que gira, el texto de la lista, la cuenta
    nueva) pero no se dice: en un `liveResource` es `follow()` o `reread()` y no `refresh()`, y lo que se
    dice va por `asked`, no por `loading`. Lo que se ve queda `aria-hidden` y el `<app-status>` (`sr-only`)
    dice la cuenta que dejó la última lectura pedida.
  - Los avisos (`Toast`, `src/app/core/toast.ts`) no son una región viva: su mensaje, sin el botón
    "Cerrar aviso", lo dice el `Announcer`, con cortesía si salió bien y de inmediato si es un error.
    Lo que se dice sin nada en pantalla va por `Announcer.say`, no por una región nueva. Las dos
    regiones del `Announcer` están fuera de todo diálogo, y VoiceOver no lee lo que queda fuera de uno
    con `aria-modal`: mientras una tiene un mensaje y hay un diálogo así abierto, el de más arriba la
    toma en su `aria-owns` (además de lo que ya tenía), como hace el `LiveAnnouncer` de Angular CDK, y
    la suelta cuando se va su último mensaje. Escape
    cierra primero el error más nuevo, antes que el diálogo o el panel (una pulsación para el error
    y otra para el diálogo): dentro de un diálogo el foco no llega a su "Cerrar aviso". Los avisos de
    lo que salió bien no toman Escape. Antes que el error se cierra lo más interno que esté abierto:
    la lista de un select, el texto de un "?" y lo que se despliega con un botón `aria-expanded`
    ("Menú", "Columnas", "Exportar") cuando el foco está en ese botón o en lo que muestra
    (`aria-controls`). Lo que se cierra con Escape detiene la tecla (`stopPropagation()`); cancelarla
    (`preventDefault()`) no basta, porque ng-select cancela todo Escape, también con su lista
    cerrada. Si nada la detuvo (lo que "Filtros" o "Nuevo caso" muestran en la página no se cierra
    con Escape, tampoco un select de ellos), la tecla vuelve y se lleva el error. Cuando se va
    el aviso cuyo "Cerrar aviso" tiene el foco (con Escape o un clic), el foco pasa al "Cerrar aviso"
    del aviso siguiente, o vuelve a lo que lo tenía antes de entrar a los avisos, o a `#contenido` si
    eso ya no está. Un control que recibe el foco bajo los avisos se desplaza
    hasta quedar sobre ellos, y al final de una lista esa caja recibe el espacio que le falta mientras
    haya avisos (WCAG 2.4.11).
  - No se dice nada solo con un color: la prioridad y el estado de una promesa tienen icono propio
    (`PRIORITY_ICON`, `PROMISE_ICON` de `src/app/core/ui.ts`), y lo vencido se escribe.
  - Un `title` no lleva nada que no esté también en pantalla: solo lo ve un ratón que se queda encima,
    nunca el teclado ni un dedo. Lo que explica una etiqueta, el encabezado de una columna o una
    casilla va en un "?" a su lado, `<app-hint textId="…" about="…" text="…">` de
    `src/app/core/hint.ts`: un botón de 24 px que muestra y oculta el texto (clic, toque, Enter o
    Espacio; Escape, otro clic o el foco en otra parte lo ocultan, y Escape no sigue hasta el panel o
    el diálogo). Un toque o un clic fuera que cae en el fondo de un diálogo o de un panel
    (`BACKDROP` de `src/app/core/backdrop-click.ts`) solo oculta el texto, como con la lista de un
    select abierta: el siguiente cierra el diálogo. El texto, con el id `textId`, está siempre en la
    página: describe al "?" y el campo lo apunta con `aria-describedby`. Un texto de más de una frase
    (con iconos, como la leyenda de los indicadores) va entre las etiquetas de `app-hint`, sin
    `text`. En un `<th>`, el encabezado se nombra con `aria-label` por su etiqueta sola. El `title`
    puede quedar como copia.
  - Los iconos de los indicadores de un caso (`app-ticket-flags`) son imágenes con nombre para el
    lector de pantalla; a la vista llevan sus palabras al lado donde la fila tiene espacio
    (`labelled`, la tarjeta del teléfono), y donde no (la columna de los códigos, la tarjeta del
    tablero) su leyenda está detrás de un "?" (`app-ticket-flags-legend`, en el encabezado de los
    códigos y junto a la ayuda del tablero). Un botón que no se puede usar y cuyo motivo no está
    escrito a su lado (`appSoftDisabled` con `aria-describedby` a un texto oculto) lo dice también al
    pulsarlo, con `(refused)`: la papelera de una entrada con casos muestra el motivo en un aviso de
    error, como lo haría el API. Los que tienen su motivo escrito debajo ("Generar con IA",
    "Detener cronómetro") no lo necesitan.
  - Un botón cuyo texto es todo un caso (una tarjeta del tablero, de la lista en el teléfono, de la
    campana) se nombra con `aria-labelledby` por su código y su empresa, y el resto es su
    descripción. Los botones repetidos en una lista llevan el nombre de su fila ("Desactivar Acme").
  - Los gráficos (`app-chart`) llevan sus números en una tabla para el lector de pantalla y no se
    animan con "reducir movimiento"; sus series se separan con una línea del color de la tarjeta.
  - Con "reducir movimiento" nada tiene transición (`transition: none` al final de `src/styles.css`)
    y una animación dura un instante: un icono que gira se queda quieto. Por eso nada espera el fin
    de una transición, y lo que decía un icono que gira se dice también con palabras: el botón que
    trabaja cambia su texto ("Guardando…", "Subiendo…", "Cargando modelos…"), y el tablero escribe
    "Actualizando…" junto a su botón (`motion-reduce:inline`, `aria-hidden`: al lector de pantalla
    se lo dice su `<app-status>`). En Karma, `reduceMotion()` de `src/app/testing/reduced-motion.ts`
    dibuja la página como con "reducir movimiento" hasta el final de la prueba.
  - Un botón que muestra solo su icono, en toda pantalla o solo en el teléfono (Importar, Filtros),
    lleva la clase `btn-icon` de `src/styles.css`, con `btn` y su estilo (`btn btn-ghost btn-icon
    px-2`) o sola en uno sin estilo de botón (el "×" de un aviso): mide 24 px por lado como mínimo
    (WCAG 2.5.8) y 44 px por debajo de 768 px, donde la app se dibuja para un teléfono. Nada de
    `min-h-11` botón por botón. Las excepciones se quedan en 24 px también en el teléfono: el "×" de
    un chip dentro de un select, para no hacer cada chip tan alto como un campo; el "×" que vacía un
    select entero (el de ng-select), porque uno de 44 px haría más fácil quitar todos los chips sin
    querer; y el "?" de `app-hint`, que no debe hacer la línea de una etiqueta o el encabezado de una
    tabla tan alto como un campo. `e2e/support/layout.ts` mide cada botón que muestra solo su icono
    (un SVG, o un signo escrito como texto, oculto al lector de pantalla o no: "×", "?") en todas las
    pantallas y tamaños de `responsive.spec.ts`, y nombra estas excepciones en `SMALL_ON_PURPOSE`:
    un botón de un icono de 24 px fuera de ellas falla.
  - El anillo del foco de un campo (`.input`) se dibuja con `:focus-within`: un campo de fecha o de
    hora tiene una parada más del tabulador, el botón de su calendario o de su reloj, en la que el
    campo no es `:focus`. Lo vigila `e2e/tests/focus-and-motion.spec.ts`.
  - En las pruebas, `isDisabled` de `src/app/testing/screen.ts` vale para un control `disabled` o
    `aria-disabled`.
- Toda escritura de un caso pasa por `Api`, que avisa el cambio a las demás pantallas.
- Lo que una pantalla lee y vuelve a leer cuando cambian sus filtros o los casos (la lista, el
  tablero, el dashboard) es un `liveResource` de `src/app/core/loading.ts`, hecho con `resource()`
  de Angular. Una lectura que se pide paso a paso (la de un caso en su panel, la vista previa de una
  importación) lleva su turno con `latest()`, del mismo archivo. En los dos, solo cuenta la última
  respuesta y la lectura anterior se cancela: nada de contadores propios. Una escritura nunca se
  cancela. Un `liveResource` se vuelve a leer de tres formas: `refresh()`, cuando la persona lo pide;
  `reread()`, por un cambio hecho en esta misma pestaña; y `follow()`, por uno que llegó de fuera. Esta
  última no cancela la lectura en camino, sino que lee otra vez después: con `reread()`, un equipo que
  guarda seguido no dejaría terminar ninguna.
- Las preferencias de vista de cada persona se leen y se guardan con `Api.preference` y
  `Api.savePreference`, no en la configuración que comparten todos.
- La web corre bajo la `Content-Security-Policy` de `web/security-headers.conf`: solo los scripts
  de su compilación, sin `eval` ni scripts o manejadores en línea (por eso `angular.json` deja
  `inlineCritical` apagado: carga el resto de los estilos con un `onload`), sin fuentes, scripts ni
  conexiones de otros sitios, e imágenes propias, `blob:` o `data:`. La aplica el nginx de la
  imagen de Docker, no `ng serve`: una infracción se ve en las pruebas de extremo a extremo, o en la
  consola del navegador con la pila de esas pruebas. Lo que necesite otra cosa cambia también la
  política, a propósito, y `e2e/tests/security-headers.spec.ts`, que comprueba cada directiva y
  recorre las pantallas buscando infracciones: una pantalla o un diálogo nuevo se agrega a ese
  recorrido. Un bloque `location` de `web/nginx.conf` con un `add_header` propio incluye otra vez
  ese archivo, porque nginx no le pasa las cabeceras del bloque `server`; la misma prueba lo revisa.

### Asistentes (`mcp/`, `skills/`)

- `mcp/server.mjs` usa el mismo API que la web. Un cambio en una ruta o en un campo que el servidor
  usa lleva, en el mismo pull request, el cambio en sus herramientas, en `mcp/GUIA.md` y en
  `skills/soporte-casos/SKILL.md`.
- Un nombre que no está en un catálogo nunca se resuelve en el servidor, ni creando la entrada ni
  eligiendo la más parecida: el error le dice al asistente qué preguntarle a la persona.
- Un caso se busca siempre por su código, con `findCase` (`GET /tickets/by-code/<código>`), y su
  `id` sale de esa respuesta para las rutas que siguen (editar, observaciones, adjuntos): los
  dígitos del código son el número del caso en su espacio, no su id (`caseNumber` solo los lee).
  `findCase` rechaza una respuesta con otro código. Contra un API v1.0.0, sin esa ruta (404 «La ruta
  no existe.»), lee `GET /tickets/<número>`, que ahí es el id, con la misma comprobación. Toda
  petición, el ingreso incluido, lleva la cabecera `X-Soporte-Client: mcp/2` (`CLIENT`): el API la
  exige a los asistentes en un espacio que ya no numera por id (`McpClientGuard`). Nunca dice `web`:
  con eso el ingreso no le daría el token. En `mcp/test/fake-api.mjs` el id y el número de cada caso
  son distintos (`SOP-00007` tiene el id 107), para que una prueba falle si el servidor los
  confunde.
- El espacio sale solo de `SUPPORT_SPACE` o de `MCP_SPACE`: va como `space` en el ingreso y como `X-Space`
  en cada petición. Ninguna herramienta lo cambia. Sin ellos, es el del primer ingreso (`place`) hasta que
  el servidor termina, y cada petición lo nombra (`requestSpace`), también cuando es el único: sin nombrarlo,
  el API iría a donde esté el usuario y, si lo pasan a otro espacio, el servidor cambiaría el caso del mismo
  código de otro equipo. Si otro ingreso da uno distinto, nada se repite y todo responde que hay que
  reiniciar. Las respuestas solo lo dicen (`namedSpace`) si está en la configuración o si el último ingreso
  dijo que hay varios (`multiSpace`): con uno solo, ninguna habla de espacios. Un 403 y un 404
  `SPACE_NOT_FOUND` llegan al asistente como son, sin reintentar. `mcp/test/spaces.test.mjs` prueba varios
  espacios con el API simulado (`addSpace`, `addMember`, `removeMembership`, `suspendSpace`, `dataOf`), y
  `e2e/tests/mcp-space.spec.ts`, con el de verdad.
- "Mis casos" (`mios` de `buscar_casos`) se traduce en el servidor a `assignee=<id>`, nunca a un valor nuevo que
  el API tenga que entender: uno que no lo conoce lo descarta y respondería todos los casos. El responsable es
  el enlazado al usuario del ingreso (`answer.user.id`, sin otra petición) o, si no hay, el que nombra
  `SUPPORT_RESPONSIBLE` o `MCP_RESPONSIBLE`; sin ninguno, el error le pide al asistente que pregunte. Ninguna
  herramienta enlaza un responsable con un usuario: eso se hace en la web.
- `cd mcp && npm test` prueba sus herramientas con `node:test`, sin dependencias nuevas: el
  servidor se arranca como lo haría un asistente y habla con un API simulado
  (`mcp/test/fake-api.mjs`) que anota cada petición; `startMcpOn(api)` de `mcp/test/mcp-client.mjs`
  lo arranca contra ese API con su usuario de prueba. Un cambio en lo que el servidor envía o
  responde lleva su prueba. `mcp/test/contract.test.mjs` lee `api/src` y falla si desaparece una
  ruta, un parámetro o un campo que el servidor o el API simulado usan: al cambiar el API, ajusta
  también el simulado. Antes de publicar, pruébalo además contra un API de desarrollo, nunca contra
  una instalación con casos reales.

### Pruebas de extremo a extremo (`e2e/`)

- Playwright con Chromium, contra una pila desechable de la aplicación que `scripts/stack.mjs`
  construye con Docker Compose desde el checkout, con su propio proyecto (`E2E_PROJECT`, por defecto
  `support-e2e`), sus propios volúmenes y su propio puerto (`E2E_PORT`, por defecto 4321). Nunca
  contra una instalación con casos reales: el script se niega a usar el proyecto `support-tickets` o
  el puerto 4300 y, sin el `.stack.<proyecto>.env` de una pila suya, `stack:down` no borra un
  proyecto con contenedores o volúmenes sin la etiqueta `soporte.e2e=true` (la que
  `docker-compose.e2e.yml` pone a todo lo de una pila de pruebas), y `stack:up` no toma un proyecto
  que Docker ya tenga. El servicio `backup` nunca queda encendido: solo `npm run stack:backup-check`
  lo corre, hacia una carpeta propia del proyecto (`e2e/.backup-check-<proyecto>/`) que borra al
  terminar. Antes de correrlo deja en esa carpeta, sueltas en `adjuntos/`, copias como las que
  dejaban los respaldos de la v1; después comprueba el dump (con los datos de los casos, los adjuntos,
  los usuarios, sus membresías, sus roles y la auditoría), que `adjuntos/<espacio>/` tenga cada
  archivo de la carpeta de ese espacio en el volumen, con sus bytes, que cada copia de la v1 siga
  ahí y aparezca en `adjuntos/1/` como enlace del mismo archivo, sin ocupar el doble, y que, al
  arrancar, el servicio espere a que el API responda antes de su primer respaldo. Después repite el
  respaldo con una clave de age que crea en ese momento, cifra lo que ya había (`backup.sh encrypt`) y lo
  descifra (`backup.sh decrypt`) en `e2e/.backup-check-<proyecto>-clear/`, que también borra. Para ver que espera,
  lo arranca con `BACKUP_API_HEALTH_URL` apuntando a una dirección que no responde: esa variable es
  solo para las pruebas, `docker-compose.yml` no se la pasa al servicio y el README no la ofrece.
- Las pruebas se reparten en los proyectos de `playwright.config.ts`, y cada suite corre sola sobre
  una pila hecha para ella:
  - `setup` crea el segundo espacio, «Espacio 2», entra una vez como el administrador de la pila y
    guarda la sesión en `.auth-<proyecto>/` (`support/admin.setup.ts`). Solo `chromium` depende de
    él: así toda esa suite corre con varios espacios, sin depender de qué prueba crea el suyo
    primero.
  - `chromium` (`npm test`): la aplicación, todo `tests/` salvo `fresh/`, `upgrade/` y `screenshots/`, sobre una
    pila de `npm run stack:up`. Aquí va casi toda prueba nueva. `npm run test:ui` la muestra paso a
    paso, pero ese modo no corre `setup`: antes, un `npm test` sobre la misma pila guarda la sesión.
  - `fresh` (`npm run test:fresh`): una instalación en su primer arranque, que ninguna otra prueba
    tocó, con el usuario del asistente del MCP (`npm run stack:up -- --mcp`). No cambia nada, y nunca crea
    un espacio, como `upgrade`: las dos comprueban con `support/single-space.ts` que una instalación
    con un solo espacio tiene las direcciones, los textos y las paradas del tabulador de la v1.
  - `screenshots` (`npm run screenshots`) no es una suite: hace las imágenes del README (ver
    [Publicar una versión](#publicar-una-versión)).
  - `upgrade` (`npm run test:upgrade`): el respaldo de la v1.0.0 de `fixtures/v1`, restaurado y
    actualizado por el API del checkout, como se actualiza una instalación
    (`npm run stack:upgrade:v1`). Compara la base y lo que responde el API con lo que había antes
    de arrancarlo (`.upgrade-<proyecto>.json`, con lo que imprime `scripts/upgrade-invariants.sql`)
    y con `fixture.json`. El primero guarda también una sesión de cada usuario como las de la v1,
    firmada con el `JWT_SECRET` de la pila, para comprobar cuáles siguen abiertas después de
    actualizar (`tests/upgrade/accounts.spec.ts`). Solo lee. Con
    `npm run stack:upgrade:v1 -- --variant <nombre>`, antes de arrancar el API se aplica al respaldo
    una de las variantes de `fixture.json`:
    `env-admin-inactive`, `env-admin-agent` o `no-active-admin`, que cambian a los administradores,
    o `many-cases`, que agrega 20 000 casos con sus observaciones, historial, responsables y tipos
    de soporte, para medir la duración de la actualización frente al healthcheck del api. Con ella,
    la suite espera los conteos de `fixture.json` más lo que agrega la variante (su
    `variantEffects`), y los códigos nuevos después de los del respaldo. La integración continua
    corre el respaldo tal cual, `env-admin-inactive`, `no-active-admin` y `many-cases`. Un cambio en
    lo que el arranque hace con los usuarios (`seed.service.ts`) pasa también por `env-admin-agent`.

  ```bash
  cd e2e
  npm run stack:up                  # chromium
  npm test
  npm run stack:down
  npm run stack:up -- --mcp         # fresh
  npm run test:fresh
  node scripts/stack.mjs entrypoint-check   # el arranque del API con cada juego de variables
  npm run stack:down
  npm run stack:upgrade:v1          # upgrade
  npm run test:upgrade
  npm run stack:backup-check        # el servicio backup sobre la base actualizada
  npm run stack:down
  npm run stack:upgrade:v1 -- --variant env-admin-inactive
  npm run test:upgrade
  npm run stack:down
  npm run stack:upgrade:v1 -- --variant no-active-admin
  npm run test:upgrade
  npm run stack:down
  npm run stack:upgrade:v1 -- --variant many-cases   # la actualización de una instalación grande
  npm run test:upgrade
  npm run stack:down
  ```

  `stack:upgrade` dice cuánto tardó el API en quedar en marcha sobre la base restaurada, frente a
  lo que le da el healthcheck del servicio `api` (lo lee del contenedor: `start_period` más
  `retries` × `interval`, unos 150 s con el `docker-compose.yml` de hoy). Si pasa de dos tercios,
  avisa que hay que subir `start_period`; si el API no queda healthy, falla y dice si se pasó de
  ese tiempo. La de una v1.0.0 con 100 000 casos tardó en local 4,3 s.

  `stack:upgrade` se niega si el proyecto ya existe: primero `npm run stack:down`. Para tener varias
  pilas a la vez, cada una lleva su `E2E_PROJECT` y su `E2E_PORT` al crearla
  (`E2E_PROJECT=support-e2e-fresh E2E_PORT=4322 npm run stack:up -- --mcp`), y el mismo
  `E2E_PROJECT` en las pruebas y en `stack:down`: el puerto queda en su `.stack.<proyecto>.env`.
  Los archivos de cada proyecto (`.stack.<proyecto>.env`, `.auth-<proyecto>/`,
  `.upgrade-<proyecto>.json`, y `.importar-<proyecto>/`, que es su carpeta `importar/`) no se versionan y
  `stack:down` los borra; `.backup-check-<proyecto>/`
  existe solo mientras corre `stack:backup-check`. Una pila creada antes de la etiqueta
  `soporte.e2e=true` se borra con `stack:down` mientras tenga su `.stack.<proyecto>.env`; sin él,
  hay que borrarla a mano con `docker`. `npm run stack:psql` abre `psql` en la base de la pila;
  `node scripts/stack.mjs psql -qAt -f scripts/upgrade-invariants.sql` imprime los invariantes que
  comparan la suite `upgrade` y `npm run test:db` de `api/`.
- Después de levantar la pila, `stack:up` y `stack:upgrade` comprueban el rol con el que se conecta
  su API (`checkApiRole` de `scripts/stack.mjs`), y fallan si algo de esto no se cumple: el entorno del proceso 1 del
  contenedor `api` (`/proc/1/environ`) tiene la URL de `support_app` en `DATABASE_URL` y en
  `DIRECT_DATABASE_URL`, sin `APP_DB_PASSWORD` ni la contraseña del dueño de las tablas; las
  conexiones a la base de la pila (`pg_stat_activity`) son todas de `support_app`, y ese rol no tiene
  SUPERUSER ni BYPASSRLS; y ningún proceso del contenedor es un zombi (`/proc/*/stat`). De las
  conexiones deja fuera la del healthcheck del servicio `db` (`pg_isready`, cada 5 s, que entra un
  instante como `support` y se reconoce por su `application_name`), y si ve otra, vuelve a mirar
  hasta 3 veces, con un segundo entre cada una, antes de fallar: una conexión del API no se va. Node, el
  proceso 1 tras el `exec` del arranque, no espera a los hijos de otros: el `migrate deploy` del
  arranque corre con `CHECKPOINT_DISABLE=1` porque el CLI de Prisma dejaba un hijo (el que busca
  versiones nuevas) que quedaba como zombi en cada arranque. No escriben ningún valor del entorno.
- `node scripts/stack.mjs entrypoint-check` (sin alias de npm) prueba el arranque de la imagen del
  API de una pila ya levantada (`api/docker-entrypoint.sh`), cada caso en un contenedor propio
  (`docker compose run`) sobre la base de la pila:
  - un comando después del nombre del servicio corre en lugar del arranque;
  - las migraciones a mano del README ("Pasar a Docker", `sh docker-entrypoint.sh --migrate-only`)
    corren con la `DIRECT_DATABASE_URL` de `docker-compose.yml` y con solo la `DATABASE_URL` del
    dueño (la de un `docker-compose.yml` de antes), sin preparar el rol ni iniciar el API; una
    opción que el arranque no conoce lo detiene antes de migrar;
  - sin ninguna URL, el arranque termina con código 1 y un mensaje en español;
  - un `connection_limit=diez` en `DIRECT_DATABASE_URL`, un `DB_POOL_TIMEOUT=-5` en las
    migraciones a mano, un `DB_CONNECTION_LIMIT=diez` con la `DATABASE_URL` del dueño aparte (la de
    un `docker-compose.override.yml`), o un `connection_limit=diez` en la `DATABASE_URL` del dueño,
    sola o con `DIRECT_DATABASE_URL`, detienen el arranque antes de migrar, con una línea
    `[db-roles] ERROR: …` que nombra el parámetro y su variable, sin la contraseña;
  - con solo la `DATABASE_URL` del dueño (una instalación de antes de las dos URLs), con
    `pool_timeout=0`, el API arranca como dueño, con el aviso;
  - con un rol propio en `DATABASE_URL`, el arranque lo crea con esa contraseña; con otra contraseña
    en la URL después, se niega, por la red de la pila, donde PostgreSQL pide contraseñas;
  - con `APP_DB_USER` y un `APP_DB_PASSWORD` de 32 caracteres o más (la imagen corre con
    `NODE_ENV=production`, que rechaza uno más corto) con caracteres de todo tipo que SASLprep deja
    como están, el API se conecta como ese rol y su proceso no conserva `APP_DB_PASSWORD`;

  y al final reinicia el `api` de la pila y vuelve a comprobar su rol. Las contraseñas de los casos
  llegan a Docker por el entorno, nunca en la línea de comandos. Crea en el servidor de la pila los
  roles `entrada_propia` y `entrada_gestionada`, que borra al terminar, y reinicia el API: córrelo
  después de las pruebas, como la integración continua, que lo corre en la pila de `fresh`.
- El fixture de `upgrade` (`fixtures/v1/`: `soporte-v1.dump`, `adjuntos/` y `fixture.json`) se
  regenera con `npm run fixture:v1` (`scripts/fixture-v1.mjs`), nunca a mano ni desde otra base.
  Saca el tag `v1.0.0` en un worktree temporal, fuera del repositorio (el tag tiene que estar en tu
  clon: `git fetch --tags` lo trae desde que quien mantiene el proyecto lo publica en GitHub; sin
  él, el script se detiene antes de empezar), levanta esa versión bajo el proyecto
  `support-fixture-v1` en el puerto 4331 (`FIXTURE_V1_PORT`), la llena con datos inventados a
  través de su propio API, toma el respaldo como `backup/backup.sh`, comprueba que se restaura y
  solo entonces reemplaza la carpeta.
  Al terminar borra la pila y el worktree; si una corrida quedó a medias, la siguiente los borra
  antes de empezar. Las contraseñas, el `APP_SECRET`, los nombres de los adjuntos y los sha256
  cambian en cada regeneración: las pruebas los leen de `fixture.json` y nunca los escriben en el
  código. Un caso nuevo que el fixture deba cubrir se agrega al script, con datos inventados, y se
  regenera. `.gitattributes` guarda la carpeta byte por byte (`-text`): `fixture.json` tiene el
  sha256 del dump y de cada adjunto.
- `npm run fixture:v1 -- --variants` escribe de nuevo solo las variantes de `fixture.json` y lo que
  hace cada una (`variantEffects`: las filas que agrega por tabla, las secuencias que deja y, si
  agrega casos, sus códigos). Las prueba sobre el dump que ya está, en un contenedor desechable de
  PostgreSQL sin puerto (`<proyecto>-variants`), y no cambia el dump, los adjuntos ni el resto de
  `fixture.json`. Sirve para cambiar o agregar una variante sin datos nuevos. `FIXTURE_V1_PROJECT`
  cambia el nombre del proyecto (por defecto `support-fixture-v1`).
- El paquete que importa `tests/space-import.spec.ts` (`fixtures/v2/espacio-1.zip`) es el espacio de ese
  mismo respaldo de la v1 ya actualizado. Lo hace `npm run fixture:package` (`scripts/fixture-package.mjs`),
  con una pila propia (`support-fixture-package`, en el puerto 4332; `FIXTURE_PACKAGE_PROJECT` y
  `FIXTURE_PACKAGE_PORT` los cambian) que borra al terminar. Se vuelve a hacer cuando sube
  `PACKAGE_VERSION`, no con cada columna nueva: el de antes comprueba que los paquetes ya hechos se siguen
  leyendo.
- La prueba de una actualización contra una copia de una base real, antes de pasar `develop` a
  `main` ([Ramas y versiones](#ramas-y-versiones)), se hace solo en la máquina de quien mantiene el
  proyecto, con la copia, sus adjuntos y su `APP_SECRET` fuera del repositorio (ver
  [Datos de prueba](#datos-de-prueba)):

  ```bash
  cd e2e
  export E2E_PROJECT=support-e2e-copia E2E_PORT=4322
  npm run stack:upgrade -- --dump <copia.dump> --uploads <carpeta de adjuntos> \
    --app-secret-file <archivo fuera del repositorio> --admin-username <ADMIN_USERNAME de la instalación>
  npm run test:upgrade
  npm run stack:down
  ```

  `--admin-username` es el `ADMIN_USERNAME` del `.env` de esa instalación: el arranque busca ahí al
  superadministrador, y con el mismo nombre hace en la copia lo que hará en la instalación. Sin él
  busca el usuario `admin`, y lo crea si la copia no lo tiene.
  El archivo de `--app-secret-file` trae el valor solo, o una línea `APP_SECRET=…` como un `.env`.
  Una línea `APP_SECRET=` con un `$` sin comillas simples (salvo `$$`), o con `$` o `\` entre
  comillas dobles, se rechaza: Docker Compose la cambia al leer el `.env`, así que el API no corre
  con ese valor. En ese caso el archivo lleva solo el valor que muestra
  `docker compose exec api printenv APP_SECRET`. Entre comillas simples se lee como lo lee Compose.
  El script se niega a empezar si ese archivo, o el dump y la carpeta de adjuntos de una copia (un
  dump sin `fixture.json` al lado), están dentro del repositorio en una ruta que `.gitignore` no
  excluye (lo pregunta a `git check-ignore`). Sin fixture, la suite no guarda trazas, capturas ni
  videos de sus pantallas, y salta las pruebas que necesitan una sesión salvo que
  `E2E_ADMIN_USERNAME` y `E2E_ADMIN_PASSWORD` nombren a un administrador de la copia. Con ellos
  ingresa una vez por worker, y la prueba de los adjuntos, que los descarga todos, suma a su tiempo
  límite 250 ms por archivo y 100 ms por MB. Al terminar, borra la copia, `playwright-report/` y
  `test-results/`.
- En `chromium`, cada prueba crea sus propios datos, con nombres únicos (el `uid` de
  `support/fixtures.ts`), a través del API o de la pantalla. Ninguna depende de otra ni del orden:
  corren en paralelo sobre la misma base de datos. Lo que se guarda por usuario (columnas, filtros
  a la vista) se prueba con un usuario propio de la prueba (`newUser` y `pageAs`). `newUser()` crea
  un agente y `newUser('ADMIN')`, un administrador, en el primer espacio; `newUser(rol, espacio)`, a
  alguien solo en el espacio de la prueba. Las que no dicen con quién corren como el administrador de la
  pila, en el primer espacio.
- Lo que cambia la configuración de un equipo, o cuenta todos sus casos, va en un espacio de la
  propia prueba: `newSpace()` lo crea y da `space.api`, el API como superadministrador dentro de él.
  También los roles del equipo: `space.api.createRole('Lectura', ['casos.ver'])` crea uno, que se le da a
  `newUser` o a `addMember`. El primer espacio, que es de todas las pruebas, tiene solo los dos de sistema.
  `api.addMember(espacio, usuario, 'ADMIN')` pone ahí a alguien, `api.removeMember` lo saca (también
  del primero: `FIRST_SPACE`), `api.setSpaceStatus` lo suspende, y
  `pageAs(usuario, { space: espacio.slug })` abre un navegador ya dentro. `newSuperadmin()` crea un
  superadministrador de la prueba, para la consola: con él, sus filas de la auditoría y el límite de
  contraseñas por minuto son solo suyos. Lo del último superadministrador se prueba en `fresh`, que sabe
  cuántos hay. Algo nuevo con datos de un
  equipo se agrega a `tests/spaces-isolation.spec.ts`, que recorre desde otro espacio todo lo que un
  equipo tiene.
- Lo que cada rol ve y puede hacer está en `tests/roles-permissions.spec.ts`, por la pantalla y por el API:
  los dos de sistema, uno que solo lee, uno que solo cierra, uno que no ve los casos y uno que administra
  a los usuarios. Una ruta o un botón nuevos que pidan un permiso se agregan ahí. `support/roles.ts` lleva
  a las guardas de accesibilidad, de pantallas y de pantallas bajas por lo que muestra un equipo con roles
  propios (`makeRolesShowcase` y `walkRoles`): las pestañas Usuarios y Roles, un caso de solo lectura y la
  campana con una alerta.
- Los selectores son los que usa una persona: roles, etiquetas y textos en español de las
  plantillas. Los desplegables se eligen con `chooseOption` de `support/ui.ts`.
- Lo que una prueba hace en el API sin pasar por la pantalla está en `support/`: `Api` (como el
  administrador, `Api.as(token, espacio)` o `Api.loggedIn(usuario, espacio)` en una sesión nueva),
  `login` y `loginStatus`, `adminHeaders(espacio)` para el `request` de Playwright, y
  `repoFile(...)` para leer un archivo del repositorio. Esas peticiones van con su token, como las
  de un cliente que no es la web: `request` no lleva la cookie del navegador de la prueba.
  `loggedIn(usuario)` de `support/session.ts` da la sesión de un navegador, con su cookie, y
  `openLive(token, espacio)` de `support/live.ts`, un flujo en vivo con lo que va llegando y si el API ya
  lo cerró (`ended()`).
- Lo que no muestran ni la pantalla ni el API se mira desde dentro de la pila con
  `support/stack.ts`. `queryJson(sql)` corre una consulta en su base (`node scripts/stack.mjs psql`,
  como dueño de las tablas) y devuelve el JSON que arma la consulta; los valores van con `sqlText` y
  `sqlInt`. `slowRequest` manda una petición desde el contenedor del API, directo a él y en trozos,
  y `spaceFiles` mira la carpeta de adjuntos de un espacio. `nginxLimits` corre `web/limits.sh` en
  el contenedor de la web con otras variables, y devuelve lo que escribiría. `support/multipart.ts`
  arma el cuerpo de un formulario. `apiLog()` lee lo que escribió el contenedor del API. La pila
  tiene además un servidor de mentira, `webhook` (`docker-compose.e2e.yml`), al que el API envía las
  alertas: `webhookRequests()` da las peticiones que recibió, de todas las pruebas, y cada una busca
  las suyas. `loginsFrom(dirección, ingresos)` ingresa varias veces como si llegaran de una
  dirección propia de la prueba: las demás ingresan todas desde la misma, y sus fallos no se deben
  mezclar. `support/accounts.ts` tiene la forma de una sesión (`sessionOf`), lo que guarda la base
  de los espacios, los roles y las membresías (`storedAccounts`), y `markUser`, que escribe en la
  base la marca de superadministrador o de asistente de un usuario de la prueba, como quedaría sin
  pasar por la consola (`api.makeSuperadmin` es la ruta). `tests/roles-space.spec.ts` prueba con él
  que otro administrador no puede tomar la cuenta de un superadministrador.
  `tests/uploads-space.spec.ts` comprueba que las 4 rutas con archivos escriben en el espacio de la
  petición: de una vez por nginx, y en trozos de hasta 16 KB cada 5 ms directo al API, porque nginx
  junta el cuerpo antes de pasarlo.
- Lo que la base de datos cuida por sí misma está en `support/database-rules.ts`, y lo prueba
  `database-rules.spec.ts` en `fresh` y en `upgrade`, sobre la base como la dejó el arranque: que la
  seguridad por filas esté en cada tabla de un espacio y en la de los usuarios, y alcance al rol del API
  (lo lee por SQL como él, con `SET ROLE`), y que ni él ni el dueño de las tablas puedan cambiar,
  borrar ni vaciar la auditoría. `refusal(sql)` de `support/stack.ts` devuelve el error con el que
  PostgreSQL rechaza unas sentencias, en una transacción que se deshace. `auditRows(condición)` lee
  la auditoría: con ella, `tests/audit.spec.ts` comprueba la fila que deja cada acción de un
  administrador, y que una que el API rechaza no deja ninguna. Una acción nueva que se audita se agrega
  ahí, y `tests/alerts.spec.ts` prueba las que avisan: a quién, en la campana y en la consola, y lo que
  sale al webhook. Quedan fuera las de la configuración del espacio (el SLA, los recordatorios, el logo,
  la IA), que cambiarían la pila de las demás pruebas: van en `src/database/config-audit.db-spec.ts` de
  `api/`.
  `tablesWithRowsOf(espacio)` dice qué tablas tienen todavía una fila de un espacio: después de
  eliminarlo, solo `AuditLog`.
- Exportar e importar un espacio se prueba en `tests/space-import.spec.ts`, con `support/imports.ts`: el
  respaldo de la v1 desde la carpeta del servidor y en un `.zip` de más de 151 MB que se corta a la mitad,
  el paquete, los archivos que se rechazan, y lo que se exporta cifrado, que se descarga y se vuelve a
  importar. Sus pruebas van una tras otra, y ninguna otra empieza una importación: la instalación hace una a
  la vez. `support/zip.ts` arma un `.zip` con cualquier cosa dentro, también un enlace o una ruta hacia
  fuera. Lo que ven las guardas (`walkTransfers`, dentro de `walkConsole`) lo responde la prueba y no el API.
- `tests/mcp-space.spec.ts` corre el servidor MCP del proyecto como lo hace un asistente: el fixture
  `mcp({ … })` lo arranca contra la pila con esa configuración y lo cierra al terminar. Hace falta `npm ci`
  en `mcp/`, también para `fresh`, que comprueba con él que una configuración de la v1 sigue igual.
- La consola se prueba en `tests/superadmin-console.spec.ts`, con `support/console.ts`: `openConsole`
  abre una de las cuatro de su menú, `spaceRow`, `userRow` y `findUser` dan una fila, y `answer` responde
  una pregunta. `walkConsole` recorre sus pantallas y sus diálogos con los datos de
  `makeConsoleShowcase`, y llama a una función en cada uno: por ahí pasan las guardas de accesibilidad,
  de pantallas, de pantallas bajas y de las cabeceras de seguridad. Un diálogo nuevo de la consola se
  agrega ahí, una sola vez.
- Sin esperas fijas: se espera lo que muestra la pantalla o la respuesta del API.
- Las guardas de accesibilidad (`tests/accessibility.spec.ts`, axe con las reglas de WCAG 2.0, 2.1 y
  2.2, A y AA, en los dos temas, como administrador, como agente y como superadministrador en el
  espacio de otro equipo, a 1280 × 800) y de pantallas (`tests/responsive.spec.ts`, a cada tamaño de
  `SCREENS` en `support/layout.ts`: 360 × 740, 320 × 568, 740 × 360, 768 × 1024, 1280 × 800 y 1920 ×
  1080) recorren las mismas pantallas y diálogos, con los datos que cada prueba crea con
  `makeShowcase` de `support/screens.ts`: todo lo que una pantalla puede mostrar, en su versión más
  larga, y la lista, el tablero y el dashboard reducidos a ellos. Su navegador se prepara con
  `watchShowcase`: del flujo en vivo solo le llegan los cambios de esos casos, no los avisos ni las
  listas que cambian las demás pruebas mientras tanto. Una pantalla o un diálogo nuevo se agrega a
  los dos recorridos, con su forma de abrirlo en `support/screens.ts`, que espera su contenido
  (`settled`: ninguna petición al API sin respuesta). Lo que solo un teléfono muestra (las tarjetas
  de la lista, el encabezado y la barra de pestañas, el enlace "Saltar al contenido" con el foco, el
  panel del caso y la campana a lo ancho de la pantalla) pasa también por axe a 375 × 812, con el
  teléfono emulado como tal (`isMobile`, `hasTouch`: lo que en un escritorio aparece al pasar el
  puntero, ahí está siempre a la vista); una pantalla que en un teléfono cambia de forma, y no solo
  de ancho, se agrega a esa pasada. El teléfono de lado (740 × 360) es la única pantalla baja de
  `SCREENS` (`short:`, 30rem de alto como máximo): ahí el recorrido abre también el "Menú" del
  encabezado.
- `expectAccessible` (`support/a11y.ts`) falla con cada infracción grave o crítica; las demás quedan
  adjuntas al informe. Ninguna regla se apaga para una página: un hallazgo que no es una falla va a
  `ACCEPTED`, para esa regla y los elementos que nombra, con el motivo. También falla con cada región
  viva (`role="status"`, `role="alert"`, `aria-live`) que llegó a la página con sus palabras o que
  tiene un control: cada página de las pruebas se vigila desde antes de su primer script
  (`watchLiveRegions`, en `support/fixtures.ts`). `expectLayout`
  (`support/layout.ts`) falla si la página o una caja se desplaza de lado, salvo las que lo hacen a
  propósito (`SIDEWAYS`: una tabla, las pestañas de Configuración, las columnas del tablero), si un
  control queda cortado por su caja o fuera de la pantalla sin forma de llegar a él, o si un botón que
  muestra solo su icono (un SVG o un signo escrito como texto) mide menos de 24 px por lado, o de 44
  px por debajo de 768 px (`btn-icon`), salvo los de `SMALL_ON_PURPOSE`, que miden 24. La guarda
  misma tiene su prueba, en una página propia, en `tests/responsive.spec.ts`.
- Lo que se ve solo en el navegador de verdad y no en Karma (las paradas del tabulador dentro de un
  campo de fecha, la media query de "reducir movimiento") está en `tests/focus-and-motion.spec.ts`.
  Las pantallas bajas (el menú del encabezado a 740 × 360 y a 320 × 200, también para quien está en
  varios espacios, y que la lista de cada select del panel del caso quepa entera a 320 × 200, con el
  select al inicio, al centro y al final de la pantalla) están en `tests/short-screens.spec.ts`.

### Integración continua

Cada push y cada pull request a `main` o `develop` corre `.github/workflows/ci.yml`. También se
puede lanzar a mano, en cualquier rama, desde la pestaña Actions de GitHub (`workflow_dispatch`),
pero GitHub solo lo ofrece cuando el `ci.yml` de `main`, la rama por defecto, tiene ese disparador:
hasta que llegue ahí (ver la pregunta 19 de [docs/multi-tenant.md](docs/multi-tenant.md)), la CI de
`develop` corre solo con un push o un pull request. Sus jobs corren en paralelo:

- **API**: tipos, lint, Jest, `prisma migrate deploy`, `npm run db:roles` y `npm run test:db`
  sobre un PostgreSQL 17 propio del job (el servicio `postgres-test`, con la base `support_test`),
  y que `schema.prisma` coincida con las migraciones. Los pasos sobre `postgres-test` tienen las dos
  URLs de una instalación: `DIRECT_DATABASE_URL`, la de `support`, y `DATABASE_URL`, la de
  `support_app`, con el pool explícito (`connection_limit=10&pool_timeout=10`). `postgres-test`
  pide contraseña (SCRAM) y no confía en toda conexión, para que las pruebas del rol del API vean
  rechazada una contraseña equivocada; las de la CI son inventadas y solo de ese job. Cada prueba de
  Jest tiene 30 s (`testTimeout` de `package.json`): en un runner, de 4 núcleos, las que arman miles de
  filas pasan de los 5 s que da Jest.
- **Web**: tipos, lint, Karma y compilación.
- **Servidor MCP**: sus pruebas.
- **End-to-end**: un job por suite (`main`, que es el proyecto `chromium`, `fresh` y `upgrade`),
  cada uno con su pila (`support-e2e-<suite>`), que comprueba el rol con el que se conecta su API
  al levantarla. Los de `main` y `fresh` instalan también los paquetes de `mcp/`. El de `fresh`,
  después de sus pruebas, corre además `node scripts/stack.mjs entrypoint-check`. El de `upgrade` hace
  cuatro pasadas, cada una en una
  pila nueva: el respaldo tal cual (con `stack:backup-check`), `env-admin-inactive`, `no-active-admin`
  y `many-cases`; tiene 40 minutos, y los demás 30. Los runners son Linux y no tienen la letra de
  Windows: con otros anchos, una fila de botones que aquí cabe allá puede seguir en otra línea, y
  `responsive.spec.ts` lo mira en las dos. Uno que falla no cancela los otros. Si falla,
  descarga el artefacto `playwright-report-<suite>` de la ejecución y ábrelo con
  `npx playwright show-report` (las trazas, con `npx playwright show-trace`).
- **Dependencias e imágenes**: `npm audit --audit-level=high --omit=dev` en `api/`, `web/` y
  `mcp/`, que deja fuera las herramientas de compilación y de pruebas, porque nunca llegan a una
  instalación. En `e2e/` todo es de desarrollo, así que revisa el árbol entero, pero solo falla con
  un aviso crítico, como el de un paquete malicioso: sus pruebas solo abren archivos y páginas que
  ellas mismas hacen, así que una vulnerabilidad alta no las alcanza, pero un paquete malicioso
  correría en la máquina que las ejecuta. Además, [Trivy](https://trivy.dev/) revisa las imágenes
  que construyen `api/Dockerfile`, `web/Dockerfile` y `backup/Dockerfile`, y falla con una
  vulnerabilidad alta o crítica que ya tenga corrección. Se construyen como las construye
  **Actualizar** del README: con las imágenes base actuales y, en un runner nuevo, sin caché (un
  `docker compose up -d --build` a secas también baja las imágenes base, pero puede conservar
  capas de `apk` de antes). La de `backup` es `postgres:17-alpine` con un script y el paquete `age` de
  Alpine encima, así que cubre también la imagen del servicio `db`, salvo `gosu`, que se salta (`skip-files`): la imagen
  de postgres lo corre una vez al arrancar, solo para pasar de root al usuario postgres, y sus avisos
  son de la biblioteca estándar de Go con la que se compiló, código que gosu no usa; solo una imagen
  nueva de postgres trae uno recompilado. Cada revisión corre aunque otra haya fallado, para ver de
  una vez todo lo pendiente.

Un paso que termina con el código 133 y «unreachable code» en el log es un fallo del propio Node 22 (el
compilador de V8), no del proyecto: en Linux le pasa de vez en cuando a `tsc` y a ESLint. Vuelve a correr
el job.

Los siete jobs son checks obligatorios de `main` y `develop`, en las reglas de las ramas de GitHub: con
otro nombre en `ci.yml`, un pull request los esperaría para siempre. Al de dependencias e imágenes lo
puede poner en rojo un aviso publicado hoy, sin ningún cambio en el código, y entonces detiene también a
los pull requests que no tienen que ver. Se corrige primero, en un pull request propio, actualizando la
dependencia o la imagen base. Si el paquete vulnerable llega a
través de otro que todavía no pide la versión corregida, esa versión va a `overrides` del
`package.json`, después de revisar que lo que cambia no toca lo que usa el paquete que lo trae, y se
quita cuando ese paquete ya la pide por su cuenta. Hoy `api/` sube así `deepmerge-ts` y `effect`,
que trae el CLI de Prisma (fijado en 6.19 hasta después de la versión 2), y `unzipper`, que trae
exceljs.

Una dependencia nueva se justifica: `yazl` y `yauzl`, de la
misma familia y pequeñas, escriben y leen el paquete de un espacio. Los que ya venían con exceljs son de las
versiones que pide ese paquete, y `unzipper` solo comprueba los nombres al extraer a una carpeta, y nunca lo
que pesa cada archivo contra lo que dice el ZIP. `yazl` y `yauzl` hacen ZIP64 en las dos direcciones sin
tener un archivo en memoria, y `yauzl` lee de cualquier origen, también de un paquete que se descifra
mientras se lee.

Dependabot (`.github/dependabot.yml`) propone cada semana, hacia `develop`, las actualizaciones de
npm, de las imágenes de Docker y de las acciones de GitHub. GitHub lee ese archivo solo desde
`main`, así que empieza a proponerlas cuando el archivo llega ahí. Las versiones de Node,
PostgreSQL y nginx se cambian a mano: el archivo ignora la mayor de Node y la de PostgreSQL, y la
menor de nginx, que marca su rama estable (par, como `1.30`; la siguiente sale cada abril). Con las
etiquetas de hoy (`node:22-alpine`, `postgres:17-alpine`, `nginx:1.30-alpine`) no tiene qué
proponer para ellas, solo para las imágenes que se agreguen. Los arreglos de cada etiqueta llegan
sin cambiar un `Dockerfile`: `docker-compose.yml` baja la imagen base en cada construcción
(`pull: true`), y **Actualizar** del README baja también la de PostgreSQL y construye de cero. Las
acciones de GitHub (`actions/*`) van por etiqueta de versión mayor; la de Trivy, que es de
terceros, va fijada por commit, con su versión en un comentario: en marzo de 2026 movieron sus
etiquetas a código malicioso, y un commit no se puede mover.

### Datos de prueba

Usa siempre empresas, personas y casos inventados en pruebas, ejemplos, capturas y fixtures.

Nunca guardes en el repositorio una copia de una base de datos real, ni recortada ni "anonimizada",
ni sus adjuntos ni su `APP_SECRET`: el historial de Git no olvida, y lo que llega a GitHub no se
puede retirar del todo. El fixture de la v1 sale solo de `npm run fixture:v1`, con datos inventados
(ver [Pruebas de extremo a extremo](#pruebas-de-extremo-a-extremo-e2e)). Una copia real para probar
una actualización vive fuera del repositorio y se borra al terminar; tampoco va a un issue, a un
pull request ni a un artefacto de la integración continua. Por si algo queda dentro por error,
`npm run stack:upgrade` no usa una copia, sus adjuntos ni el archivo de su `APP_SECRET` si están
dentro del repositorio en una ruta que `.gitignore` no excluye. `.gitignore` solo excluye los
archivos `.app-secret*` y las carpetas `backups/`, `importar/`, `descifrado/` y `paquete/` de una
instalación: un dump o una carpeta de adjuntos que copies a cualquier otro lugar del checkout se podría
versionar igual.

## Licencia

Al enviar una contribución aceptas que se publique bajo la [licencia MIT](LICENSE) del proyecto.
