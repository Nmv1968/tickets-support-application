# Soporte multiespacio (multitenant): plan por fases

**Base revisada:** rama `develop`, commit `984d0b6`, igual a `main`. Las citas `archivo:línea` se refieren a ese commit, salvo las de `.github/workflows/ci.yml` y `CONTRIBUTING.md`, que se citan con los cambios del mismo commit que agrega este documento (la CI en `develop` y la sección "Ramas y versiones"). Las citas que llegaron con los resultados de los spikes ([`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md)) se refieren al repositorio después de la fase 0.

**Estado (2026-12-16):**
- Las fases 0 a 8 están hechas. Las fases 0 a 1C están en `develop`, con la CI en verde en GitHub. Las fases 1D a 8 están en la rama `multitenant`, probadas en local: les falta su pull request a `develop` y su corrida en GitHub Actions.
- La v2.0.0 no está publicada. Lo que falta, y a quién le toca, está en el checklist de la sección 7.
- Un criterio marcado se cumple. Los de las fases 1D a 8 están comprobados en local: falta verlos también en GitHub Actions.
- El resto del plan se escribió antes de empezar: "hoy" es la v1.0.0, salvo donde dice "(Hecho…)".

**Punto de partida (la v1.0.0):**
- La CI (`.github/workflows/ci.yml`) corre en `main` y en `develop`, y `CONTRIBUTING.md` explica las ramas en "Ramas y versiones". Los dos cambios entran con el mismo commit que este documento; en `984d0b6` la CI solo corre en `main`.
- No había tags. En la fase 0 el dueño creó el tag anotado `v1.0.0` y lo publicó en GitHub (`git push origin v1.0.0`: el push de una rama no lleva los tags).
- Dependencias: Prisma `^6.19.3` y PostgreSQL 17 (`docker-compose.yml:5`).
- El API se conectaba como `support`, que es `POSTGRES_USER` y superusuario (`docker-compose.yml:8,29`).
- `api/Dockerfile:47` corría `prisma migrate deploy && exec node dist/main.js`. Desde la fase 0, la imagen del api ya no trae npm ni npx, y el CMD (`api/Dockerfile:52`) llama a Prisma con `node node_modules/prisma/build/index.js` (10.8).

**Convenciones:**
- "Espacio" es el tenant.
- Los tamaños se expresan como S, M o L, sin fechas.
- Las preguntas se citan como (Qn) y están en la sección 9. Cada pregunta abierta trae un default con el que el trabajo puede avanzar; las ya resueltas están marcadas "(decidido)".

---

## 1. Resumen del diseño acordado

- **Producto.** "Soporte" tiene licencia MIT y se instala en servidor propio. Sus partes son `web/` (Angular 20), `api/` (NestJS 11, Prisma 6 y PostgreSQL 17), `mcp/server.mjs`, Docker Compose, las pruebas `e2e/` con Playwright y GitHub Actions. Hoy es de un solo inquilino.
- **Tenant = "Espacio".** Pasan a ser por espacio Company, Assignee, SupportType, SystemModule, SlaPolicy, Setting (que guarda la marca y el logo), UserPreference, AiProviderConfig y todas las tablas de casos. En total son **14 tablas de inquilino**, más dos nuevas: SpaceRole y Membership.
- **Aislamiento.** Las tablas son compartidas, con `spaceId` en cada fila del inquilino. El API resuelve el espacio activo en cada petición y lo guarda en AsyncLocalStorage (ALS). Una extensión del cliente Prisma aplica el filtro y ejecuta `set_config('app.space_id', …, true)` dentro de una transacción. Row-Level Security (RLS) de PostgreSQL es la defensa en profundidad.
- **Usuarios y sesión.** Los usuarios son globales y el acceso va por membresías `(usuario, espacio, rol)`. Con una sola membresía, el usuario entra directo; con varias, elige en un selector. Con un solo espacio, el API lo da por sabido; desde el segundo, cada petición lo lleva en `X-Space` y la URL, en su prefijo (`/o/<slug>/casos`).
- **Superadmin.** El admin del `.env` es el superadmin inicial; la consola puede otorgar ese rol a otros usuarios. Solo un superadmin entra a cualquier espacio sin restricciones y tiene una consola para crear, suspender o eliminar espacios y para asignar usuarios. Los administradores de cada espacio gestionan sus propios usuarios y roles.
  - **Después del login** (Q16): si hay exactamente un espacio no eliminado (activo o suspendido) y el superadmin es miembro de él, entra directo, sin selector ni banner, y abre la consola desde el menú de su cuenta.
  - En cualquier otro caso ve el selector de espacios, que siempre tiene el botón "Consola de superadmin"; sin espacios, muestra el estado vacío "Todavía no hay espacios", que lleva a ese botón. Dentro de un espacio ve el banner "Estás en <nombre> como superadmin".
- **Roles.**
  - "Administrador" y "Agente" son roles de sistema: se siembran en cada espacio y no se pueden editar ni borrar.
  - Los roles personalizados son conjuntos de 11 permisos fijos: `casos.ver`, `casos.editar`, `casos.cerrar`, `casos.archivar`, `catalogos.editar`, `usuarios.gestionar`, `config.sla`, `config.ia`, `importar`, `exportar` y `dashboard.ver`.
  - Los permisos se modelan desde la fase 1, aunque la interfaz de roles llegue después.
  - El usuario asistente del MCP tiene el rol Agente.
- **Auditoría.** Una tabla AuditLog nueva, inmutable en la base de datos. Cada admin de espacio ve la auditoría de su espacio; el superadmin ve todo. TicketHistory sigue siendo el historial de cada caso.
- **Códigos de caso.** El formato es `SOP-<número por espacio>` y los códigos existentes se conservan.
- **Otros alcances por espacio.** Los eventos SSE se filtran por espacio, los adjuntos se guardan por espacio y cada espacio tiene su agente MCP.
- **Migración.**
  1. Una migración automática convierte una base v1 en "Espacio 1".
  2. Una herramienta de la consola importa otra instalación como un espacio nuevo.
- **Seguridad.** Además del aislamiento: sesión del navegador en cookie `HttpOnly`, JWT con algoritmo fijo, contraseñas más fuertes, límites contra DoS, SQL solo parametrizado, respaldos cifrados, revisión de dependencias y alertas (sección 10). HTTPS y el doble factor del superadmin quedan anotados para después.
- **Espacio único implícito (obligatorio).** Quien instala para un solo equipo no debe notar ninguna diferencia: las direcciones, las pantallas y las paradas del tabulador son las de la v1. Las únicas excepciones son las de esta lista, que están también en el CHANGELOG. La fase que agregue otra la anota aquí.
  - **Aprobadas por el dueño:** la longitud mínima de las contraseñas nuevas (10.4) y la de Q5 (decidido el 2026-12-15 con su default): otro administrador no puede cambiar la cuenta del superadmin.
  - **1D:** no se le puede dar otro rol al asistente del MCP (409, y su fila de Usuarios no lo ofrece), y los nombres de usuario de `ADMIN_USERNAME` y `MCP_USERNAME` no se pueden crear (409), aunque nadie los use. Y si `ADMIN_USERNAME` nombra a un usuario que no existe, el primer arranque lo crea, aunque el equipo ya tenga administradores (6.1).
  - **Fase 2, en el ingreso y las cuentas:** una contraseña nueva tampoco puede ser de las más usadas ni igual al nombre de usuario (10.4). Cinco ingresos fallidos bloquean al usuario solo para la dirección desde la que llegan. Otro rol, o desactivar y volver a activar a alguien, ya no cierra sus sesiones. Después de que una sesión termina, el ingreso vuelve a la pantalla de antes, y «Salir» necesita que el API responda. Quien intenta crear 10 usuarios con un nombre repetido en 15 minutos espera (429).
  - **Fase 2, en lo demás:** los enlaces de la campana llevan el código del caso y no su id. Un usuario tiene como máximo 10 flujos en vivo, y nginx limita cada dirección y cada solicitud (10.5), con valores que un equipo no alcanza trabajando.
  - **Fase 2, para quien opera la instalación:** un servidor de IA de la red interna tiene que estar en `AI_ALLOWED_HOSTS` (Q12), salvo el Ollama de la misma máquina con Docker Compose. Un proxy propio delante de la web tiene que pasar el `Host` con su puerto, o decirlo en `X-Forwarded-Host` (10.2).
  - **Fase 3, solo para el superadmin:** el menú de su cuenta tiene la entrada "Consola", que en un teléfono es un icono del encabezado. Es una parada más del tabulador. Los administradores y los agentes no ven ningún cambio. Quien ingresa con una contraseña puesta en la consola la cambia antes de seguir; la que pone un administrador en Usuarios sirve como siempre.
  - **Fase 4, solo para los administradores:** Configuración tiene la pestaña "Roles", con Administrador y Agente aunque el equipo no haga otros. En Usuarios, el rol de cada persona es un select, en lugar de los botones «Hacer administrador» y «Hacer agente»; sus demás acciones son las de siempre. Para un agente no cambia nada.
  - **Fase 4, para quien usa el API con un script propio:** `POST` y `PATCH /users` reciben el rol en `roleId`, y ya no en `role` (400). Un `PATCH /tickets/:id` que no cambia nada del caso ya no cuenta como movimiento.
  - **Fase 5, solo para los administradores:** Configuración tiene la pestaña "Auditoría". La campana muestra las alertas del espacio y las cuenta, solo mientras hay alguna (10.9). El superadmin tiene además la sección Auditoría de la consola. Con un solo espacio, ninguna de esas pantallas lo nombra. Para un agente no cambia nada.
  - **Fase 6, solo para el superadmin:** en la consola, cada espacio tiene «Exportar», y la lista, «Importar instalación». Los administradores solo ven la alerta de una exportación, si la hay. La guía de estilo propia sigue valiendo en el espacio que hay (Q11).
  - **Fase 7:** nada. El servidor MCP de antes sigue igual, y el nuevo, con la configuración de antes, también.
  - **Fase 8, para quien usa la aplicación:** un Excel de más de 40 millones de caracteres no se genera y pide acotar los filtros. Tampoco un PDF de más de unos 3 millones de texto corriente: su límite, `PDF_TEXT_LIMIT`, pesa también los espacios, los signos y los saltos de línea, ni uno que necesita demasiada memoria o más de 30 segundos para escribirse. Un `.xlsx` que necesita demasiada memoria o más de 30 segundos para abrirse no se importa, y una importación agrega como máximo 20 000 nombres a cada catálogo (400). Los archivos se generan de uno en uno en toda la instalación, y un equipo tiene como máximo 5 en proceso (429); el que espera su turno más de dos minutos no se genera (429). El dashboard de un equipo se calcula como máximo dos veces a la vez, y más de 20 consultas distintas en espera reciben un 429. Las imágenes que la IA analiza a la vez suman como máximo 32 MB por equipo y 64 MB en toda la instalación (429). Lo que cambia otra persona puede aparecer hasta un segundo más tarde, si la pantalla estaba leyendo otro cambio. Con 100 000 casos, la lista y la búsqueda tardan hasta 110 ms más que en la v1.
  - **Fase 8, para quien opera la instalación:** cada respaldo sin cifrar deja un aviso en el log (10.7). Cada equipo actualiza su copia del servidor MCP con `git checkout` y `npm ci`.
- **Ramas.** `develop` es la rama de desarrollo y `main` la de versiones validadas; la CI corre en ambas. La v2.0.0 se publica con CI en verde, la migración probada sobre una copia de una base real y el OK del dueño. Los hotfixes van a `main` y luego se fusionan en `develop`.

---

## 2. Modelo de datos

**Notas:**
- **Alcance "espacio"** significa `spaceId Int NOT NULL`, FK a `Space` con `ON DELETE RESTRICT`, y las políticas RLS de la sección 3.5.
- **Default de `spaceId`:**
  - En 1B es `DEFAULT 1` en SQL y `@default(1)` en el esquema.
  - Desde 1C es `@default(dbgenerated("(NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer"))`. Sin contexto da NULL, así que la escritura falla cerrada.
  - S3 confirmó ese texto: es el que guarda PostgreSQL (`pg_get_expr`) y el que devuelve `prisma db pull`. Se copia byte por byte en cada modelo de inquilino, porque `migrate diff` ignora las mayúsculas pero no los espacios, los casts ni los paréntesis. El SQL de la migración puede usar la forma legible, `NULLIF(current_setting('app.space_id', true), '')::integer`: PostgreSQL la normaliza.
- **Tablas de inquilino actuales:** Assignee, TicketAssignee, Company, SupportType, TicketSupportType, SystemModule, SlaPolicy, Ticket, TicketNote, Attachment, TicketHistory, Setting, UserPreference y AiProviderConfig. Después de la fase 8 se suma Notice, los avisos de asignación de la campana (10.10).

| Modelo | Alcance | Columnas nuevas o cambiadas | Claves | Notas |
|---|---|---|---|---|
| **Space** (nuevo) | global, sin RLS | `id`, `slug`, `name`, `status SpaceStatus` (ACTIVE, SUSPENDED; IMPORTING llega en la fase 6), `lastTicketNumber Int?`, `logoHash String?`, `createdAt`, `suspendedAt?`, `deletedAt?` | `slug @unique`, `@@index([logoHash])` | Si `lastTicketNumber` es NULL, el espacio numera por id (sección 3.9). La migración inserta `(1,'espacio-1','Espacio 1')` con NULL. `logoHash` permite servir el logo público sin `allSpaces`. |
| **InstanceSetting** (nuevo) | global, sin RLS | `key`, `value Json` | `@id key` | La clave `defaultSpaceId` define el espacio por defecto (1B), del que depende el seed. Las claves `purgedSpaceFolder:<id>` anotan la carpeta de adjuntos de un espacio ya eliminado, hasta el arranque siguiente (fase 3, ver 3.8). La clave `envAssistantId` anota qué usuario es el asistente del `.env`, para distinguirlo de los creados en la consola (fase 3, ver 6.1). La clave `inUse` la deja el primer arranque con alguien que administre, para que las alertas cuenten a quién hace superadmin uno posterior (fase 5, ver 6.1). Las claves `spaceImport:<id>` anotan lo que hay que deshacer de una importación a medias: el espacio y las cuentas que creó (fase 6, ver 6.2). El logo de instancia se agrega aquí si Q13 lo pide. |
| **User** | global, con RLS desde 1F | se quita `role`; se agregan `isSuperadmin`, `isAssistant` (1D) y `mustChangePassword` (fase 3), todos `Bool @default(false)` | `username @unique` (global) | `tokenVersion` sigue siendo global. Un trigger solo deja cambiar `isSuperadmin` e `isAssistant` en contexto de consola o de seed (sección 3.5). |
| **SpaceRole** (nuevo) | espacio | `name`, `nameKey`, `systemKey SystemRole?` (ADMIN, AGENT), `permissions Permission[]` | `@@unique([spaceId,nameKey])`, `@@unique([spaceId,systemKey])`, `@@unique([id,spaceId])` | Se llama SpaceRole y no Role para no chocar con `enum Role`, que importan 6 archivos (5 de código y `app.http.spec.ts`). Los permisos de los roles de sistema salen de código (`SYSTEM_PERMISSIONS`). Un trigger bloquea el UPDATE de las filas con `systemKey` y permite su DELETE solo si el Space padre tiene `deletedAt`. La migración de la fase 6 que agrega `SpaceStatus.IMPORTING` reemplaza el trigger para aceptar también ese estado. |
| **Membership** (nuevo) | espacio (ver la política en 3.5) | `userId`, `roleId`, `active`, `removedAt?`, `createdAt` | `@@id([userId,spaceId])`; FK `(roleId,spaceId)` a `SpaceRole(id,spaceId)` | La FK compuesta impide asignar un rol de otro espacio. "Quitar del espacio" es una baja lógica (`removedAt`): el usuario sale de las listas, pero su nombre sigue visible como autor. |
| **AuditLog** (nuevo) | mixto | `id BigInt autoincrement`, `createdAt`, `spaceId Int?`, `spaceSlug`, `actorUserId Int?`, `actorUsername`, `asSuperadmin`, `action`, `targetType`, `targetId`, `details Json?`, `ip`, `userAgent`, `dedupeKey String?` | `@@index([spaceId,createdAt])`, `@@index([createdAt])`, `dedupeKey @unique` | No tiene FKs: SET NULL o CASCADE serían updates o deletes. Los triggers de inmutabilidad usan `ENABLE ALWAYS`. Las filas globales (`spaceId` NULL) solo entran por una función SECURITY DEFINER. La fase 5 agrega `@@index([spaceId,id])`, por el que se pagina el visor. |
| **Alert** (nuevo, fase 5) | mixto | `id`, `createdAt`, `spaceId Int?`, `kind`, `actorUserId Int?`, `actorUsername?`, `details Json`, `dedupeKey String?` | `@@index([spaceId,id])`, `dedupeKey @unique`; FK a `Space` con Restrict | Como AuditLog, se escribe una vez: el API solo lee y agrega, y las filas globales entran por `app_alert_insert`. A diferencia de ella, las de un espacio se van con él, por `app_alert_purge`, que un trigger rechaza mientras el espacio no esté eliminado: lo que pasó sigue en la auditoría. Lo que cada quien ha leído está en `UserPreference` (`alerts.read`) y, para la consola, en `User.alertsReadId`. |
| **Notice** (nuevo, después de la fase 8) | espacio | `id`, `userId`, `ticketId`, `actorId Int?`, `createdAt`, `readAt?` | `@@index([spaceId,userId,id])`, `@@index([ticketId])`; FK `(ticketId,spaceId)` a `Ticket(id,spaceId)` con Cascade; a User, Cascade para `userId` y SetNull para `actorId`; a `Space` con Restrict | Un aviso de la campana para una persona: otra la puso como responsable de un caso (10.10). A diferencia de Alert, se marca leído por fila (`readAt`) y se borra con su caso. |
| **Ticket** | espacio | `spaceId`, `number Int` | `@@unique([spaceId,number])`, `@@unique([id,spaceId])`; índices `(spaceId,status)`, `(spaceId,date)`, `(spaceId,dueAt)`, `(spaceId,lastActivityAt)`, `(spaceId,promisedDate)`, `(spaceId,archivedAt)` | `id` sigue siendo la clave global de rutas, FKs y `nextval`. |
| TicketNote, TicketHistory, Attachment, TicketAssignee, TicketSupportType | espacio | `spaceId` | PKs sin cambio; `Attachment.storedName` sigue siendo un UUID único global | FKs compuestas a `Ticket(id,spaceId)` (S2: go). Las de TicketAssignee a Assignee y de TicketSupportType a SupportType también son compuestas (sección 3.7). |
| Company | espacio | `spaceId` | `@@unique([spaceId,sortKey])` reemplaza `sortKey @unique`; `@@unique([id,spaceId])` | |
| Assignee, SupportType | espacio | `spaceId`; Assignee, además, `userId Int?` (después de la fase 8) | `@@unique([spaceId,nameKey])`; `@@unique([id,spaceId])`; Assignee, `@@unique([spaceId,userId])` y FK `(userId,spaceId)` a `Membership(userId,spaceId)` con Restrict | `Assignee.userId` es el miembro del espacio que es ese responsable, y cada uno lo es de uno solo (10.10). Sacarlo del espacio o desactivarlo no lo quita. |
| SystemModule | espacio | `spaceId` | `(spaceId,parentId,nameKey)` con NULLS NOT DISTINCT, escrito en SQL como en `20261114120000_unique_catalog_names/migration.sql:164`; `@@unique([id,spaceId])` | `parentId` pasa de SetNull a Restrict (los módulos no se borran), según S2. `Ticket.moduleId`, una FK compuesta a SystemModule, también pasa de SetNull a Restrict: con SetNull, la FK compuesta pondría NULL también en `spaceId` (P2011, un 500). |
| SlaPolicy | espacio | `spaceId` | `@@id([spaceId,priority])` | |
| Setting | espacio | `spaceId` | `@@id([spaceId,key])` | Las filas `logo` y de recordatorios pasan al espacio 1. |
| UserPreference | espacio | `spaceId` | `@@id([userId,spaceId,key])` | |
| AiProviderConfig | espacio | `spaceId` | `@@id([spaceId,provider])` | Sin índice único parcial: PSL no lo expresa y `migrate diff` marcaría deriva. "Un solo proveedor activo" se garantiza con un `updateMany` acotado al espacio (`ai.service.ts:145`). |
| enums | – | `Permission` (11 valores, con `@map("casos.ver")`…), `SystemRole`, `SpaceStatus`; se elimina el viejo `Role` | | |

---

## 3. Capas de aislamiento

### 3.1 Contexto de la petición (ALS)

- **Middleware global.** Se registra en `configureApp` (`app.setup.ts`) después de los parsers del cuerpo y de `bodyErrorsInSpanish` (`:16-18`), y ejecuta `als.run(store, next)`.
  - `JwtGuard` (`common/auth.ts:63`) llena el store con `spaceId`, `userId`, `superadmin`, `permissions` e `ip`. Con la fase 2, `spaceId` es `null` mientras el usuario no elige un espacio, y solo en las rutas `@NoSpace` y `@Superadmin`: las demás responden antes 409 `SPACE_REQUIRED`.
  - También guarda el store en `req` para poder volver a entrar al contexto.
  - No se usa `enterWith`.
- **Rutas multipart.** Con Nest 11.2.9 y multer 2.5.0, el controlador, el servicio, la extensión de Prisma y los interceptores globales conservan el contexto en las 4 rutas, aun sin `@Uploads`: Nest espera a multer con `await`, y multer 2.3.0 o posterior envuelve `next` en un `AsyncResource` (S5). Solo los callbacks internos de multer (`fileFilter` y el storage) corren fuera del contexto. Igual, como defensa en profundidad, las 4 rutas usan un decorador compuesto `@Uploads(...)`: el interceptor de multer, seguido de `SpaceContextInterceptor`. Las rutas son:
  - `attachments.controller.ts:22`
  - `transfer.controller.ts:39`
  - `branding.controller.ts:62`
  - `ai.controller.ts:115`

  `SpaceContextInterceptor` vuelve a entrar alrededor de la suscripción, `new Observable((s) => als.run(req[STORE], () => next.handle().subscribe(s)))`, y no con `als.run(req[STORE], () => next.handle())`: esa forma deja fuera del contexto el camino de vuelta de los interceptores de afuera (el `tap` de `ChangeEventsInterceptor`). Lee solo `req[STORE]`, nunca `als.getStore()`, porque él mismo puede correr sin contexto; en una ruta que no es pública y no tiene store, lanza un error. Detalle en [`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md), S5.
- **Callbacks de multer.** Nada lee ALS ni el cliente de inquilino dentro de `fileFilter`, `destination`, `filename`, `_handleFile` ni las funciones de límites de multer: corren fuera del contexto aun con multer 2.5.0. `incomingStorage` (antes `attachmentStorage`; la usa también la hoja que se importa) sigue escribiendo en `.incoming`, en la raíz, y `spaceUploadDir(spaceId)` se aplica solo en `AttachmentsService` (3.8). multer se mantiene en 2.3.0 o posterior.
- **Sin store, error.** `currentSpaceId()` y la extensión de Prisma lanzan un error si no hay store de ALS. Nunca corren una consulta con `spaceId` undefined: Prisma descarta ese filtro, y `set_config` dejaría el GUC en `''` (S5).
- **Rutas públicas.** Salen de `JwtGuard` antes de que se resuelva el espacio (`common/auth.ts:72`). Solo dos leen datos de inquilino, y las dos resuelven su espacio de forma explícita y en solo lectura:
  - `GET /branding` usa `withSpace` del único espacio activo. Con más de uno responde sin logo (Q13).
  - `GET /branding/logo?v=<hash>` busca `Space.logoHash` y luego usa `withSpace(space.id)`. Sin hash, o con uno que nadie tiene, responde lo mismo que `GET /branding`: el logo del único espacio activo, o un 404.

  Login y health no tocan tablas de inquilino. Un test de inventario comprueba que ninguna otra ruta `@Public` lo haga.
- **Código fuera de una petición.** El seed, el mover de adjuntos, el heartbeat de SSE, la consola y el importador usan `withSpace(id, fn)`, `allSpaces(fn)` (solo lectura), `forUser(id, fn)` o `asConsole(fn)` de forma explícita.
- **Flujo SSE.** Captura `spaceId`, `userId` y los permisos al abrirse. Nunca lee ALS dentro del pipe de RxJS.
- **Promesas de Prisma.** Una `PrismaPromise` es perezosa: lee ALS cuando se espera (`.then`), no cuando se crea. Creada dentro de `als.run` y esperada fuera, falla cerrada por falta de contexto (S1). Importa en SSE, en RxJS y en los helpers que devuelven la promesa fuera del contexto.

### 3.2 Extensión de Prisma

Hay dos clientes extendidos, que comparten el pool del cliente raíz. El spike S1 probó este diseño en Prisma 6.19.3 ([`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md)).

- **`TenantPrisma` (inyectable).**
  - En modelos de inquilino, lanza un error si no hay store de ALS (3.1).
  - Agrega `AND spaceId` al `where` de read, update, delete, count, aggregate, groupBy y upsert. Un `upsert` cuyo `where` es solo una clave única que ya lleva el espacio del contexto (`spaceId_key`) queda como viene, para que Prisma lo siga corriendo en la base como un solo `INSERT … ON CONFLICT`, y uno con otro espacio lanza un error (1C).
  - Pone `data.spaceId` en create, en upsert-create y en cada fila de `createMany` y `createManyAndReturn`. Solo funciona con entradas *unchecked* (`companyId`, no `company: { connect }`): con una entrada *checked*, Prisma rechaza el `spaceId` escalar ("Unknown argument `spaceId`"). Las escrituras de inquilino usan entradas *unchecked*, como ya hace el código (no hay ningún `connect` en `api/src`). Las entradas *checked* (`connect`, `connectOrCreate`) quedan prohibidas, y no son una salida: con las FKs compuestas (3.7), `spaceId` está en los `fields` de la relación, así que Prisma lo copia de la fila conectada (S2). La búsqueda anidada del `connect` no pasa por el hook de la extensión (no recibe el `AND spaceId`), el default del GUC nunca se usa y el trigger de `spaceId` inmutable es solo `BEFORE UPDATE`. Antes de 1F nada impide así insertar una fila en otro espacio; desde 1F la frena solo RLS. Una regla de ESLint las prohíbe en `api/src` desde 1B, junto a la de 10.6; la escritura de un modelo global (`User`, `Space`) que algún día necesite una apaga la regla en esa línea, con su motivo. El default del GUC solo pone el espacio cuando la escritura no lo da por ninguna vía (3.4).
  - Fuera de una transacción ejecuta `root.$transaction([set_config('app.space_id', String(id), true), query(args)])`. El id va como texto: un número de JS se enlaza como bigint y `set_config` falla con P2010 (S4).
  - **Dentro de `tenantTransaction`** (el store tiene `tx`) redirige la operación a `store.tx[model][operation](args)`. Una llamada hecha por un servicio con el cliente inyectado (por ejemplo `SettingsService` o `TicketsService.get` dentro de la subida de adjuntos) corre así en la misma conexión y la misma transacción, y no en otra conexión del pool sin `set_config` (prisma#20678).
    - La redirección cubre **todos** los modelos, también los globales (`User`, `Space`, `InstanceSetting`), y `$queryRaw` y `$executeRaw` (hooks de consulta de nivel superior). Si no, esas escrituras escapan de la transacción y de su rollback.
  - **No expone `$transaction`.** El tipo la omite (`Omit`) y una extensión de cliente la reemplaza por un error que pide `tenantTransaction`. Sobre este cliente, la forma interactiva corre los modelos en otra conexión, y la de lote no es atómica: en S1, una escritura sobrevivió a un lote que falló.
  - **Sin API fluida.** `findUnique(…).notes()` se rompe con la redirección: devuelve el envoltorio `{ notes: […] }` en lugar de la lista. Un test o una regla de lint la prohíbe sobre `TenantPrisma` (hoy no hay ninguna llamada fluida). Desempaquetar el resultado con `__internalParams.dataPath`, que Prisma no documenta, queda como respaldo, fijado por un db-spec que se rompa al cambiar de versión de Prisma.
- **`ScopedPrisma`** (`root.$extends(filtros)`). Solo aplica filtros y nunca redirige. `tenantTransaction` abre su transacción sobre él (3.3): ese `tx` es el que recibe `fn` y el que se guarda en ALS, y sus llamadas van directo a la conexión de la transacción, sin redirección ni recursión.
- **Trabajo diferido.** El trabajo que se lanza dentro de `fn` y termina después del commit falla con un error explícito (transacción cerrada). Está prohibido lanzar promesas sin esperar dentro de `tenantTransaction`.
- **Modelos globales.** `User`, `Space` e `InstanceSetting` pasan sin filtro de espacio (dentro de `tenantTransaction` también van al `tx`); `User` queda cubierto por RLS (3.5). Desde 1F, fuera de una transacción y con un contexto, van en un lote con su `set_config`, como los de espacio: las políticas de User leen de ahí el usuario y el espacio. Sus relaciones hacia las tablas de inquilino (`User.created`, `Space.tickets`…) se rechazan antes de correr, en `include`, `select`, `_count`, `where`, `orderBy` y las escrituras anidadas, con o sin contexto: el filtro va solo en el modelo que la consulta nombra, y esas filas serían de cualquier espacio. Lo mismo vale para el camino de vuelta desde un modelo de inquilino (`Ticket.createdBy.created`). La única excepción (1D) es una lectura de `User` bajo `allSpaces` o `forUser`, que puede seguir `memberships` y, de cada una, `role` y `space`: es la consulta de `JwtGuard` y del login (con la contraseña ya comprobada), bajo `forUser`. Las relaciones entre modelos de inquilino quedan en su espacio por las FKs compuestas (3.7). Los `update*` y `delete*` sobre AuditLog se rechazan.

### 3.3 Transacciones y SQL crudo

- **`tenantTransaction(fn, opts)`** abre una transacción interactiva sobre `ScopedPrisma` (3.2), ejecuta `set_config` una vez y llama a `als.run({...store, tx}, () => fn(tx))`. Una llamada anidada lanza un error explícito.
  - No se abre sobre el cliente raíz: una transacción cruda no tiene `$extends` (en 6.19.3, `typeof tx.$extends` es `undefined`), así que no se le pueden agregar los filtros. Tampoco sobre `TenantPrisma`: sus llamadas vuelven a entrar en la redirección sin fin (S1 lo midió).
  - `TenantPrisma` no expone `$transaction`, ni en el tipo ni en tiempo de ejecución (3.2).
  - `maxWait` es igual al `pool_timeout` de la URL (10 000 ms por defecto, 1A). Con el default de Prisma 6, 2 000 ms, una transacción interactiva falla con P2028 bajo presión, 8 s antes de que una consulta suelta agote su `pool_timeout` (P2024). `timeout` se fija por uso: 5 000 ms por defecto, y la importación conserva sus 120 s. El API responde P2024 y P2028 con un 503 en español (S4).
  - Una petición con varias consultas usa una sola `tenantTransaction` (los `Promise.all` agrupados de 1C): con 5 consultas le gana a 5 lotes (p95 de 6,96 contra 9,95 ms en serie) y ocupa una conexión en lugar de hasta 5. Una consulta suelta no se envuelve en su propia transacción interactiva, el modo más lento (S4).
- **Transacciones a convertir:** `tickets.service.ts:39,152,177`, `attachments.service.ts:41`, `sla.service.ts:30`, `named-catalog.ts:192`, `ai.service.ts:124`, `users.service.ts:107` y `sheet-import.ts:406`.
- **Funciones que reciben el cliente por parámetro.** Pasan a tiparse con `ScopedClient` o `ScopedTx`:
  - `named-catalog.ts:114` (`namedTable(table: Prisma.TransactionClient[...])`), `:121` (`rules.table(db: Prisma.TransactionClient)`) y `:139` (`renameWrites(db: PrismaService)`)
  - `sheet-import.ts:166` (`storeCases(tx)`) y `:213` (`importSheet(prisma)`)
  - `export-cases.ts:23`
  - `xlsx-export.ts:14` (`xlsxExport(prisma)`)
  - `import-template.ts:297` (`templateFile(prisma)`)
  - `common/exports.ts:43`
  - `pdf-export.ts:24,97`
  - `companies.service.ts:67`
- **SQL crudo.**
  - `companies.service.ts:48` y `preferences.service.ts:60` llevan `spaceId` explícito y corren dentro de `tenantTransaction`.
  - `users.service.ts:108` usa un candado por espacio, `pg_advisory_xact_lock(7310, spaceId)`.
  - `sheet-import.ts:167` (`nextval`) y `health.service.ts:57` no cambian. Desde 1A, la consulta del health lee el rol actual en `pg_roles` (3.6) en lugar de `SELECT 1`: sigue siendo SQL crudo con el cliente raíz, sin contexto de espacio, sobre un catálogo sin datos de los espacios que PUBLIC puede leer. Si un clúster le quitara ese permiso a PUBLIC, el health respondería 503.
- **Guarda de tipos.** Un test o regla de lint falla si `PrismaService`, `PrismaClient` o `Prisma.TransactionClient` aparecen fuera de los archivos permitidos. Además de evitar filtraciones, evita agotar el pool: una llamada con el cliente raíz dentro de `tenantTransaction` espera otra conexión, y con pocas conexiones falla con P2024 (S1 lo midió con `connection_limit=1`).

### 3.4 Defaults que fallan cerrados

El default de la columna basado en el GUC cubre el INSERT de nivel superior, `createMany` y el SQL crudo. Los creates anidados (`tickets.service.ts:127-141`, `ticket-update.ts:114,128`) toman el `spaceId` del padre: con las FKs compuestas, Prisma lo copia del `RETURNING` del padre (S2). Sin contexto, el valor es NULL y la restricción NOT NULL rechaza la fila (P2011). Desde 1F, al rol de la app se la rechaza antes la política (42501). 1C agrega P2011 a `prisma-exception.filter.ts`, que hoy no lo distingue, para registrarlo como error.

### 3.5 RLS

**Funciones.** Todas son `LANGUAGE sql STABLE PARALLEL SAFE`, para que el planificador las pueda inlinear y usar los índices `(spaceId, …)`:

| Función | Valor |
|---|---|
| `app_space_id()` | `NULLIF(current_setting('app.space_id',true),'')::int` |
| `app_all_spaces()` | verdadero si `app.all_spaces = 'on'` |
| `app_user_id()` | el valor de `app.user_id` |
| `app_console()` | verdadero si `app.console = 'on'` |

Hay además una función SECURITY DEFINER, `app_user_other_spaces(uid, space)`, que cuenta las membresías del usuario en otros espacios. Se usa en la política de UPDATE de User, y en `editableAccounts` (`users/accounts.ts`), que dice en la lista de usuarios y en cada edición de quién se puede cambiar la cuenta, porque la RLS de Membership oculta esas filas. (Hecho en 1F en plpgsql y no en SQL: corre como el dueño de las tablas, al que `FORCE` también alcanza si no es superusuario, así que activa `app.all_spaces` mientras cuenta y lo deja como estaba.) Y `app_user_is_superadmin()`, que lee en User si el usuario del contexto es un superadmin activo.

**Políticas por comando:**

| Tabla | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| 14 tablas de inquilino (15 con Notice, después de la fase 8) y SpaceRole | `spaceId = app_space_id() OR app_all_spaces()` | `spaceId = app_space_id()` | `spaceId = app_space_id()` | `spaceId = app_space_id()` |
| SpaceRole (rama extra) | `OR EXISTS` sobre las membresías del usuario `app_user_id()` | – | – | – |
| Membership | `spaceId = app_space_id() OR app_all_spaces() OR "userId" = app_user_id()` | espacio activo | espacio activo | espacio activo |
| User | `id = app_user_id() OR app_all_spaces() OR app_console() OR "isSuperadmin" OR EXISTS` (una membresía, en cualquier estado, en `app_space_id()`) | `true` (ver la regla de User más abajo: el alta reserva el id con `nextval` e inserta sin RETURNING) | `id = app_user_id() OR app_console() OR` (miembro del espacio activo `AND (app_user_is_superadmin() OR NOT "isSuperadmin" AND app_user_other_spaces(id, app_space_id()) = 0)`) | `app_console()` |
| AuditLog | `spaceId = app_space_id() OR app_all_spaces()`, o una fila con `spaceId` NULL, para el dueño de la tabla | `spaceId = app_space_id()`, o una con `spaceId` NULL, para el dueño de la tabla | sin política | sin política |
| Alert (fase 5) | `spaceId = app_space_id() OR app_all_spaces()`, o una fila con `spaceId` NULL, para el dueño de la tabla | `spaceId = app_space_id()`, o una con `spaceId` NULL, para el dueño de la tabla | sin política | `spaceId = app_space_id()`, solo para el dueño de la tabla |

**Reglas:**
- Todas las tablas usan `ENABLE` y `FORCE ROW LEVEL SECURITY`.
- `allSpaces()` es de **solo lectura** por construcción: solo las políticas de SELECT lo reconocen. Bajo `allSpaces`, un INSERT, UPDATE o DELETE en una tabla de espacio falla.
- La purga, la importación, el provisioner y el seed escriben con `withSpace(id)`, un espacio por transacción. (El plan decía que el DELETE final de `Space` usaría el cliente raíz: no hace falta. `Space` no tiene RLS, y va en la transacción que anota la carpeta y escribe `space.purged`.)
- Las ramas `userId` y `EXISTS` de Membership y SpaceRole existen **solo en SELECT**. Bajo `forUser`, nadie puede modificar membresías ni roles de otros espacios. Desde 1D, la extensión ya es más estricta: bajo `forUser` rechaza toda escritura, el SQL crudo y `tenantTransaction`, como bajo `allSpaces`, y agrega `AND id` a las lecturas de User y `AND userId` a las de Membership; `SpaceRole` solo se lee ahí a través de una membresía.
- **User.**
  - Un `findMany` sin filtro devuelve solo al propio usuario, a los miembros del espacio activo y a los superadmins (que aparecen como autores).
  - Un admin de espacio no puede modificar en la base a un superadmin ni a un usuario que también pertenece a otros espacios (Q5, decidido el 2026-12-15 con su default). Un superadmin sí, a cualquier miembro del espacio, como deja el API desde 1D: la rama `app_user_is_superadmin()` se agregó en 1F, porque sin ella la base rechazaría la edición de otro superadmin que la aplicación permite.
  - Cambiar el rol o el estado de alguien que también está en otros espacios es un cambio de su membresía, no de su cuenta: desde 1F no sube su `tokenVersion`, que está en User. Su sesión sigue, y `JwtGuard` lee el rol nuevo en la petición siguiente; los avisos en vivo se cortan igual.
  - El trigger de las banderas no se aplica al dueño de la tabla, a quien es miembro de él ni a un superusuario: los UPDATE a mano del README corren como `support` y sin contexto.
  - Como Prisma hace `INSERT … RETURNING` y un usuario nuevo todavía no es visible, el alta reserva el id con `nextval`, inserta con `createMany` (sin RETURNING) y agrega la Membership en la misma transacción (1D).
- Las filas globales de AuditLog (`spaceId` NULL) entran solo por `audit_insert_global(...)`, que es SECURITY DEFINER. Corre como el dueño de la tabla, y sus dos políticas para esas filas son para el que no es superusuario. La de SELECT hace falta por el `ON CONFLICT ("dedupeKey")`: PostgreSQL comprueba que la fila nueva se pueda leer.
- **Lo que necesita un espacio y la consola a la vez** (el seed al marcar al superadmin y al asistente; después, la purga y el importador) usa `withSpace(id, fn, { console: true })`, que fija los dos GUC. `asConsole` solo no tiene espacio.
- **Las columnas de un único repetido no llegan al API.** Para un rol al que alcanza la RLS, PostgreSQL omite el DETAIL de un 23505, porque la otra fila puede ser una que no ve, y el P2002 de Prisma llega sin `meta.target`. `violatesUnique` (`prisma-exception.filter.ts`) lo reconoce entonces por su modelo: sirve en las tablas donde una petición solo puede repetir un índice (User, los catálogos y los módulos).
- **Llamadores permitidos**, controlados por un test:

  | Helper | Quién lo puede usar |
  |---|---|
  | `allSpaces` | auth (la búsqueda del usuario por su nombre en el login, antes de conocerlo; sus membresías se leen después, con `forUser`), lecturas de la consola, mover de adjuntos (lectura), auditoría y alertas del superadmin, `AlertService` para volver a leer la alerta que acaba de guardar (fase 5), y la vista previa de una importación y su comando, que buscan si un nombre de usuario ya existe en algún espacio (fase 6) |
  | `asConsole`, y `withSpace` con `{ console: true }` | servicios de la consola, la purga, seed, importador y exportador (fase 6: un paquete lleva a quien escribió en el espacio y ya no está en él, que un espacio no ve) |
  | `inOtherSpace` (fase 3) | solo `AuditService`: la copia, en cada espacio de un usuario, de lo que la consola hace con su cuenta, dentro de la misma transacción |
  | `forUser` | auth y JwtGuard |

  (Hecho en 1F: `spaces/context-callers.spec.ts`, que lee el código y nombra cada archivo con su motivo.)

### 3.6 Roles de base de datos

**Roles:**
- `support`: superusuario y dueño, que es `POSTGRES_USER`. Aplica las migraciones mediante `directUrl = env("DIRECT_DATABASE_URL")` y hace los respaldos.
- `support_app`: es el rol con el que se conecta la aplicación. Tiene LOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE y NOREPLICATION, y no es dueño de nada. Su nombre se cambia con `APP_DB_USER` (Q15).

**Arranque** (`api/docker-entrypoint.sh`, nuevo). El prototipo del spike S6 funcionó con estos pasos ([`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md)).
- `api/Dockerfile:52` pasa a `CMD ["sh", "docker-entrypoint.sh"]`, no a `ENTRYPOINT`: con `ENTRYPOINT`, `docker compose run api <comando>` arranca el API en lugar del comando (README "Pasar a Docker", `README.md:451`, y los `chown` de "Restaurar", `:571` y `:606`, que además correrían el API como root).
- La imagen no trae npm ni npx (10.8): el entrypoint llama a Prisma con `node node_modules/prisma/build/index.js`, como el CMD actual.
- `sh docker-entrypoint.sh --migrate-only` hace los pasos 1 y 2 y termina: es el `migrate deploy` a mano del README ("Pasar a Docker"). Con el CLI de Prisma solo, cualquier comando que lea el esquema exige las dos URLs (P1012), y un compose define una: el de 1A, `DIRECT_DATABASE_URL`; uno propio de antes, `DATABASE_URL`. Un `sh -c 'DATABASE_URL="$DIRECT_DATABASE_URL" …'` deja vacía `DATABASE_URL` con un compose de antes. Por lo mismo, un `command:` propio del servicio `api` (el `migrate deploy && node dist/main.js` de la v1) tiene que pasar a `sh docker-entrypoint.sh`: el CHANGELOG y el README lo avisan.

1. Si falta `DIRECT_DATABASE_URL`, toma el valor de `DATABASE_URL`, lo que evita el error P1012 en despliegues propios. Si faltan las dos, termina con un mensaje en español.
2. Corre `DATABASE_URL="${DATABASE_URL:-$DIRECT_DATABASE_URL}" node node_modules/prisma/build/index.js migrate deploy`. `migrate deploy` solo se conecta por `directUrl`, pero exige que `DATABASE_URL` esté definida y no vacía (P1012). Sin ese valor, limitado a este comando, el primer arranque con el compose de 1A (solo `DIRECT_DATABASE_URL`) falla. Antes, `node dist/db-roles.js --check-urls` (`checkUrls`) comprueba sin conectarse las URLs y los parámetros del pool, con las reglas de `db-roles` (paso 3): Prisma también los lee, y `migrate deploy` se detendría con un `connection_limit=diez` con un P1013 que no dice ni el parámetro ni la variable de la que sale. Así el arranque, y también `--migrate-only`, termina con un `[db-roles] ERROR: …` en español que nombra los dos, sin la URL.
3. Corre `APP_DATABASE_URL="$(node dist/db-roles.js)"` (`ensureDbRoles`), un script aparte que no forma parte de `main.ts`. Prepara el rol (Permisos, abajo) y escribe la URL de la app en stdout; sus logs van a stderr.
   - Si `DATABASE_URL` viene definido, toma el rol y la contraseña de esa URL y no aplica la contraseña de Q15, para no pisar la del operador: la de la URL se pone solo al crear el rol, y si después no coincide, la verificación final falla y pide `ALTER ROLE … PASSWORD`. Si su usuario es el dueño, no gestiona ningún rol y avisa que la RLS no protege. En ese caso tampoco rechaza los parámetros del pool de esa URL que Prisma acepta (un `pool_timeout=0`, con el que una instalación de antes arrancaba): solo avisa. Sí rechaza, desde `--check-urls`, uno que no es un número entero (`connection_limit=diez`): con él Prisma no lee la URL, y esa instalación nunca arrancó. Y si `DIRECT_DATABASE_URL` es otra URL (la de `docker-compose.yml` con la `DATABASE_URL` del dueño de un `docker-compose.override.yml`), su pool tiene las reglas de siempre: es la que usa `migrate deploy`, y lleva `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT`.
   - Si no, usa `APP_DB_USER` (default `support_app`) con la contraseña de Q15. La deriva en Node y arma la URL desde `DIRECT_DATABASE_URL`, con `encodeURIComponent` en el usuario y la contraseña. La URL conserva solo los parámetros de una lista (`APP_URL_PARAMETERS`): `schema`, `connection_limit`, `pool_timeout` y los demás del pool, `host`, `sslmode`, `sslcert` (en Prisma, el certificado contra el que se comprueba el del servidor), `sslaccept`, `channel_binding`, los tiempos de conexión, `pgbouncer`, `statement_cache_size` y `application_name`. Deja con el dueño `sslidentity` y `sslpassword` (su certificado de cliente y la contraseña del archivo), `options` (las opciones de arranque de la sesión ganan sobre `ALTER ROLE … IN DATABASE … SET`: un `-c statement_timeout=0` del dueño dejaría al API sin su límite) y cualquier otro, y el log nombra los que dejó. Nada se deriva en shell: `openssl dgst -hmac` pondría `APP_SECRET` en argv.
4. Termina con `DATABASE_URL="$APP_DATABASE_URL"; DIRECT_DATABASE_URL="$APP_DATABASE_URL"; export DATABASE_URL DIRECT_DATABASE_URL; unset APP_DB_PASSWORD APP_DATABASE_URL; exec node dist/main.js`. La URL del dueño nunca llega al entorno del proceso Node. Las variables se asignan y se exportan en el shell, no como argumentos de `env`: mientras `env` corre, sus argumentos están en `/proc/<pid>/cmdline`, que cualquier usuario del host puede leer, y la URL lleva la contraseña del rol. El cliente de Prisma ignora `directUrl`; esa variable queda solo para que `env()` resuelva si algún comando del CLI corre en ejecución. `docker exec` y `docker inspect` siguen mostrando la URL del dueño, porque es la configuración del contenedor: se documenta.

**Permisos** (`ensureDbRoles`, idempotente, se ejecuta en cada arranque; así cubre restauraciones y migraciones futuras):
- `REVOKE ALL ON SCHEMA public` y después `GRANT USAGE ON SCHEMA public`: quita un CREATE en el esquema que el rol tuviera de antes. El `GRANT USAGE` es necesario porque el `DROP SCHEMA public CASCADE; CREATE SCHEMA public;` del README ("Restaurar un respaldo anterior a una actualización", README.md:581) deja el esquema sin permisos.
- `REVOKE CREATE ON DATABASE` de la base actual: con CREATE, el rol crearía esquemas propios, y en ellos tablas y funciones que estos GRANT no alcanzan. CONNECT y TEMPORARY quedan como los tiene PUBLIC. Un usuario de `DIRECT_DATABASE_URL` que no es dueño de la base solo quita lo que él dio, y PostgreSQL da un WARNING, no un error, porque tiene CONNECT.
- `REVOKE ALL ON ALL TABLES` y después `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES`: así no sobrevive un TRUNCATE, REFERENCES, TRIGGER ni MAINTAIN (PostgreSQL 17) que el rol tuviera de antes. TRUNCATE no pasa por RLS.
- `REVOKE ALL ON ALL SEQUENCES` y `GRANT USAGE, SELECT ON ALL SEQUENCES` (sin UPDATE, que permitiría `setval`).
- `REVOKE UPDATE, DELETE, TRUNCATE ON "AuditLog"` (1E) y sobre `"Alert"` (fase 5), y `REVOKE ALL ON "_prisma_migrations"`.
- `GRANT EXECUTE` sobre las funciones `app_*` y `audit_insert_global` (1E y 1F; en 1A todavía no hay funciones). Antes, en cada arranque, `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC` y `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`. No basta con el `REVOKE EXECUTE … FROM PUBLIC` de la migración: los respaldos van con `--no-privileges` (1A), que no guarda ni un GRANT ni un REVOKE, y al restaurarse cada función vuelve a dar EXECUTE a PUBLIC. En PostgreSQL 17, PUBLIC tiene USAGE en el esquema public que crea initdb, y `pg_restore --clean` (Restaurar, README) lo conserva, así que otro rol del clúster con CONNECT en la base podría llamar a `audit_insert_global` o a `app_user_other_spaces` (SECURITY DEFINER) y escribir filas globales de AuditLog o contar membresías. `checkAppRole` comprueba también que PUBLIC no tenga EXECUTE sobre ninguna función del esquema, y el db-spec lo prueba después de una restauración. (Al hacerlo en 1E se corrigió una parte: `ALTER DEFAULT PRIVILEGES IN SCHEMA … REVOKE EXECUTE … FROM PUBLIC` no tiene efecto en PostgreSQL, porque los privilegios por defecto de un esquema solo suman a los globales. El arranque usa además la forma global, sin `IN SCHEMA`, que sí quita el EXECUTE de PUBLIC a lo que cree el dueño después. Las funciones de una extensión no se tocan: sus operadores dejarían de servir. Lo de PUBLIC se hace también cuando `DATABASE_URL` es la del dueño y no se prepara ningún rol: ahí no corre `checkAppRole`, y una función de otro usuario, que el dueño no puede cerrar, queda en un AVISO.)
- `ALTER DEFAULT PRIVILEGES IN SCHEMA public …` con los mismos permisos, sin `FOR ROLE support`: toma el rol actual, el que migra, y funciona con cualquier `POSTGRES_USER`. Antes, `ALTER DEFAULT PRIVILEGES … REVOKE ALL ON TABLES` y `… ON SEQUENCES`, para que no sobreviva un privilegio por defecto más amplio: primero sin `IN SCHEMA`, porque uno para todos los esquemas se suma en cada tabla nueva al del esquema y el `REVOKE … IN SCHEMA` no lo alcanza; después en el esquema. Donde no hay nada que quitar, PostgreSQL no agrega filas a `pg_default_acl`.
- Otros roles con permisos sobre tablas o secuencias del esquema, o con privilegios por defecto (el rol que la instalación usaba antes de cambiar `APP_DB_USER`, el de otra instalación), no se tocan: el log los nombra en un AVISO en cada arranque, y el README da los `REVOKE` para quitárselos.
- **El rol.** Antes de tocar nada, aborta si el rol ya existe con `rolsuper` o `rolbypassrls` (un `APP_DB_USER=postgres` no le cambia la contraseña a ese superusuario), y también si `APP_DB_USER` es el dueño de `DIRECT_DATABASE_URL`. También si tiene CREATEROLE, CREATEDB o REPLICATION (con REPLICATION lee por decodificación lógica todos los cambios de todas las tablas, sin GRANT ni RLS), si es dueño de la base, del esquema o de alguna de sus tablas o miembro (`pg_has_role(…, 'MEMBER')`, también heredado) de quien lo es, si es miembro de otro rol con `rolsuper`, `rolbypassrls`, `rolreplication`, `rolcreaterole` o `rolcreatedb` (un atributo no se hereda; antes de PostgreSQL 16, CREATEROLE además da cualquier rol que no sea superusuario, también los predefinidos, pero `SET ROLE` lo toma entero: con una inyección SQL bastaría `SET ROLE` para saltarse la RLS de 1F), o si es miembro de `pg_read_all_data`, `pg_write_all_data` o `pg_maintain`, que saltan los GRANT, o de `pg_read_server_files`, `pg_write_server_files` o `pg_execute_server_program`, que leen o escriben los archivos del servidor o ejecutan programas en él (`COPY … TO PROGRAM` da un shell como el usuario de PostgreSQL, y en la imagen oficial el socket local entra como superusuario sin contraseña). Un SQL que un mensaje pida correr (`CREATE ROLE …` para quien administra el servidor) nombra al rol con `quote_ident`: `APP_DB_USER` admite mayúsculas, y sin comillas PostgreSQL crearía otro rol, en minúsculas. En producción, la contraseña de Q15 sigue las reglas de los secretos (no `change-me`, 32 caracteres o más), y una que SASLprep cambiaría se rechaza. `CREATE ROLE … LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` si falta. Esos atributos van solo en el `CREATE`: PostgreSQL rechaza `ALTER ROLE … NOSUPERUSER` de un dueño que no es superusuario, aunque no cambie nada. `ALTER ROLE … WITH LOGIN PASSWORD …` en cada arranque sin `DATABASE_URL` (el rol de `APP_DB_USER`), y solo al crearlo con una `DATABASE_URL` propia; los tiempos límite (10.5), en cada arranque. Ambos dentro de `EXCEPTION WHEN insufficient_privilege`: sin privilegio, el log da un AVISO y el arranque sigue. Al final se conecta con la URL de la app y comprueba `current_user`, los mismos atributos y membresías, y sus permisos efectivos (`has_table_privilege`, `has_sequence_privilege`, `has_schema_privilege`, `has_database_privilege`): exactamente SELECT, INSERT, UPDATE y DELETE en cada tabla salvo `_prisma_migrations`, USAGE y SELECT en cada secuencia, USAGE sin CREATE en el esquema, y sin CREATE en la base (un CREATE de PUBLIC en la base detiene el arranque con el `REVOKE` que lo quita). Lo que el REVOKE no quita (un permiso de `PUBLIC`, de otro rol o de otro otorgante) y lo que el GRANT no dio (un `DIRECT_DATABASE_URL` que no es el dueño: PostgreSQL solo avisa con un WARNING) detienen el arranque antes del API, igual que una contraseña equivocada.
- **Cómo corre.** Todo va en una sola transacción:
  - `pg_advisory_xact_lock(7311)` (el 7310 es el de `users.service.ts`): sin el candado, 4 de 6 arranques simultáneos fallaron con duplicate key en `pg_authid`;
  - `set_config(…, true)` con el nombre del rol y un verificador SCRAM-SHA-256 de la contraseña, calculado en Node;
  - un bloque `DO` sin parámetros, que arma las sentencias con `format(%I, %L)`. `CREATE ROLE`, `ALTER ROLE` y `GRANT` no aceptan parámetros; así no hace falta `$executeRawUnsafe` (10.6) y la contraseña no aparece en el SQL ni en los logs.
  - El bloque devuelve un estado para el log: Prisma descarta los `RAISE NOTICE` y `WARNING`, y el log diría "listo" aunque la contraseña no haya cambiado.

**Otras reglas:**
- Los roles no se crean en las migraciones: son del clúster, y la base sombra de `migrate diff` los duplicaría.
- Como el rol es del clúster, dos instalaciones sobre el mismo PostgreSQL necesitan `APP_DB_USER` distintos. Con el mismo nombre, cada arranque pisa la contraseña de la otra, y cada una puede leer los datos de la otra (S6). El candado consultivo es por base y no lo evita. Los tiempos límite van con `ALTER ROLE … IN DATABASE … SET`, que no alcanza a otras bases del clúster.
- `health.service.ts` avisa si `current_user` tiene `rolsuper` o `rolbypassrls`. Lo lee en cada chequeo, con la misma consulta que prueba la conexión, y lo registra en el primero y cada vez que cambia (un log informativo con un rol normal, un aviso con esos atributos); no en el arranque, para que `GET /api/health` siga haciendo una sola consulta. El healthcheck de Compose lo llama cada 5 s desde el inicio. Se miran los dos: en PostgreSQL 17, el superusuario de arranque de la imagen oficial (`POSTGRES_USER`) reporta `rolsuper` y `rolbypassrls` verdaderos (S6 anotó `rolbypassrls=false` para un superusuario), pero un rol creado con `CREATE ROLE … SUPERUSER` a secas reporta `rolbypassrls=false`. Desde la fase 2, con más de un espacio, el API no arranca en esa situación, y la consola no deja crear un segundo espacio mientras dure.

### 3.7 Integridad referencial entre espacios

- **Capa obligatoria.** PostgreSQL no aplica RLS a la comprobación de las FKs. Las validaciones existentes corren con el cliente acotado y responden el mismo 400 o MISSING_ENTRY que ante una fila inexistente, junto con el `WITH CHECK` de RLS:
  - las búsquedas de `tickets.service.ts:237-251`;
  - la resolución de nombres de `sheet-import`;
  - el control del padre en `modules.service.ts:119`.
- **FKs compuestas** `(xId, spaceId)` a `(id, spaceId)`. S2 demostró en Prisma 6.19.3 que `prisma validate` pasa, que los tipos Unchecked conservan los ids escalares y que `migrate diff` queda limpio después de la migración escrita a mano. Toda referencia a otro espacio falla con P2003, que `prisma-exception.filter.ts` ya responde como 400. Van de las hijas a Ticket, de Ticket a Company y a SystemModule, de TicketAssignee a Assignee, de TicketSupportType a SupportType, del padre de SystemModule y (1D) de Membership a SpaceRole. `Ticket.moduleId` y `SystemModule.parentId` usan `onDelete: Restrict` (sección 2).
- **`spaceId` inmutable.** La misma migración de 1B crea en cada tabla de inquilino un trigger `BEFORE UPDATE OF "spaceId"` que rechaza el cambio. Un `connect` de Prisma sobrescribe la columna compartida: movería la fila a otro espacio, y a sus hijas con ella por ON UPDATE CASCADE (S2 lo reprodujo). En un INSERT, donde el trigger no actúa, la deja en el espacio de la fila conectada (3.2). Hoy la app no usa `connect`, y desde 1B una regla de ESLint lo prohíbe.
- **Alternativa documentada, no usada:** triggers `BEFORE INSERT OR UPDATE OF <fk>`, generados para cada FK hacia una tabla de espacio (triggers comunes: PostgreSQL solo admite `CONSTRAINT TRIGGER` como AFTER). Cada trigger exigiría que la fila referida tenga el mismo `spaceId`. Al insertar 100 000 notas costaron de 5 a 7 veces lo de la FK simple; la FK compuesta, un 15 a 30 % más. Si algún día `moduleId` o `parentId` necesitan SetNull, se usa esta variante solo para esas dos FKs.

### 3.8 Estado fuera de la base de datos

- **Adjuntos.**
  - Se guardan en `UPLOAD_DIR/<spaceId>/<storedName>`; `.incoming` queda en la raíz.
  - `spaceUploadDir` valida `storedName` con `^[0-9a-f-]{36}(\.[a-z0-9]*)?$`, que acepta todo lo que genera `storedName()` (`attachment-files.ts:26-28`; la extensión no tiene tope y puede quedar en un solo "."), y comprueba que `resolve()` quede dentro de la carpeta del espacio. Si se quiere un tope de largo, se aplica también en `storedName()`, y los nombres de la v1 se siguen aceptando. Lo aplican `find()` y `unlink` (`attachments.service.ts:62-72`) y `tickets.service.ts:170`.
  - Un mover al arrancar reubica los archivos planos de la v1, y la lectura vuelve a la ruta plana si no encuentra el archivo.
- **Carpetas de trabajo** (fase 6): `UPLOAD_DIR/.exports`, con los paquetes que esperan su descarga, e `UPLOAD_DIR/.imports`, con `work/` (lo que lee la importación en curso) y `uploads/` (las subidas por partes). Como `.incoming`, empiezan por un punto: el control del arranque, la purga y el respaldo las saltan. Las tres se vacían al arrancar.
- **Cachés en memoria** con clave por espacio: `settings.service.ts:25` y `branding.service.ts:47`.
- **SSE.** Los eventos llevan `spaceId` y se filtran por flujo. Ante un cambio de rol o de membresía, el servidor cierra los flujos del usuario afectado.
- **Web.**
  - La sesión vive en una cookie `HttpOnly` que solo identifica al usuario (sección 10.2); la web ya no guarda tokens en `localStorage`.
  - Cada pestaña envía su espacio en el header `X-Space`; sin acceso a ese espacio, el API responde como ante un slug inexistente.
  - Cambiar de espacio recarga el documento completo, para que los singletons raíz (Catalogs, Reminders, Live, Branding) no arrastren datos. `UserPreference` no es un singleton (se crea en cada componente), pero su copia local (`st.<key>.<userId>`, `user-preference.ts:47`) sobrevive a la recarga: su clave pasa a incluir el espacio (`st.<key>.<spaceId>.<userId>`, fase 2).
- **Logo público.** Se sirve por hash (`Space.logoHash`); no se pueden enumerar slugs y no hace falta `allSpaces`.
- **Ids de otro espacio.** Responden exactamente igual que un id inexistente (404 o 400 MISSING_ENTRY), nunca 403.
- **Restauración equivocada.** Si al arrancar `UPLOAD_DIR` tiene carpetas de espacios que no existen en la base (por ejemplo, tras restaurar un respaldo v1 sobre una instancia con varios espacios), el API no arranca y explica la causa (fase 2). La carpeta de un espacio eliminado va después de su fila de `Space`, así que un corte entre las dos dejaría una igual: la transacción que borra la fila anota la carpeta en `InstanceSetting` (`purgedSpaceFolder:<id>`), el arranque siguiente no la toma por un error, la borra y quita la nota (fase 3).

### 3.9 Numeración de casos

- **Modo por id** (`Space.lastTicketNumber` NULL):
  - Se usa `number := id`, con ids reservados por `nextval`, como ya hace `sheet-import.ts:167`.
  - Solo es posible mientras la instalación tiene un único espacio. Espacio 1, sea migrado o nuevo, empieza así.
  - Garantiza que `id = number` aunque haya altas concurrentes (web y MCP) o una importación en curso. Un servidor MCP v1, que usa los dígitos del código como id, sigue operando sobre el caso correcto.
- **Modo contador** (valor no nulo):
  - `allocateTicketNumbers(tx, spaceId, n)` ejecuta `UPDATE "Space" SET "lastTicketNumber" = "lastTicketNumber" + n WHERE id = $1 RETURNING`.
  - En el alta de un caso corre dentro de la misma transacción del INSERT.
  - La importación reserva su bloque en una transacción corta antes de la larga (`sheet-import.ts:406`, que dura hasta 120 s), para no bloquear la fila de Space.
  - Los huecos en la numeración se aceptan.
- **Cambio de modo.** Ocurre al crear el segundo espacio (fase 2, bajo candado consultivo): `lastTicketNumber = GREATEST(MAX(number), pg_sequence_last_value(...))`. No hay vuelta atrás. En modo contador, el API rechaza a los MCP v1 (fase 2). Una importación (fase 6) crea un espacio, así que cambia el modo al empezar, y se queda cambiado aunque después falle: sus casos ya tomaron ids de la secuencia.

---

## 4. Matriz de permisos

**Reglas generales:**
- **Roles de sistema.** Administrador tiene los 11 permisos. Agente tiene `casos.ver`, `casos.editar`, `casos.cerrar`, `casos.archivar`, `catalogos.editar`, `importar`, `exportar` y `dashboard.ver`, que es exactamente lo que hoy puede hacer AGENT. El MCP necesita `catalogos.editar` y `casos.cerrar` para las herramientas `crear_*` y `cerrar_caso`.
- **Superadmin.** Tiene los 11 permisos en cualquier espacio no eliminado, incluidos los suspendidos.
- **Implicaciones.** `casos.editar`, `casos.cerrar`, `casos.archivar` e `importar` implican `casos.ver`, porque las rutas de escritura devuelven el detalle del caso. El editor de roles agrega `casos.ver` solo, y el API rechaza con 400 un conjunto que no cumpla la regla. `PermissionsGuard` evalúa el conjunto ya normalizado.
- **Nadie da lo que no tiene** (agregada en la fase 4). Quien tiene `usuarios.gestionar` por un rol personalizado no puede crear, cambiar ni eliminar un rol con un permiso que él no tiene, ni asignar un rol así, ni cambiar o quitar del espacio a alguien cuyo rol lo tiene: 403 con un texto que lo dice. Administrador cuenta siempre como un rol con más, aunque el suyo tenga los 11 permisos, porque el logo y la auditoría son solo de ese rol (Q3). Sin esta regla, `usuarios.gestionar` valdría por todos los demás permisos: bastaría con crear un rol completo y dárselo a otra cuenta, o con ponerle otra contraseña a un administrador. Al Administrador y al superadmin no les cambia nada.
- **Denegar por defecto.** `PermissionsGuard` rechaza toda ruta sin metadatos. Un test de inventario, que amplía `common/auth.spec.ts:109-177`, lista cada ruta con sus metadatos.

| Grupo | Rutas (archivo:línea) | Requisito |
|---|---|---|
| Públicas | `POST /auth/login` (auth.controller.ts:26), `GET /health` (health.controller.ts:16), `GET /branding` (branding.controller.ts:34; el único espacio activo, o Q13 con varios), `GET /branding/logo?v=<hash>` (:45; vía `Space.logoHash`), `POST /auth/logout` (nueva: quita también la cookie de una sesión que ya terminó, así que no pide una que valga; exige que la petición venga de la propia web, 10.2) | `@Public` |
| Sesión sin espacio | `GET /auth/me` (:33), `POST /auth/password` (:39), `GET /auth/spaces`, `POST /auth/space` y `POST /auth/session` (nuevas) | `@NoSpace` |
| Lecturas del espacio | `GET` de /companies, /assignees, /support-types, /modules, /sla, /settings/reminders, /ai/status, /roles; `GET` y `PUT /preferences/:key`; `GET /branding/space` (nueva, fase 2); `GET /events` (SSE; los eventos de casos solo llegan a quien tiene `casos.ver`) | `@Member` |
| Lista de usuarios | `GET /users` (users.controller.ts:16); `GET /users/creators` (después de la fase 8: quienes registraron un caso del espacio, miembros o no, para el filtro "Registrado por") | `@Member` recibe `{id,name}`; con `usuarios.gestionar`, el DTO completo. `/users/creators` da solo `{id,name}` a todos |
| Usuarios y roles | `POST` y `PATCH /users` (:22, :28), `DELETE /users/:id/membership`, `POST`, `PATCH` y `DELETE /roles` | `usuarios.gestionar`, más estas reglas sobre el usuario objetivo (Q5, decidido el 2026-12-15 con su default): la contraseña, el nombre y el `active` global solo se editan si el objetivo no es superadmin y su única membresía es la de este espacio; rol, estado y baja de la membresía de un superadmin, solo si quien actúa es superadmin. Los nombres de usuario del `.env` (`ADMIN_USERNAME`, `MCP_USERNAME`) no se pueden crear desde un espacio y reciben el mismo 409 genérico. Asignar a un usuario `isAssistant` un rol distinto de Agente responde 409, aquí y en la consola. Y la regla «Nadie da lo que no tiene», sobre el rol que se crea, se cambia, se elimina o se asigna y sobre el de la persona que se cambia. |
| Lectura de casos | `GET /tickets` (tickets.controller.ts:23), `/tickets/reminders` (:29), `/tickets/:id` (:34), `/tickets/by-code/:code` (nueva), `GET /attachments/:id` (attachments.controller.ts:27); `GET /notices`, `PUT /notices/read` y `PUT /notices/:id/read` (después de la fase 8: los avisos de asignación de quien pregunta, que solo marca los suyos, 10.10) | `casos.ver` |
| Escritura de casos | `POST /tickets` (:39); notas `POST` y `DELETE` (:59, :68); temporizador start y stop (:76, :81); `POST /tickets/:id/attachments`; `DELETE /attachments/:id` (:38); `POST /ai/analyze` (ai.controller.ts:113) | `casos.editar`. Al crear, el estado RESOLVED exige además `casos.cerrar`, y `archived=true` exige `casos.archivar`. |
| Actualizar un caso | `PATCH /tickets/:id` (:44) | `AnyPermission(casos.editar, casos.cerrar, casos.archivar)`, y luego `requiredTicketPermissions(before,dto)` junto a `planTicketUpdate` (ticket-update.ts:53). Entrar a RESOLVED o salir de él exige `casos.cerrar`, que puede venir con `customerReply` (el `cerrar_caso` del MCP). Cambiar `archived` exige `casos.archivar`; archivar sin otros cambios no pide nada más. Cualquier otro cambio exige `casos.editar`. |
| Respuesta con IA | `POST /ai/reply/:ticketId` (:106) | `AnyPermission(casos.editar, casos.cerrar)` (Q3): quien solo cierra también redacta la respuesta al cliente |
| Borrar un caso | `DELETE /tickets/:id` (:53) | `casos.archivar` (Q3) |
| Escritura de catálogos | `POST`, `PATCH` y `DELETE` de companies, assignees y support-types (controladores :17/:22-23/:28-29); `POST` y `PATCH /modules` (catalog.controller.ts:22, :27) | `catalogos.editar` |
| SLA y recordatorios | `PUT /sla` (catalog.controller.ts:38); `PUT /settings/reminders` (settings.controller.ts:25) | `config.sla` (para recordatorios, Q3) |
| Configuración de IA | `GET /ai/config` (:79), `PUT /ai/config/:provider` (:85), `POST /ai/models` (:92), `POST /ai/test/:provider` (:99) | `config.ia`; el control de SSRF va en la fase 2 |
| Logo | `PUT` y `DELETE /branding/logo` (:61, :69) | rol de sistema Administrador o superadmin (Q3): `@SpaceAdmin`, agregado en 1D |
| Importar | `POST /import` (transfer.controller.ts:37); `GET /import/template` (:53) | El POST pide `importar` y `casos.editar`, más `catalogos.editar` cuando `createMissing=1` y no es dryRun. Las filas que ya vienen RESOLVED exigen además `casos.cerrar`, y las archivadas `casos.archivar` (Q3); la hoja no tiene una columna de archivado. Sin `casos.cerrar` se rechaza esa fila, con su motivo, y no la hoja entera. La plantilla pide `importar`. |
| Exportar | `GET /export/xlsx` (:60), `/export/pdf` (:66) | `casos.ver` y `exportar` |
| Tablero | `GET /dashboard` (dashboard.controller.ts:12, solo agregados); `/dashboard/export/xlsx` (:21); `/dashboard/export/pdf` (:33) | El GET pide `dashboard.ver`. El xlsx pide `dashboard.ver`, `exportar` y **`casos.ver`**, porque contiene todas las filas con descripción y autor (`dashboard.report.ts:42-49`). El PDF pide `dashboard.ver` y `exportar` (solo números). |
| Auditoría y alertas del espacio | `GET /audit` y `/audit/actors`, `GET /alerts` y `PUT /alerts/read` (nuevas, fase 5) | rol de sistema Administrador o superadmin (Q3): `@SpaceAdmin` |
| Consola | `/admin/spaces*` (también los roles, los miembros y el asistente de un espacio), `/admin/users*`, `/admin/assistants` y `/admin/default-space` (fase 3); `/admin/audit*` y `/admin/alerts*` (fase 5); `/admin/imports*` y `/admin/exports*` (fase 6) | `@Superadmin` |

**Aplicación en 1D:**
- Se aplican 1:1 los requisitos por ruta de la matriz. Las reglas por campo (RESOLVED o archivado al crear, `requiredTicketPermissions` en el PATCH y en las filas importadas, y `createMissing` en la importación) llegan en la fase 4. Las rutas que hoy son `@AdminOnly` pasan a permisos que solo tiene Administrador (`usuarios.gestionar`, `config.sla`, `config.ia`), y el logo queda reservado al rol de sistema Administrador o al superadmin; el resto, a permisos que tienen ambos roles.
- Las reglas sobre el usuario objetivo y las implicaciones entran en 1D.
- El texto del 403 sigue siendo "Solo un administrador puede hacer esto." para quien tiene un rol de sistema, también después de la fase 4, que solo agrega textos para los roles personalizados. `mcp/GUIA.md:16` y `e2e/tests/roles-permissions.spec.ts:20` lo citan. El de las rutas de la consola es "Solo un superadministrador puede hacer esto.": las pide también el administrador de un espacio.

**Aplicación en la fase 4:**
- **Los permisos de un caso salen de una tabla** (`tickets/ticket-permissions.ts`), con una entrada por cada campo de `TicketInput`: un campo nuevo sin la suya no compila, y `ticket-permissions.spec.ts` recorre la tabla. Cuenta lo que se envía, aunque traiga el valor que el caso ya tenía, salvo en el estado y el archivado, donde solo cuenta un cambio. Pasar de Pendiente a No solucionado es `casos.editar`.
- **Lo que se apoya en un rol espera a su edición.** Editar o eliminar un rol toma su candado (7313, `'role'`); asignarlo lo retiene compartido, también desde la consola, y lo mismo hace con el suyo quien administra usuarios o roles. Así nadie recibe un rol que se está eliminando, ni termina de crear un usuario o un rol después de que le quitaron el permiso. Alcanza a lo que cambia quién puede hacer qué: las demás escrituras (casos, catálogos, configuración) usan los permisos que `JwtGuard` leyó al llegar la petición, y la siguiente ya usa los nuevos.
- **Dos ediciones del mismo caso a la vez van una tras otra** (7313, `'ticket'`): qué permiso pide un cambio de estado depende del estado que otra puede estar escribiendo.
- **Los catálogos los lee todo miembro, sin los conteos.** `GET /companies`, `/assignees` y `/support-types` traen cuántos casos tiene cada entrada (`tickets`) solo a quien tiene `casos.ver`, `dashboard.ver` o `catalogos.editar`; para los demás el campo no viene. `catalogos.editar` está en la lista, aunque no deja ver los casos, porque una entrada con casos no se puede eliminar: la pestaña lo muestra y el 409 ya lo dice.

---

## 5. Eventos de auditoría

**Cómo se escriben:**
- Las escrituras dentro de una transacción llaman a `AuditService.record(tx, …)`: la fila de auditoría se confirma o se deshace junto con el cambio.
- Los caminos del login llaman a `recordDetached(…)`, que no se espera y sigue el mismo camino exista o no el usuario. Así se conserva la protección de tiempos de `DUMMY_HASH` (`auth.service.ts:21,63`).
- **Logins fallidos de usuarios inexistentes:** el usuario intentado no se guarda en texto plano, solo su hash y su longitud. Un tope por minuto agrupa el exceso en una sola fila de resumen.
- Los detalles nunca contienen contraseñas, claves de IA, `keyHint` ni los bytes del logo.

| Categoría | Acciones | Espacio |
|---|---|---|
| Autenticación | `auth.login_succeeded`; `auth.login_failed` {usuario intentado, motivo, ip}; `auth.username_locked` (una vez por bloqueo; `LoginFailures.fail`, `login-failures.ts:48`, que hoy devuelve `void`, pasa a devolver `'locked'` cuando aplica el bloqueo); `auth.address_blocked` (una vez por ventana; `address-failures.ts:53`); `auth.password_changed`; `auth.password_change_failed` | Global (NULL). Q4 decide si los fallos de un usuario existente se copian también en cada uno de sus espacios. |
| Entradas a un espacio | `auth.space_entered` {viaSuperadmin}: al entrar por el login directo o por `POST /auth/space` y, para un superadmin, en la primera petición de cada sesión a cada espacio (hecho en la fase 2) | El espacio al que se entra |
| Usuarios globales (consola) | `user.created`, `user.updated` (el nombre, antes y después), `user.password_reset` (sin el valor), `user.deactivated`, `user.reactivated`, `superadmin.granted`, `superadmin.revoked` | Global. Un reseteo de contraseña hecho por el superadmin se copia además en cada espacio del usuario (fase 3). |
| Usuarios y membresías del espacio | `users.created`, `users.updated` (campos cambiados; `password_reset` sin el valor), `users.create_conflict` (el 409 de "el usuario ya existe", fase 2), `memberships.added`, `.role_changed`, `.deactivated`, `.reactivated`, `.removed` (también desde la consola, con `asSuperadmin`; fase 2) | Espacio |
| Roles | `roles.created` {nombre, permisos}, `roles.updated` {el nombre que tenía, antes y después si cambió, permisos que ganó y que perdió}, `roles.deleted` {nombre, permisos} | Espacio |
| Espacios | `space.created` (incluye la siembra de valores por defecto), `.suspended` y `.reactivated` (fase 2), `space.renamed`, `space.default_changed`, `.deleted` {miembros y casos que tenía} y `.purged` (fase 3; esta última solo global, porque el espacio ya no existe), `space.import_started`, `.import_completed`, `.import_failed`, `space.exported` (con lo que incluyó el paquete) | Global, con una copia en el espacio mientras exista |
| Catálogos | `catalog.company`, `catalog.assignee`, `catalog.supportType` y `catalog.module`, cada uno con `.created`, `.updated` (antes y después; renombrar una empresa registra también cuántos casos se reindexaron) y `.deleted`. Los de un responsable dicen además su usuario, `userId` y `userName` (después de la fase 8) | Espacio |
| Configuración | `config.sla.updated`, `config.reminders.updated`, `config.branding.logo_changed`, `config.branding.logo_removed` (solo versiones), `config.ai.updated` (proveedor, modelo, baseUrl, activo, clave puesta, quitada o sin cambio; la desactivación implícita del proveedor anterior) | Espacio |
| Datos | `import.completed` {archivo, filas, creadas, rechazadas, duplicadas, nombres de catálogo creados} (solo importaciones reales, dentro de su transacción); `export.cases` {formato, filtros, cantidad}; `export.dashboard_report` {formato, período, archivados, cantidad} (después de generar el archivo) | Espacio |
| Casos | `ticket.deleted` {código} (default de Q3: `DELETE /tickets/:id` se audita porque su TicketHistory se borra en cascada) | Espacio |
| Sistema | `seed.superadmin_restored`, `seed.assistant_reset` (actor `system`) | Global |
| Sin auditar | Respuestas 429, lecturas, importaciones en dryRun, la plantilla de importación, preferencias, `/ai/models`, `/ai/test` y SSE | – |

---

## 6. Migración

### 6.1 Migración automática (de v1 a "Espacio 1")

La fase 1 trae cinco migraciones escritas a mano, después de `20261118090000_ticket_assignees`, que llegan en 1B a 1F. La fase 3 agrega `User.mustChangePassword`, la 5 la tabla `Alert`, la 6 `SpaceStatus.IMPORTING`, y la 8 pasa a UTC la fecha del Espacio 1. Después de la fase 8 llegan dos más: `20261217100000_assignee_user`, el usuario de un responsable (`Assignee.userId`, nulo en todas las filas que había), y `20261217110000_notices`, la tabla `Notice` de los avisos de asignación (10.10). Las dos terminan con `ANALYZE`. Quien instala por su cuenta las recibe todas juntas en v2.0.0; los estados intermedios solo existen en bases de `develop`. Cada archivo corre como una transacción implícita (sin `CONCURRENTLY`) y ninguno crea roles ni GRANTs.

1. **`*_spaces` (1B).**
   - `CREATE TYPE "SpaceStatus"` y las tablas `Space` e `InstanceSetting`.
   - Inserta Espacio 1 con `lastTicketNumber = NULL` (modo por id) e `InstanceSetting.defaultSpaceId = 1`, y luego hace `setval` del serial de Space.
   - Para cada tabla de inquilino: `ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1` (solo metadatos en PG11+) y la FK RESTRICT a `Space`.
   - `Ticket.number`: agrega la columna, `UPDATE … SET "number" = "id"`, NOT NULL e índice único.
   - Hace DROP y ADD de las PKs de Setting, SlaPolicy, AiProviderConfig y UserPreference, y DROP y CREATE de los 4 únicos de catálogos (con NULLS NOT DISTINCT en módulos) y de los 6 índices de Ticket. Los nombres siguen la convención de Prisma (por ejemplo `Company_spaceId_sortKey_key`).
   - Agrega los únicos `(id, spaceId)` y reemplaza las FKs simples por FKs compuestas, con los nombres de Prisma (`<Tabla>_<x>Id_spaceId_fkey`): Ticket a Company y a SystemModule; las hijas a Ticket; TicketAssignee a Assignee; TicketSupportType a SupportType; y el padre de SystemModule. `moduleId` y `parentId` quedan con Restrict. Crea los triggers que impiden cambiar `spaceId` (sección 3.7).
   - `Space.logoHash` se completa al arrancar (BrandingService), no en SQL.
2. **`*_space_guc_defaults` (1C).** `ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer` en cada tabla de inquilino. El SQL puede quedar en esta forma legible; el esquema copia el texto canónico de la sección 2 (S3).
3. **`*_roles_memberships` (1D).**
   - Crea `Permission` (11 literales) y `SystemRole`, y renombra `"Role"` a `"LegacyRole"`.
   - Crea `SpaceRole` y `Membership`, e inserta Administrador y Agente para el espacio 1. Su `spaceId` nace con el default del GUC de 1C (el esquema lleva el mismo texto canónico, sección 2) y con el trigger que impide cambiarlo (3.7).
   - `INSERT INTO "Membership" SELECT u.id, 1, r.id … JOIN … ON r."systemKey"::text = u."role"::text`. Los dos lados se convierten a `text`, porque `"SystemRole" = text` no tiene operador y la migración fallaría con P3009. Incluye a los usuarios inactivos (membresía `active=false`) y al usuario del MCP.
   - Agrega `User.isSuperadmin` e `User.isAssistant` (default false; el seed los fija desde el `.env`, porque la migración no lee variables). Elimina `User.role` y `LegacyRole`. Crea el trigger de roles de sistema.
   - No sube `tokenVersion`: las sesiones abiertas siguen funcionando.
4. **`*_audit_log` (1E).** La tabla, los índices, `audit_log_immutable()`, los triggers `BEFORE UPDATE OR DELETE FOR EACH ROW` y `BEFORE TRUNCATE FOR EACH STATEMENT` con `ENABLE ALWAYS`, y `audit_insert_global(...)` SECURITY DEFINER.
5. **`*_row_level_security` (1F).** Las funciones, las políticas, el trigger de banderas de User y `app_user_other_spaces` (sección 3.5).

**Código que corre al arrancar, después de las migraciones:**
- **Entrypoint y `ensureDbRoles()`** (sección 3.6).
- **`seedSuperadmin`** (el `seedAdmin` de la v1, `seed.service.ts:100-123`, con `WORKING_SUPERADMIN` en lugar de `WORKING_ADMIN`). Nunca da por hecho el id 1 y nunca tumba el arranque.
  - **Instalación nueva** (sin usuarios; la migración `*_spaces` ya insertó Espacio 1 como espacio por defecto): crea `ADMIN_USERNAME` como superadmin y Administrador de Espacio 1 (Q1).
  - **Ningún superadmin puede entrar** (siempre en la primera actualización, porque la migración no marca a nadie; después, si se perdió el acceso): hace lo mismo que el `seedAdmin` de la v1, según el estado de `ADMIN_USERNAME`:

    | Estado de `ADMIN_USERNAME` | Qué hace el seed |
    |---|---|
    | No existe | Lo crea con `ADMIN_PASSWORD` como superadmin y Administrador del espacio por defecto |
    | Es un Administrador activo, con contraseña, del espacio por defecto | Lo marca superadmin, sin cerrar sus sesiones |
    | Otro estado (desactivado, agente o sin contraseña) y el espacio por defecto **todavía tiene** un Administrador activo | No lo toca: nunca reactiva una cuenta que un administrador cerró. Registra un aviso: la instalación sigue igual para el equipo, pero queda sin superadmin hasta que el operador ponga en `ADMIN_USERNAME` un Administrador activo y reinicie |
    | Otro estado y **no queda** ningún Administrador activo | Como la v1 (`seed.service.ts:101-116`): lo marca superadmin y lo reactiva conservando su contraseña (si no tiene, toma `ADMIN_PASSWORD`), con su membresía del espacio por defecto activa como Administrador, y aplica `END_SESSIONS` |

  - Cada vez que marca a alguien superadmin audita `seed.superadmin_restored`. (Fase 5: con `inUse` si no es el primer arranque con alguien que administre, y entonces es también una alerta, 10.9. Mientras no hay superadmin, un administrador puede tomar la cuenta de `ADMIN_USERNAME`, y el arranque siguiente la marca.)
  - `ADMIN_PASSWORD` solo hace falta para crear el usuario o darle una contraseña. Si falta en esos casos, registra un aviso y no toca nada, como la v1. Marcar superadmin a un Administrador activo con contraseña no la necesita.
  - Solo adopta un usuario existente si ya es superadmin o si todas sus membresías son del espacio por defecto; en otro caso registra un error y no lo toca.
  - La sección "Actualizar" del README lo explica.
- **`seedAssistantUser`.**
  - Adopta `MCP_USERNAME` solo si ya es `isAssistant` o si no tiene membresías fuera del espacio por defecto. En otro caso registra un error y no lo toca.
  - (Fase 3: lo que los dos puntos siguientes dicen del espacio por defecto vale para el espacio donde el asistente ya está, `assistantSpace` en `seed.service.ts`, o donde está el de un `MCP_USERNAME` anterior. Solo si no hay ninguno de los dos es el predeterminado. La marca se le quita solo a ese anterior, que el arranque anota en `InstanceSetting` como `envAssistantId`, o a uno que ya no puede entrar: si el espacio tiene uno creado en la consola, no toca a ninguno de los dos y lo avisa en el log.)
  - Fija `isAssistant` y toma la contraseña del `.env`. Si otro usuario del espacio por defecto estaba marcado, de un `MCP_USERNAME` anterior, le quita la marca.
  - En cada arranque fija en Agente su membresía del espacio por defecto: la crea si falta y, si alguien le cambió el rol, lo devuelve a Agente con `END_SESSIONS` y audita `seed.assistant_reset`, como hace la v1 (`seed.service.ts:70-93`). Nunca lo hace superadmin; si lo era, audita además `superadmin.revoked` (fase 5), que es una alerta.
  - Si no hay espacio por defecto, avisa y sigue.
- **El mover de adjuntos** reubica los archivos planos en `UPLOAD_DIR/<defaultSpaceId>/`.
- **`SpaceProvisioner`** recorre los espacios existentes con `withSpace` y completa las filas de SLA y, desde 1D, los roles de sistema que falten. Los 19 módulos de `seed.service.ts:12-32` se siembran en el espacio por defecto solo en el caso Instalación nueva del seed (sin usuarios al arrancar), como en la v1 (`seed.service.ts:65-67`); ningún otro arranque siembra módulos, y los espacios creados desde la consola siguen Q10. Tolera que no haya ningún espacio.

**Invariantes** (`e2e/scripts/upgrade-invariants.sql` y `tests/upgrade/*.spec.ts`). Los comprueba cada pasada de la suite `upgrade`. La última, en local, el 2026-12-16, en verde con el respaldo tal cual y con las variantes `env-admin-inactive`, `env-admin-agent`, `no-active-admin` y `many-cases`:
- [x] Hay exactamente un Space activo, `espacio-1`. Es el espacio por defecto, está en modo por id, y no hay `spaceId` NULL en ninguna tabla.
- [x] Los conteos por tabla no cambian.
- [x] `number = id`, así que los códigos SOP son idénticos. El caso siguiente recibe `SOP-(último valor de la secuencia + 1)`.
- [x] Cada usuario tiene una Membership: ADMIN pasa a Administrador y AGENT a Agente. Los inactivos siguen inactivos.
- [x] Un admin del `.env` que en la v1 estaba desactivado o era agente sigue igual si queda otro Administrador activo (no hay superadmin y el log lo avisa). Si no queda ninguno, pasa a superadmin, activo, con su contraseña, como Administrador del espacio por defecto, con sus sesiones terminadas y la fila `seed.superadmin_restored`. (La fila, en `tests/upgrade/database-rules.spec.ts`: `how` dice si lo marcó o lo recuperó, y no hay ninguna cuando no lo toca.)
- [x] Sin `ADMIN_PASSWORD`, un admin del `.env` que era un ADMIN activo con contraseña igual pasa a superadmin. (`seed.service.spec.ts`: la suite `upgrade` siempre la tiene.)
- [x] El admin del `.env`, si era un ADMIN activo, es superadmin y entra directo, sin selector ni banner. El usuario del MCP es Agente.
- [x] Se conservan el SLA, los recordatorios, los módulos (con NULLS NOT DISTINCT), las preferencias, el logo (con `logoHash` completado) y la configuración de IA. La clave de IA se descifra con el mismo `APP_SECRET`.
- [x] Los adjuntos viejos se descargan con los mismos bytes.
- [x] RLS está habilitado y forzado, con políticas en cada tabla de inquilino y en User. Los triggers de AuditLog existen con `ENABLE ALWAYS`. (No dependen de los datos de la instalación: los comprueban `rls.db-spec.ts` y `audit.db-spec.ts` sobre las mismas migraciones, y `tests/upgrade/database-rules.spec.ts` en la base actualizada, por lo que deja leer y cambiar.)
- [x] `_prisma_migrations` no tiene filas fallidas, y reiniciar no cambia nada.

### 6.2 Importar otra instalación (fase 6)

**Entradas (Q9).** La consola acepta dos entradas: un paquete de espacio v2 y el respaldo de una instalación v1 (`.dump` más `adjuntos/`), que el importador convierte por su cuenta. El importador lee el `.dump` (formato custom, `backup/backup.sh:27`) con `pg_restore --data-only --file=-` (la imagen del api agrega `postgresql17-client`; hoy solo instala openssl, `api/Dockerfile:27-31`) y convierte los bloques COPY de las tablas v1 en filas del espacio nuevo, sin restaurarlo en otra base: `support_app` no tiene CREATEDB y el proceso no tiene la URL del dueño (3.6).

**El paquete de espacio** es un ZIP64 con:
- `manifest.json`: versión del formato y de la app, última migración, espacio de origen, contador, conteos por tabla, sha256 por archivo y qué datos sensibles incluye.
- `data/*.jsonl`, un archivo por tabla.
- `attachments/<storedName>`.
- `attachments.jsonl`, con el nombre, el tamaño y el sha256 de cada adjunto. (El plan los ponía en el manifiesto, que se lee entero en memoria: con cientos de miles, o con uno hecho para eso, agotaba la del API. Ahora el manifiesto solo lleva el sha256 de esta lista, y su límite es de 1 MB.)

**Origen del paquete.** Lo genera un exportador v2, desde la consola o por CLI. Un origen v1 no necesita paquete: la consola importa su respaldo directamente. Restaurarlo en una pila desechable (`e2e/scripts/stack.mjs upgrade --dump …` o los pasos de Docker documentados), migrarlo a Espacio 1 al arrancar la v2 y exportarlo queda solo como procedimiento de respaldo.

**Archivos grandes** (por encima de los 151 MB y 180 s de nginx): también desde la consola, con una subida por partes reanudable o eligiendo un archivo ya copiado a una carpeta del servidor. La CLI es una alternativa, no la única vía.

**El importador:**
- Crea el espacio en estado IMPORTING, invisible para sus miembros mientras dura la importación.
- Inserta por lotes bajo `withSpace(nuevoId)`, una transacción por lote, y remapea cada id con tablas de viejo a nuevo, porque los ids SERIAL son globales.
- Conserva `number` (los códigos SOP de origen) y deja el espacio en modo contador con el contador de origen.
- **Usuarios.**
  - Fuerza `isSuperadmin=false`, ignora `tokenVersion` y `active` del paquete, y crea membresías solo en el espacio nuevo.
  - Marca `isAssistant` solo en el asistente que crea para el espacio nuevo, al que se mapea el usuario MCP de origen.
  - Las colisiones de nombre de usuario se resuelven con un mapeo explícito en la vista previa, nunca por fusión automática.
  - (Después de la fase 8.) El usuario de un responsable (`Assignee.userId`) es una columna que nombra un `User`, y `RowMapper` le da la cuenta que la vista previa eligió para ese usuario (la nueva, o la de "Vincular a"), como a los autores. Todo usuario enlazado era miembro en el origen, así que viaja en el paquete y tiene una membresía en el espacio nuevo, que es lo que pide la FK. Si no la tiene, lo que solo trae un paquete hecho a mano, el importador deja el enlace en nulo (`memberLinks`, en `space-importer.ts`) y el responsable llega sin usuario. Lo mismo pasa con el enlace al usuario que es el asistente del espacio nuevo, aunque tenga membresía: el asistente no atiende casos, y el API rechaza ese enlace (`ASSISTANT_REFUSED`). Llega así si en la vista previa se elige como asistente (`assistantSourceId`) a un miembro común del origen, o en un paquete hecho a mano que enlaza al asistente que tenía. `inspect` comprueba que ese usuario esté en el paquete y que no sea el de dos responsables (`unique`). Un paquete anterior, sin la columna, la lee nula (`fallback`), como un respaldo v1. `PACKAGE_MIGRATION` pasa a `20261217110000_notices` y `PACKAGE_VERSION` sigue en 1: `e2e/fixtures/v2/espacio-1.zip` no se vuelve a hacer, porque prueba que los paquetes anteriores se siguen importando. Una instalación de desarrollo anterior a estas migraciones rechaza los paquetes nuevos y pide actualizarla. Los avisos de asignación no viajan (`NOT_IN_PACKAGE`, 10.10).
- **Contraseñas.** Por defecto, el paquete no las incluye, y las de un respaldo v1 se descartan: los usuarios importados quedan sin contraseña y con `mustChangePassword`. Incluirlas solo es posible en un paquete cifrado con frase de paso (Q9). Solo van las de quienes están en el espacio: la de un superadministrador, la de quien salió de él y la de quien solo es autor de algo no viajan, porque con ellas quien recibe el paquete podría probar a entrar en las demás instalaciones de esas personas. Un paquete sin cifrar con contraseñas se rechaza: cualquiera lo puede escribir.
- **Claves de IA.** Nunca se exportan: `apiKeyEnc` se excluye (y se descarta la de un respaldo v1), y el proveedor se importa inactivo, con aviso.
- **Adjuntos.**
  - El `storedName` se **regenera siempre** (UUID nuevo) y se mapea por id de adjunto.
  - Del ZIP solo se extraen las entradas cuyo nombre coincide exactamente con uno esperado por el manifiesto: sin `..`, sin rutas absolutas y sin symlinks.
  - Se verifica el sha256 y se escribe con la validación de `spaceUploadDir`.
- No copia la auditoría de origen.
- Audita el inicio, el fin y el fallo, con lo que se incluyó. Ante un fallo, purga el espacio nuevo y su carpeta; el estado IMPORTING le permite al trigger de SpaceRole aceptar el borrado.

**Hecho en la fase 6** (`src/spaces/package`, `export` e `import`, las rutas de la consola en `src/admin`, y la CLI):
- El formato está en un solo archivo, `package-format.ts`: tablas, columnas con su tipo, versiones y límites. Una prueba falla con una tabla o una columna del esquema que nadie haya decidido si viaja, y con una migración más nueva que la del paquete.
- El paquete se escribe primero en un archivo, dentro de una transacción `REPEATABLE READ`, y se descarga después: la transacción no espera a una conexión lenta. Los adjuntos van sin comprimir otra vez. Un paquete listo se borra después de una hora.
- El cifrado es propio y pequeño (`package-cipher.ts`): scrypt (N = 2^17, r = 8, p = 1, escritos en la cabecera) y AES-256-GCM en trozos de 64 KiB, con su número y la marca del último en el nonce, y la cabecera autenticada en cada uno. Un archivo cortado, reordenado o con la cabecera cambiada se rechaza.
- Los dos orígenes llegan al importador como el mismo flujo de filas. Antes de preguntar nada se lee todo: hashes, tamaños, tipos, que cada fila nombrada exista, que quepa en su columna, que ninguna clave única se repita, que el último número deje lugar para más casos, y los roles propios, con las reglas de `RolesService`. De un respaldo v1, también que estén todas sus tablas: uno hecho a mano con solo algunas llegaría sin historial o sin observaciones, y nada lo diría. Hay un tope de filas para lo que se muestra o se escribe de a una (5 000 usuarios, 1 000 roles, 50 000 empresas, 5 000 módulos, tipos o responsables, 100 000 preferencias). Las filas de un respaldo v1 se escriben en la carpeta de trabajo, porque `pg_restore` las da en el orden del dump.
- **Desde la consola.** Un archivo sube en partes de 8 MB (`PUT /admin/imports/uploads/:id/parts/:n`), que nginx deja pasar en una `location` aparte (9 MB), hasta 20 GB y 3 subidas a la vez. El navegador recuerda cuál era: con el mismo archivo, envía solo las partes que faltan, también después de cerrar la página. Con la primera parte, el API ya dice si el archivo es de los que se importan. Uno más grande se elige de la carpeta `importar/` (`IMPORT_DIR`), montada en modo lectura. La importación y la exportación siguen en el servidor aunque se cierre la pantalla, que pregunta cómo van.
- De un respaldo v1 solo se acepta el de la última migración de la 1.0.0. Uno anterior responde que se actualice primero, y uno de la v2, que se exporte el espacio desde su consola.
- **Los adjuntos incompletos se dicen.** La v1 guarda el tamaño de cada adjunto y ningún hash, así que se compara lo que pesa cada archivo con lo que dice su fila. Los que no coinciden llegan como están, y su fila dice lo que pesan: la vista previa, el resultado, la CLI y la auditoría (`damagedFiles`) dicen cuántos son, y la persona decide. De un `.zip` se comprueba además el CRC de cada parte: uno dañado se rechaza.
- **Un archivo alterado no tumba el API.** Cada línea tiene el límite de la fila más larga de su tabla (70 KB para una empresa, 6 MB para el logo), y se cuentan sus valores antes de interpretarla: dos filas de 16 MB hechas de objetos vacíos, en un paquete de 32 MB, agotaban la memoria. Ningún texto pasa de 20 000 caracteres (el logo, de 1 000 000), cuatro veces lo que acepta la aplicación, y un lote termina también cuando sus textos suman 8 millones: con lotes contados solo por filas, 480 casos de 300 KB en un paquete de 1,6 MB agotaban su memoria. Con los textos más largos que pasan (6 000 casos y 6 000 observaciones, 600 MB en un paquete de 7 MB), importar llega a 315 MB, y volver a exportar ese espacio, a 616 MB, de los 1 536. Las horas del SLA y los recordatorios que la aplicación no podría guardar no se toman, y queda el valor inicial: con ellos, las listas de casos del espacio nuevo respondían 500. Y se rechazan los valores con los que un caso no podría seguir: más minutos de los que se pueden sumar, una hora que no existe, o un caso registrado después del año 2999, cuyo plazo no se podría escribir. Las fechas mal escritas que la aplicación sí acepta, como el año 1026 o el 9026 en una hoja de cálculo, pasan.
- Un solo espacio se importa a la vez en la instalación. Los usuarios entran con su cuenta activa, porque la cuenta es de la instalación; quien no podía entrar en el origen queda con la membresía inactiva. Quien solo aparece como autor gana una membresía inactiva, para que el espacio lo siga viendo.
- Una nota en `InstanceSetting` (`spaceImport:<id>`) dice qué deshacer si el proceso se corta: las cuentas que creó, además del espacio. Una importación de la consola la deshace el arranque siguiente; una de la CLI, cuando lleva 10 minutos sin dar señales: la siguiente importación, de la consola o de la CLI, o el API, que la busca cada 5 minutos. Mientras tanto, otra recibe un 409 que dice cuánto falta.
- El sitio en el disco se comprueba antes de escribir y mientras se escribe: el `.dump` de un `.zip` de la v1, sus filas (cada 32 MB) y los adjuntos. Con menos de la reserva, `pg_restore` se detiene y no queda nada. También se detiene si pasa 60 segundos sin dar datos: con un byte dañado en el respaldo puede releer lo mismo sin terminar nunca, y solo lo cortaba el límite de 30 minutos. Para leer la versión tiene 2 minutos.
- Medido en un contenedor, con 50 000 casos, 100 000 observaciones, 200 000 filas de historial y 1 000 adjuntos (2 GB): exportar, 20 s; importar, 59 s; en los dos, menos de 240 MB de memoria. Por la consola, con un paquete cifrado de 323 MB que se sube, el API llega a 276 MB, de los 1 536 de su límite.
- La imagen del API con `postgresql17-client` pesa 8 MB más (706 MB, y 161 MB comprimida). Trivy no encuentra en ella nada alto ni crítico con corrección.

### 6.3 Respaldo, restauración y reversión

- **No hay down-migrations.** Revertir es restaurar el respaldo previo a la actualización (base y adjuntos) y hacer `git checkout v1.0.0`. Lo creado después de actualizar se pierde.
- **Antes de revertir, exportar el AuditLog** a CSV. El `DROP SCHEMA` del procedimiento lo borra. (Hecho en 1E: el README lo pide en las dos formas de restaurar y da el comando en "Auditoría".)
- **Si una migración falla**, Prisma reporta P3009 y el API no arranca. Quien administra la instalación restaura el respaldo, **no** corre `prisma migrate resolve` y reporta el problema con logs que no contengan datos de clientes.
- **Una restauración afecta a toda la instancia**, a todos los espacios. Está **prohibido** restaurar un dump v1 sobre una instancia con más de un espacio: el arranque lo detecta (sección 3.8) y se niega a seguir. Como respaldo por espacio se recomienda el paquete de la fase 6.
- **Día de la actualización.**
  - `docker compose stop backup` antes de actualizar, y volver a encenderlo cuando el api esté healthy. Si no, el respaldo al arrancar toma ACCESS SHARE y bloquea los ALTER de la migración.
  - Además, `backup.sh` espera a `http://api:3000/api/health` antes de su primer respaldo.
  - Las imágenes se preparan como en el "Actualizar" del README desde la fase 0: `docker compose pull db` y `docker compose build --pull --no-cache`. El arranque nombra sus servicios, `docker compose up -d db api web`, porque un `docker compose up -d` a secas encendería también el respaldo; ese `up` espera al api healthy, porque `web` depende de él. Después, `docker compose up -d` enciende el respaldo con su imagen nueva (`docker compose start backup` usaría el contenedor viejo).
  - Las copias planas de `backups/adjuntos/` pasan a `adjuntos/1/` con hardlinks (`cp -l`, en el mismo sistema de archivos), sin duplicar disco y sin romper la reversión.
- En la fase 0, el dueño etiqueta el `main` actual como `v1.0.0`, el ancla de reversión, y publica el tag (Q14): sin él en GitHub, una instalación clonada de ahí no encuentra `v1.0.0`.

### 6.4 Prueba contra una copia de una base real

- **CI.** Desde la fase 0, la suite e2e `upgrade` restaura `e2e/fixtures/v1` (datos inventados, generados desde el tag v1.0.0) en cada PR y comprueba los invariantes.
- **Duración, desde 1B.** La fase 0 no la mide: no trae migraciones nuevas. La mide 1B, la primera migración que reescribe `Ticket`, con una variante sintética grande:
  - genera con `generate_series` miles de casos, notas, historial y responsables sobre el dump v1, antes de arrancar el API;
  - corre en el job e2e `upgrade`, como una pasada propia de la suite (1B dice qué cambia en ella y en el fixture);
  - la actualización tiene que caber en el presupuesto del healthcheck del api: `start_period` de 120 s más 6×5 s (healthcheck del servicio `api` en `docker-compose.yml`). `e2e/scripts/stack.mjs` ya falla desde la fase 0 si no cabe: levanta `api` y `web` con `docker compose up -d` (`upgrade` de `stack.mjs`), y `web` espera al api healthy (`depends_on` del servicio `web` en `docker-compose.yml`), así que hacia los 150 s Compose termina con error ("dependency failed to start") y el script se detiene con "El API no arrancó sobre la base restaurada". Si cabe, informa la duración. 1B solo agrega, si se quiere, un mensaje que diga que se pasó del presupuesto, o un margen.
- **Compuerta de publicación (solo local).**
  1. Correr `e2e/scripts/stack.mjs upgrade --dump <copia> --uploads <dir> --app-secret-file <archivo> --admin-username <usuario>`, con el `ADMIN_USERNAME` de esa instalación: desde 1D, el arranque busca ahí al superadmin, y sin la opción buscaría `admin` y lo crearía en la copia si no existe. El archivo, la copia y sus adjuntos van fuera del repo; si alguno queda dentro en una ruta que `.gitignore` no excluye (solo excluye `.app-secret*` y las carpetas de una instalación: `backups/`, `importar/`, `descifrado/` y `paquete/`), el script se niega a empezar (fase 0). Sin el archivo no se puede probar el descifrado de las claves de IA.
  2. Correr el SQL de invariantes.
  3. Comparar los códigos SOP antes y después.
  4. Comparar el descifrado de la configuración de IA antes y después.
  5. Medir la duración frente al healthcheck (healthcheck del servicio `api` en `docker-compose.yml`: `start_period 120s` más 6×5 s). Si no cabe, `stack.mjs` ya falla (arriba); si cabe con poco margen, se sube `start_period` (fase 8).
  6. Borrar la copia.
- Sin trazas ni capturas de Playwright. Nada de la copia entra nunca al repo ni a los artefactos de CI.

---

## 7. Ramas y publicación

**Flujo:**
- `develop` es la rama de integración y todo PR de desarrollo apunta a ella. `main` solo recibe publicaciones y hotfixes; los hotfixes salen de `main`, se fusionan en `main` y luego en `develop`.
- La CI corre en push y en PR de ambas ramas (`ci.yml:1-10`, que cambia en el mismo commit que este documento). `README.md` ("Pruebas") decía solo "a `main`": la fase 0 lo cambia a "a `main` o a `develop`".
- Checks obligatorios en ambas ramas, que el dueño configuró en GitHub: los siete jobs de `ci.yml` (api, web, mcp, e2e main, fresh y upgrade, y dependencias e imágenes). El plan dejaba fuera el último, que un aviso publicado ese día puede poner en rojo sin un cambio en el código: mientras siga así, hay que corregirlo antes de fusionar cualquier otra cosa.
- Cada PR de fase actualiza en el mismo PR la documentación que toca y agrega una línea al `CHANGELOG.md` bajo "Sin publicar" (el archivo lo crea la fase 0). Desde la fase 0 la regla está en `CONTRIBUTING.md`, "Enviar cambios", para todo PR; antes solo se exigía para el MCP, en "Asistentes".

**Checklist de publicación de v2.0.0** (el de cualquier versión está en `CONTRIBUTING.md`, "Publicar una versión"). Al 2026-12-17:
1. [ ] El HEAD de `develop` está en verde, con las suites fresh y upgrade. **Falta**, del dueño: el pull request de `multitenant` a `develop` y su CI. En local, el 2026-12-16, en verde: `chromium` (147 pruebas), `fresh` (20) con `entrypoint-check`, y `upgrade` (19) con el respaldo tal cual, `backup-check` y sus cuatro variantes; y los siete jobs de `ci.yml` en una imitación del runner de GitHub (fase 8, «Hecho»).
2. [x] Tag anotado `v1.0.0` sobre el `main` anterior, publicado en GitHub. (`git ls-remote origin` lo da sobre `984d0b6`.)
3. [x] La prueba con copia real de 6.4 pasa y su tiempo cabe en el healthcheck. El 2026-12-17, con la copia de una instalación en uso, la actualización tardó 7 s de los 150 s que hay: los invariantes y los códigos de los casos quedaron iguales, los adjuntos con los mismos bytes, y las sesiones abiertas siguieron abiertas. Se hizo sin el `APP_SECRET` de esa instalación, así que no probó el descifrado de su clave de IA (lo prueba el fixture). Con datos inventados, una v1.0.0 con 100 000 casos se actualizó en 4,3 s, de los 150 s que hay.
4. [x] La sección "Sin publicar" del CHANGELOG pasó a 2.0.0; `api`, `web` y `mcp` están en 2.0.0; el README tiene "Actualizar a la versión 2.0"; las capturas se hicieron de nuevo.
5. [ ] PR de `develop` a `main` con CI en verde y el OK del dueño, fusionado con **merge commit** (no squash, para que los merges de hotfix queden limpios).
6. [ ] `git tag -a v2.0.0` sobre ese commit de `main`, push del tag y GitHub Release con la sección del CHANGELOG y las notas de actualización.
7. [ ] Fusionar `main` de vuelta en `develop`.

**Hotfixes:** salen de `main`, se etiquetan `v2.0.x` y se fusionan en `develop`.

---

## 8. Fases

### Resumen

| # | Fase | Depende de | Tamaño |
|---|---|---|---|
| 0 | Rama, CI, arnés de pruebas, spikes, revisión de dependencias, lint contra SQL crudo | – | M |
| 1A | Roles de base de datos, entrypoint, permisos, tiempos límite de PostgreSQL | 0 | M |
| 1B | Space e InstanceSetting, `spaceId`, claves compuestas, numeración, códigos en el MCP | 1A | L |
| 1C | Contexto del inquilino, extensión de Prisma, transacciones, rutas públicas y multipart | 1B | L |
| 1D | Roles, membresías, permisos 1:1 y protección de cuentas globales | 1C | L |
| 1E | AuditLog (escritura) | 1C (1D para el rol del actor) | M |
| 1F | Row-Level Security, incluida User | 1C, 1D, 1E | M |
| 2 | Sesión multiespacio con cookie `HttpOnly`, selector, filtro SSE, API mínima de espacios, SSRF, guarda del MCP v1, contraseñas, límites de nginx | 1F | L |
| 3 | Consola de superadmin (ciclo de vida, usuarios globales, espacio por defecto, asistentes, AAD) | 2 | L |
| 4 | Permisos por campo, roles personalizados, UI por permisos | 2 (3 para membresías) | L |
| 5 | Visor de auditoría y alertas | 1E, 3 (en paralelo con 4) | S/M |
| 6 | Paquete de exportación e importación de instalaciones | 3 | L |
| 7 | MCP por espacio | 2, 3 (en paralelo con 4 a 6) | M |
| 8 | Documentación, endurecimiento, respaldos cifrados, publicación v2.0.0 | todas | M |

### Por qué este orden

El orden busca tres cosas: que la base quede aislada antes de que cambie algo visible, que todo lo que podría filtrar datos entre espacios llegue antes de que pueda existir un segundo espacio, y que las pruebas de actualización existan antes del primer cambio de esquema.

1. **La numeración y los consumidores de códigos van en 1B.** El modo por id mantiene `id = number` mientras haya un solo espacio, así que un MCP v1 no puede tocar el caso equivocado. `findCase` y `GET /tickets/by-code/:code` llegan en el mismo PR. La guarda que rechaza al MCP v1 se activa en la fase 2, junto con el modo contador.
2. **Los permisos por ruta van en 1D.** Quitar `User.role` obliga a reescribir `RolesGuard`. En la misma fase entra la protección de las cuentas globales (Q5, decidido el 2026-12-15 con su default): el superadmin y los usuarios de varios espacios no pueden ser editados desde un espacio. Los controles por campo y la interfaz de roles quedan en la fase 4.
3. **La resolución del espacio en rutas públicas y en multipart va en 1C**, junto con la extensión. Sin ella, `/branding` falla en cuanto se activa el contexto obligatorio.
4. **Todo lo que filtra datos en cuanto existe un segundo espacio cae en la fase 2 o antes:**
   - el filtro y el cierre de SSE;
   - la cookie de sesión `HttpOnly` y `X-Space` por pestaña (10.2);
   - el logo por hash y las cachés por espacio;
   - `GET /users` con `{id,name}` y `createdByName` en la lista;
   - el control de SSRF de la IA (Q12);
   - la guarda del MCP v1;
   - el bloqueo de login por (usuario, IP);
   - la detección de restauraciones equivocadas.
5. **El arnés de actualización va en la fase 0**, para que el primer PR de migración se pruebe desde el día uno.
6. **El visor de auditoría (5) y el MCP por espacio (7) son independientes** y pueden correr en paralelo con la fase 4.

---

### Fase 0: rama, CI, arnés de pruebas y spikes (M)

**Objetivo.** Que `develop` sea la rama de integración, protegida por la CI, con el arnés de base de datos, el fixture de actualización y los spikes listos antes de cualquier cambio de esquema.

**Alcance**

- **CI y ramas**
  - El dueño etiqueta el `main` actual como `v1.0.0` (tag anotado), antes de generar el fixture: lo necesitan la reversión y el fixture (Q14). Al publicar la fase 0 empuja el tag y `develop` (`git push origin v1.0.0 develop`; el push de una rama no lleva los tags). Sin el tag en GitHub, otro clon no regenera el fixture (`npm run fixture:v1` se detiene), la reversión de 6.3 no encuentra `v1.0.0` y los enlaces del final de `CHANGELOG.md` no abren.
  - Los cambios de `.github/workflows/ci.yml` (líneas 1-3, 8 y 10) y `CONTRIBUTING.md` ("Ramas y versiones") ya entran con este documento. Se edita `README.md:341` ("a `main` o a `develop`").
  - Crear `CHANGELOG.md` con una sección "Sin publicar", donde cada fase agrega sus líneas.
  - Agregar `workflow_dispatch`; sin `paths-ignore`.
  - Agregar el servicio `postgres-test` (puerto 5433, base `support_test`) junto al servicio `postgres` (base `shadow`, ci.yml:30-44), que `migrate diff` borra.
  - Job api: después de `npm test` (ci.yml:59), correr `npx prisma migrate deploy` y `npm run test:db`, con `DATABASE_URL` y `DIRECT_DATABASE_URL`.
  - Job e2e (ci.yml:118-155): matriz `suite: [main, fresh, upgrade]`, `fail-fast: false`, `E2E_PROJECT=support-e2e-${suite}` y artefacto `playwright-report-${suite}` (`upload-artifact@v7` rechaza nombres duplicados).
- **API**
  - `api/package.json`: `"test:db": "jest --testRegex \".*\\.db-spec\\.ts$\" --runInBand"`, con comillas dobles escapadas: npm corre los scripts con `cmd` en Windows, que no entiende las simples. `npm test` sigue sin necesitar base de datos.
  - Primer `*.db-spec.ts`: las migraciones se aplican sobre una base vacía y sobre el fixture v1; sobre el fixture, lo que lee `e2e/scripts/upgrade-invariants.sql` no cambia, salvo `migrations`.
  - Fijar `prisma` y `@prisma/client` en `~6.19.3`. Prisma 7 saca `directUrl` del esquema; se revisa después de la v2.
- **E2E**
  - **Fixture** `e2e/fixtures/v1/`: `soporte-v1.dump` (formato custom), `adjuntos/` y `fixture.json` (APP_SECRET de prueba, admin, conteos esperados). Lo genera `npm run fixture:v1` desde el tag `v1.0.0`, solo con datos inventados. Debe contener:
    - casos con huecos en la numeración, con el último caso borrado;
    - usuarios ADMIN, AGENT e inactivos, el usuario del MCP, y el admin del `.env` desactivado en una variante;
    - entradas de catálogo inactivas, y submódulos con el mismo nombre bajo padres distintos;
    - SLA y recordatorios modificados, preferencias, un logo y una configuración de IA cifrada;
    - notas, historial, un temporizador en marcha, varios responsables y tipos, y adjuntos.
  - **`e2e/scripts/stack.mjs`** gana tres comandos, además de `up`, `down` y `logs` (stack.mjs:208-211):
    - `upgrade`, con los parámetros `--dump`, `--uploads` y `--app-secret-file`: restaura el dump, guarda un snapshot en `.upgrade-<p>.json`, copia los adjuntos con `chown node` y levanta `api` y `web`. Se niega a empezar si el archivo de `--app-secret-file`, o el dump y los adjuntos de una copia real (un dump sin `fixture.json` al lado), están dentro del repositorio en una ruta que `.gitignore` no excluye (`git check-ignore`);
    - `psql`;
    - `backup-check`.

    Los archivos `.stack.<p>.env`, `.auth-<p>` y `.upgrade-<p>.json` llevan sufijo por proyecto (stack.mjs:18, `support/env.ts:14`).
  - `e2e/scripts/upgrade-invariants.sql`, versión v1: conteos y códigos sin cambio, y una huella por caso (estado, prioridad, empresa, módulo, responsables, tipos, notas, historial, temporizador en marcha y archivado), para que una fila que pase a otro caso no quede oculta tras un conteo igual. La huella lleva además un md5 de lo que dice el caso (fecha y hora, descripción, tiempos, vencimiento, promesa, resolución, IA, respuesta al cliente, creador, creación, última actividad y archivo; sin `updatedAt` ni `searchText`), de sus notas (texto, autor y fecha) y de su historial (campo, valores, quién y cuándo), para que una descripción vaciada o una fecha corrida un día no pasen con conteos iguales.
  - `playwright.config.ts:13,32`: reemplazar `globalSetup` por un proyecto `setup` del que solo depende `chromium`, y agregar los proyectos `fresh` y `upgrade`.
  - `.gitignore`: `e2e/.stack.*.env`, `e2e/.auth-*/`, `e2e/.upgrade-*.json`, `e2e/.backup-check*/` y el archivo del `--app-secret-file`. `.gitattributes`: `e2e/fixtures/** -text` y `*.sql text eol=lf`.
- **Spikes** (ramas desechables; hechos. Los resultados, con su go/no-go y lo que cambian en el plan, están en [`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md)):
  - **S1** (go con cambios, 1C). La extensión, `tenantTransaction` y la redirección a `store.tx` en Prisma 6.19 (prisma#20678). Comprobar que una llamada con el cliente inyectado dentro de la transacción ve las escrituras aún sin commit, y que los creates anidados toman `spaceId` del default del GUC.
  - **S2** (go con cambios, 1B). FKs compuestas con `spaceId` solapado: si `prisma validate` pasa, si los tipos Unchecked siguen funcionando, si `migrate diff` queda limpio y qué pasa con `Ticket.moduleId` y `SystemModule.parentId` (SetNull). Nota para la CI: después de 1A, `prisma validate` exige `DATABASE_URL` y `DIRECT_DATABASE_URL` definidas (P1012); `migrate diff --to-schema-datamodel`, el paso del job api, no necesita ninguna.
  - **S3** (go, 1C). El texto exacto de `dbgenerated` que mantiene limpio `migrate diff --exit-code` (el paso "Schema matches the migrations", `ci.yml:107-113`). Prisma 6.19.3 compara ese texto con `pg_get_expr`: ignora las mayúsculas pero no los espacios. Verificado también en `postgres:17-alpine` con los argumentos de initdb de la CI.
  - **S4** (go con cambios, 1A y 1C). El costo de ida y vuelta de `[set_config, query]` y el tamaño del pool (`connection_limit`, `pool_timeout`).
  - **S5** (go con cambios, 1C). El contexto ALS en las 4 rutas multipart (multer), con y sin el `SpaceContextInterceptor`.
  - **S6** (go con cambios, 1A). `migrate deploy` con `directUrl` y la variable ausente (P1012); el cliente en tiempo de ejecución con `DIRECT_DATABASE_URL` igual a la URL de la app; y el entrypoint completo.
- **Documentación.** CONTRIBUTING: `test:db`, los proyectos de Playwright, la regeneración del fixture solo con datos inventados y la regla de no guardar nunca copias de bases reales.
- **Seguridad** (sección 10):
  - `.github/dependabot.yml` y el job de `npm audit` y escaneo de imágenes (10.8).
  - La regla de ESLint que prohíbe `$queryRawUnsafe` y `$executeRawUnsafe` (10.6).

**Criterios de aceptación**
- [x] Un push a `develop` corre todos los jobs, y la matriz e2e de 3 suites queda en verde. (En GitHub Actions, en cada push a `develop` desde el 2026-12-08.)
- [x] El job de dependencias e imágenes corre en la CI, y un `$queryRawUnsafe` de prueba hace fallar el lint. (Lo segundo, en local, con una línea de prueba: `no-restricted-properties`.)
- [x] La suite `upgrade` restaura el fixture v1 sobre el `develop` actual y sus invariantes pasan.
- [x] `test:db` aplica todas las migraciones sobre `postgres-test`.
- [x] S1 a S6 tienen un resultado escrito y un go/no-go (`docs/multi-tenant-spikes.md`).
- [x] El tag `v1.0.0` y la rama `develop` están publicados en GitHub (`git ls-remote origin`), y `CHANGELOG.md` tuvo su sección "Sin publicar" hasta que la fase 8 la convirtió en la 2.0.0.

**Riesgos.**
- El fixture puede desviarse de la v1: se regenera desde el tag con un script.
- La CI tarda más: los jobs de la matriz corren en paralelo.

---

### Fase 1: base, sin cambios visibles

Son seis PRs, fusionados en orden, y cada uno deja `develop` en verde. Juntos entregan el esquema v2, el aislamiento, el modelo de permisos y la auditoría. Las URLs, pantallas, mensajes y el MCP se comportan como en la v1, salvo la excepción de seguridad (Q5, decidido el 2026-12-15 con su default) y dos detalles de 1D en Usuarios (el rol fijo del asistente del MCP y los nombres de usuario reservados del `.env`), que se indican al final de la fase.

#### 1A: roles de base de datos, entrypoint y permisos (M)

- **Base de datos.** `schema.prisma:6` agrega `directUrl = env("DIRECT_DATABASE_URL")`. No hay migración.
- **Arranque.**
  - `api/docker-entrypoint.sh` y `api/src/db-roles.ts` (`ensureDbRoles`), según la sección 3.6.
  - `api/Dockerfile:52` pasa a `CMD ["sh", "docker-entrypoint.sh"]`, no a `ENTRYPOINT` (3.6). La imagen no trae npx: el entrypoint llama a Prisma con `node node_modules/prisma/build/index.js` (10.8).
  - El modo de desarrollo corre `db-roles` antes de arrancar: `npm run db:roles`, desde los scripts `prestart:dev` y `prestart:debug`. `devdb/start.mjs` no lo corre; solo muestra las dos URLs.
- **Infraestructura.**
  - `docker-compose.yml` (`environment` del servicio `api`) reemplaza `DATABASE_URL` por `DIRECT_DATABASE_URL=postgresql://support:${POSTGRES_PASSWORD}@db…` y agrega `APP_DB_USER: ${APP_DB_USER:-}` y `APP_DB_PASSWORD: ${APP_DB_PASSWORD:-}` (Q15). El entrypoint arma `DATABASE_URL`.
  - `api/.env.example:5`, `devdb/start.mjs`, `ci.yml` y `e2e/scripts/stack.mjs` reciben las dos URLs, así el desarrollo también corre bajo RLS.
  - **Pool** (S4). Las URLs de `docker-compose.yml` (la pila e2e la hereda), `api/.env.example` y `ci.yml` llevan `connection_limit` y `pool_timeout` explícitos. Solo `docker-compose.yml` los toma de variables, porque solo Docker Compose expande `${VAR:-default}`: `…?schema=public&connection_limit=${DB_CONNECTION_LIMIT:-10}&pool_timeout=${DB_POOL_TIMEOUT:-10}`. `api/.env.example` y `ci.yml` llevan los valores escritos, `…?schema=public&connection_limit=10&pool_timeout=10`: ni el `env:` de GitHub Actions, ni el `ConfigModule` del API (`app.module.ts:34`, sin `expandVariables`), ni Prisma al leer `api/.env` entienden esa forma, y Prisma rechazaría la URL con el texto tal cual. La URL de la app que arma `db-roles` conserva esos parámetros.
    - Sin ellos, Prisma usa `núcleos físicos × 2 + 1` conexiones: 41 en una máquina de desarrollo, 3 a 5 en un VPS de 1 o 2 vCPU.
    - Con 5, 10 o 20 conexiones, el pool nunca fue el cuello de botella; 10 nunca fue peor que 20 y fue algo mejor que 5. Deja margen bajo `max_connections=100` para la migración, los respaldos y `psql`.
    - `pool_timeout=0` no se usa: las peticiones esperarían sin fin. `db-roles` lo rechaza, antes de las migraciones (`--check-urls`, 3.6), en `DIRECT_DATABASE_URL` y en una `DATABASE_URL` con un rol propio; en la `DATABASE_URL` del dueño de un despliegue de antes solo avisa, porque Prisma lo acepta y esa instalación arrancaba con él (3.6).
  - `backup/backup.sh:27` ya usa `--no-owner`; se agrega `--no-privileges`, porque el arranque vuelve a conceder los permisos. Para las funciones de 1E y 1F, eso incluye quitarle EXECUTE a PUBLIC en cada arranque (3.6, Permisos): `--no-privileges` también pierde los `REVOKE`.
- **API**
  - `health.service.ts`: aviso si `rolsuper` o `rolbypassrls`, en el primer chequeo de salud y cuando cambia (3.6).
  - `prisma-exception.filter.ts:80`: `@Catch` también captura `PrismaClientUnknownRequestError`. El código 42501 se responde como el 404 de P2025 y se registra como error. En Prisma 6.19.3, P2010 no es un error desconocido: un `$queryRaw` o `$executeRaw` rechazado es un `PrismaClientKnownRequestError` con `code: 'P2010'` y el SQLSTATE en `meta.code`. Las consultas de modelos, los lotes de `$transaction([...])`, las transacciones interactivas y un INSERT rechazado por el `WITH CHECK` de una política RLS fallan con `PrismaClientUnknownRequestError`, sin `code` ni `meta`: el SQLSTATE solo está en el mensaje (`PostgresError { code: "42501", … }`). El filtro lee las dos vías.
- **Pruebas** (db-spec):
  - `ensureDbRoles` es idempotente en dos arranques seguidos.
  - Después de `DROP SCHEMA public CASCADE; CREATE SCHEMA public;` más `pg_restore`, `support_app` lee y escribe (USAGE).
  - `has_table_privilege` confirma que no hay TRUNCATE, REFERENCES ni TRIGGER.
  - `current_user` no es superusuario.
  - Un 42501 real (sobre `_prisma_migrations` y sobre una tabla sin GRANT), por cada vía de Prisma (SQL crudo, modelo, lote y transacción interactiva), pasa por `PrismaExceptionFilter` en una app de Nest y responde 404.
  - Los permisos de más (TRUNCATE, REFERENCES, TRIGGER, CREATE en el esquema y en la base, privilegios por defecto amplios, también los dados para todos los esquemas) desaparecen en el arranque siguiente, sin filas de más en `pg_default_acl`; uno de `PUBLIC` lo detiene (también CREATE en la base), y también un `DIRECT_DATABASE_URL` que no es dueño.
  - Se rechazan un rol con CREATEDB, CREATEROLE o REPLICATION, miembro de `pg_write_all_data`, de `pg_execute_server_program`, del dueño o de un rol con BYPASSRLS, REPLICATION o CREATEROLE, y el dueño como usuario de `DATABASE_URL`.
  - La URL de la app no lleva las `options` de la del dueño, y con un `-c statement_timeout=0` en ellas el rol de la app sigue cortando a los 30 s. Sin CREATEROLE, el `CREATE ROLE` que pide el mensaje nombra entre comillas un `APP_DB_USER` con mayúsculas.
  - El entrypoint funciona con y sin `DIRECT_DATABASE_URL`, y con solo `DIRECT_DATABASE_URL` (el compose de 1A). `--migrate-only` aplica las migraciones con cualquiera de las dos URLs, sin preparar el rol ni iniciar el API. Un despliegue viejo con `pool_timeout=0` en su `DATABASE_URL` arranca. Un `connection_limit=diez` (en cualquiera de las dos URLs, también en la `DATABASE_URL` del dueño) o un `DB_POOL_TIMEOUT=-5` (también con la `DATABASE_URL` del dueño aparte) detienen el arranque y `--migrate-only` antes de migrar, con un `[db-roles] ERROR: …` y sin la contraseña.
  - Los casos del prototipo de S6: primer arranque, reinicio, restauración con `DROP SCHEMA`, despliegue viejo solo con `DATABASE_URL` del dueño, `DATABASE_URL` explícita con un rol propio, un dueño con CREATEROLE que no es superusuario y varios `db-roles` simultáneos.
  - Las pruebas de contraseñas se conectan por la red de Docker o por el puerto publicado: dentro del contenedor, `127.0.0.1` es `trust` en la imagen oficial de postgres.
  - `docker compose run --rm --no-deps api <comando>` corre el comando, no el API.
  - Todas las pruebas e2e existentes pasan.
- **Documentación.** README:
  - "Pasar a Docker": `--disable-triggers` necesita un superusuario. `README.md:451` (`docker compose run --rm --no-deps api node node_modules/prisma/build/index.js migrate deploy`; la fase 0 le quitó `npx`, que la imagen ya no trae) fallaría con P1012 cuando el compose solo pase `DIRECT_DATABASE_URL`. Pasa a `docker compose run --rm --no-deps api sh docker-entrypoint.sh --migrate-only` (3.6), que también funciona con un compose de antes, solo con `DATABASE_URL`, con una prueba que cubre los dos. Un `command:` propio del servicio `api` tiene que llamar a `sh docker-entrypoint.sh` (README y CHANGELOG).
  - Configuración del pool (`DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT`).
  - Restaurar: un paso de verificación (el API queda healthy y el log muestra los permisos aplicados), y `--no-privileges` también en el `pg_restore` del README. Un dump con GRANTs, restaurado en un clúster sin el rol de la app, da 27 errores y exit 1.
  - Variables `DIRECT_DATABASE_URL`, `APP_DB_USER` y `APP_DB_PASSWORD`. Dos instalaciones en el mismo clúster de PostgreSQL necesitan `APP_DB_USER` distintos (3.6).
  - `docker exec` y `docker inspect` muestran la URL del dueño; el proceso Node no la tiene.
- **Tiempos límite** (10.5): `ensureDbRoles` fija `statement_timeout = '30s'` e `idle_in_transaction_session_timeout = '60s'` para `support_app`, con `ALTER ROLE … IN DATABASE … SET`; la importación sube el suyo a sus 120 s como primera sentencia de su transacción, con `set_config('statement_timeout', IMPORT_STATEMENT_TIMEOUT, true)` (`sheet-import.ts:121`): con `true` equivale a `SET LOCAL`, y el valor va como parámetro (10.6).

**Criterios de aceptación**
- [x] En la pila e2e, el API reporta `current_user=support_app, rolsuper=false`, y el proceso Node no tiene la URL del dueño en su entorno.
- [x] Una consulta de más de 30 s como `support_app` se corta, y una importación grande sigue funcionando. (`db-roles.db-spec.ts` corta un `pg_sleep(31)` y, a la vez, deja terminar otro dentro de una transacción con `IMPORT_TRANSACTION` y `IMPORT_STATEMENT_TIMEOUT`, como la importación; en una pila e2e, con el API como `support_app`, `POST /api/import` de una hoja de 20 000 casos los creó todos.)
- [x] Reiniciar es idempotente, y una restauración con `DROP SCHEMA` vuelve a arrancar sin pasos manuales.
- [x] Todas las pruebas e2e y la suite upgrade están en verde. (En local, después de los arreglos de la revisión: `chromium`, `fresh` con `entrypoint-check`, `upgrade` con `stack:backup-check` y la variante `env-admin-inactive`; en GitHub Actions, los 7 checks del PR de 1A y de `develop` después del merge, el 2026-12-09.)

**Riesgos.**
- Un despliegue propio que solo define `DATABASE_URL` con el dueño sigue funcionando, pero sin RLS efectivo. Health lo avisa, el README lo explica y desde la fase 2 eso impide tener más de un espacio.
- Los errores de GRANT al restaurar dumps viejos se evitan con `--no-privileges` más el re-grant del arranque.
- Dos instalaciones en un mismo clúster con el mismo nombre de rol se pisan la contraseña y se leen los datos: `APP_DB_USER` y el README lo resuelven.

#### 1B: Space, `spaceId`, claves compuestas y numeración (L)

**Objetivo.** Dejar el esquema en su forma v2, con un único espacio por defecto, generar los códigos desde `number` y hacer que el MCP resuelva códigos, todo sin cambios visibles.

- **Base de datos.** Migración `*_spaces` (6.1, paso 1).
- **API**
  - `currentSpaceId()` es un stub que devuelve `InstanceSetting.defaultSpaceId`; 1C lo reemplaza. (Hecho en `spaces/current-space.ts`: es síncrono, y `DefaultSpaceLoader`, de `SpacesModule`, lee el valor una vez al arrancar con `readDefaultSpaceId` de `spaces/default-space.ts`, que nunca da por hecho el id 1. Sin espacio por defecto, el API arranca, lo registra como error, y `currentSpaceId()` lanza en cada llamada. Sirve en una petición y en un `onApplicationBootstrap`, no en un `onModuleInit`, que puede correr antes de la lectura. 1C solo cambia su cuerpo.) (Desde 1C, `currentSpaceId()` es el espacio del contexto y falla fuera de él, también en un `onApplicationBootstrap`; el espacio por defecto se lee con `defaultSpaceId()`, ver 1C.) (La fase 2 quitó `DefaultSpaceLoader` y `defaultSpaceId()`: con `GET /branding` por espacio activo, nada de lo que atiende peticiones usa ya el espacio por defecto. `readDefaultSpaceId` queda para la siembra de los usuarios del `.env` y el mover de los adjuntos, que lo leen al arrancar.)
  - **Llamadas con claves compuestas:**
    - `settings.service.ts:55,63`
    - `branding.service.ts:53,66,72`
    - `sla.service.ts:30-38` (upserts sobre `spaceId_priority`)
    - `tickets.service.ts:246`
    - `ai.service.ts:125,146,290`
    - `preferences.service.ts:38` y `:60` (INSERT crudo con `spaceId` y `ON CONFLICT ("userId","spaceId","key")`)
    - `named-catalog.ts:220`: hoy es un `findUnique` por la clave del nombre y pasa a `findFirst` (o a la única compuesta `spaceId_<clave>`); con él cambia la firma de `NamedTable.findUnique` (:101). Compila contra el cliente v2 y solo falla en tiempo de ejecución (S2), con un 500 en lugar del 409 del nombre repetido. `named-catalog.spec.ts` no lo detecta, porque simula `findUnique` (:67-71) y solo revisa sus argumentos (:81): lo cubre el db-spec del nombre repetido (Pruebas, abajo). (Hecho con un `findFirst` nuevo de `NamedTable`, por `spaceId` y la clave del nombre; `findUnique`, `update` y `delete` reciben `{ id, spaceId }`.)
    - `modules.service.ts:102-110`
  - **Cachés por espacio:** `settings.service.ts:25` y `branding.service.ts:47`.
  - **Numeración** (sección 3.9):
    - `allocateTicketNumbers` con modo por id y modo contador. (Hecho en `spaces/ticket-numbers.ts`: `allocateTicketNumbers(tx, spaceId, count)` devuelve `{ id, number }` en modo por id, con el id de `nextval`, y solo `{ number }` en modo contador. Toma `pg_advisory_xact_lock_shared(7312, spaceId)` (`TICKET_NUMBERING_LOCK`; 7310 es el de usuarios y 7311 el de `db-roles`), y el cambio de modo de la fase 2 tiene que tomar `pg_advisory_xact_lock(7312, spaceId)` en exclusivo. `Ticket.number` no tiene default, así que un create sin número no compila.)
    - `tickets.service.ts:118` asigna el número dentro de la transacción del INSERT.
    - `sheet-import.ts:167` usa `number = id` en modo por id, y en modo contador reserva el bloque en una transacción corta antes de la de `:406`.
    - (Hecho: las dos transacciones interactivas nuevas, la del alta y la del bloque, llevan `maxWait: transactionMaxWait()` de `prisma.service.ts`, como `IMPORT_TRANSACTION`: el `pool_timeout` de `DATABASE_URL` (el último, como lo lee Prisma), leído en cada uso, con 10 000 ms si la URL no trae uno, y sin límite práctico con `pool_timeout=0`. Antes de 1B el alta era una sola sentencia y esperaba una conexión hasta el `pool_timeout`; con los 2 000 ms de Prisma fallaría antes con P2028, y con un valor fijo de 10 s, antes que una consulta suelta en una instalación con `DB_POOL_TIMEOUT` mayor. La `tenantTransaction` de 1C usa esa función.)
  - **`ticketCode(number)`** en `labels.ts:75`, con sus llamadores:
    - `ticket-mappers.ts:60` (el DTO gana `number`)
    - `pdf-export.ts:55`
    - `xlsx-export.ts:55`
    - `dashboard.report.ts:230` (con `number` en `reportSelect`, :42)
    - `ai.service.ts:236`
    - `export-cases.ts:24` no llama a `ticketCode`: usa `include`, así que `number` llega sin cambios.
  - **Búsqueda y orden por `number`.** `ticket-filters.ts:169-170` busca por `{number}`. `ticketOrder` (:183-190), `dashboard.service.ts:86` y `tickets.service.ts:72` ordenan por `number`. (Hecho, y además: la lista, la campana, las exportaciones y el dashboard nombran el espacio en su consulta con `spaceWhere` de `ticket-filters.ts`, que agrega `spaceId` a la de `buildWhere`. Los índices de `Ticket` pasan a empezar por `spaceId` en esta migración, y PostgreSQL 17 no los aprovecha en una consulta que no lo nombra: sin eso, hasta 1C, el orden por `number` y la campana leían y ordenaban toda la tabla. Con la extensión de 1C la condición queda repetida, con el mismo resultado.)
  - **`GET /tickets/by-code/:code`**, declarada después de `reminders` (tickets.controller.ts:29) y antes de `:id` (:34). (Hecho: el código pasa por `parseTicketCode` de `labels.ts`, que acepta `SOP-00012`, `sop-12`, `SOP12`, `00012` o `12`, y no por `IdPipe`; responde el mismo `TicketDetailDto` que `GET /tickets/:id`, o el 404 `TICKET_NOT_FOUND` para un texto que no es un código o un número sin caso en el espacio.)
  - **`SpaceProvisioner.provision(spaceId)`** toma la siembra de SLA y módulos de `seed.service.ts:53-67`. Los 19 módulos se siembran en el espacio por defecto solo en el caso Instalación nueva del seed (sin usuarios al arrancar), como en la v1; ningún otro arranque siembra módulos, y los espacios creados desde la consola siguen Q10. Al arrancar, SpaceProvisioner completa además las filas de SLA y, desde 1D, los roles de sistema que falten en los espacios existentes, sin fijar el id 1. (Hecho en `spaces/space-provisioner.ts`, que da `AppModule`: `provision(spaceId, { modules })` y `provisionAll()`. El seed da los módulos antes de crear cualquier usuario: un primer arranque que se corta después de crear uno dejaría al siguiente sin instalación nueva y sin módulos para siempre; cortado antes, el siguiente vuelve a ser una instalación nueva y completa lo que falte.)
  - **Adjuntos.** `spaceUploadDir(spaceId)` con validación de nombre y contención (3.8). La usan `attachments.service.ts:37,62-72` y `tickets.service.ts:170`, con la ruta plana como respaldo. Un mover idempotente reubica los archivos al arrancar. (Hecho en `tickets/upload-dir.ts`: `storedFilePath`, `locateStoredFile`, `removeStoredFiles` y `relocateFlatFiles`. El patrón de 3.8 acepta además el prefijo `dup-<id>-` que dejó la migración `20261114130000`. El mover corre en `AttachmentsService.onModuleInit`, con `readDefaultSpaceId` y el cliente raíz, hasta que 1C lo pase a `withSpace`: borra de la raíz la copia con los mismos bytes que una ya movida, deja en la raíz y registra un archivo distinto con el mismo nombre, y lo que no pudo mover lo intenta otra vez en el arranque siguiente.) (1C lo pasó a `allSpaces`, ver 1C.)
  - **Logo.** `Space.logoHash` se completa al arrancar, y BrandingService resuelve el logo por hash. (Hecho: `logoHash` es `Logo.version`, los primeros 16 hex del sha256, el mismo `?v=` que pone la web. `GET /branding/logo?v=<hash>` busca con él el espacio, y sin coincidencia responde el logo del espacio actual, como antes; 1C tiene que cambiar ese respaldo, porque la ruta es pública y no tendrá espacio actual (3.1). `setLogo` y `removeLogo` escriben `logoHash` en la misma transacción que el logo.)
  - **Eventos.** `ChangeEvent.spaceId` se emite (`events.service.ts:6`), pero todavía no se filtra (desde la fase 2, sí). `ChangeEventsInterceptor` captura `spaceId` al entrar la petición (`change-events.interceptor.ts:26`), nunca dentro de su `tap`, como en la fase 2: el camino de vuelta puede correr sin contexto (S5). (Hecho: `changeMessage` de `events.controller.ts` quita `spaceId` del mensaje que llega al navegador.)
  - **Lint.** Una regla de ESLint en `api/eslint.config.mjs`, junto a la de 10.6, prohíbe las entradas *checked* `connect` y `connectOrCreate` en `api/src` (por ejemplo `no-restricted-syntax` sobre esas claves de un objeto): con las FKs compuestas copian el `spaceId` de la fila conectada (3.2).
- **MCP**
  - `server.mjs`: `caseId` sigue siendo un parser. Un `findCase()` nuevo llama a la ruta by-code y verifica que el código devuelto coincida. (Hecho: `caseId` pasa a llamarse `caseNumber`, porque devuelve el número del código y no un id. `findCase` tiene además un respaldo para un API v1.0.0: si by-code responde el 404 «La ruta no existe.», lee `GET /tickets/<número>`, que ahí es el id, y acepta el caso solo si su código coincide. Un API v2 nunca lo activa, porque by-code solo responde «El caso no existe».) Se usa en:
    - `ver_caso` (:770)
    - `ver_adjuntos` (:789)
    - `actualizar_caso` (:892, reutilizando el detalle en lugar del segundo GET)
    - `agregar_observacion` (:923)
    - `adjuntar_archivos` (:931, que resuelve el caso antes de leer los archivos)
    - `cerrar_caso` (:944)
  - Todas las peticiones envían el header `X-Soporte-Client: mcp/2` (`CLIENT`), también `POST /auth/login`. Desde la fase 2, la guarda lo exige a los usuarios asistentes solo en los espacios en modo contador; con un solo espacio (modo por id), un MCP v1 sigue funcionando sin cambios.
  - `test/fake-api.mjs`: un contador de números que se separa del id (:26,119,206,258). (Hecho: `SOP-00007` tiene el id 107 y `SOP-00012` el 112; la ruta `GET tickets/by-code/:code`; `state.withoutCodeRoute` simula un API v1, y cada petición registrada guarda su `X-Soporte-Client`.)
  - `test/contract.test.mjs:73-82`: normaliza los nombres de los parámetros de ruta; el DTO gana `number`.
- **Respaldos** (`backup.sh:45,53`):
  - Copia de forma recursiva a `adjuntos/<spaceId>/` y excluye `.incoming`.
  - Las copias planas existentes se enlazan en `adjuntos/1/` con `cp -l` y se conservan para la reversión. (Hecho: si la carpeta de respaldos no admite enlaces, las copia y el log lo avisa con una línea "AVISO". Los archivos que el mover todavía no pasó, en la raíz del volumen, se copian a la raíz de `adjuntos/` y se enlazan igual.)
  - Antes del primer respaldo de cada arranque, espera a que `api/health` responda. (Hecho: sin límite, con un mensaje cada 10 minutos; `backup.sh once` no espera. `BACKUP_API_HEALTH_URL` cambia la dirección, pero es solo para las pruebas: `stack:backup-check` la apunta a una dirección que no responde para ver que el servicio espera, y `docker-compose.yml` no se la pasa al servicio.)
- **Pruebas**
  - **Actualizar:**
    - `tickets.service.spec.ts` (la guarda de índices de 629-727 debe entender los índices que empiezan por `spaceId`, más los códigos y `orderBy`)
    - `ticket-filters.spec.ts:133-145`
    - `dashboard.controller.spec.ts:241`
    - `dashboard.report.spec.ts:360,382`
    - los specs de xlsx, pdf, sheet-import e import-template
    - `named-catalog.spec.ts:81`
    - los specs de settings, branding, preferences e IA
    - `attachments.controller.spec.ts` (`onDisk`)
    - `labels.spec.ts`
    - en el MCP: `tools.test.mjs`, `files.test.mjs` y `contract.test.mjs`
  - **Nuevas:**
    - la búsqueda por código produce `{number}`;
    - en modo por id, altas concurrentes (web y MCP) durante una importación mantienen `number = id` (db-spec);
    - en modo contador, la asignación concurrente da números únicos;
    - un número no se reutiliza al borrar el último caso (estas cuatro, en `database/numbering.db-spec.ts`; la asignación, también en `database/spaces.db-spec.ts`);
    - se rechaza un `storedName` con `..` o con una ruta absoluta (`tickets/upload-dir.spec.ts`, y `database/attachments.db-spec.ts` con el mover y la subida por espacio sobre archivos de verdad; `database/branding.db-spec.ts` prueba `logoHash`);
    - los invariantes de actualización. Este PR, el primero que reescribe `Ticket`, cambia `e2e/scripts/upgrade-invariants.sql` como pide su encabezado: el código de cada caso sale de `number`, y la lista de columnas de `contentMd5` (y la de `notesMd5` o `historyMd5`, si toca TicketNote o TicketHistory) sigue leyendo las de la v1 en los dos esquemas. `npm run test:db` lee el mismo archivo. 1D hace lo mismo con `users` (el rol sale de la membresía);
    - `stack:backup-check` (sin duplicar disco);
    - db-spec de las FKs compuestas (S2): cada una rechaza una referencia a otro espacio, en el insert y en el update (P2003, que el filtro responde como 400); borrar un módulo en uso responde P2003; el trigger de `spaceId` inmutable se dispara; y `pg_constraint` tiene las FKs compuestas con sus acciones. `migrate diff` no ve triggers, NULLS NOT DISTINCT ni la lista de columnas de SET NULL: solo estas pruebas los cubren (`database/spaces.db-spec.ts`; por la API de modelos, el trigger llega como `PrismaClientUnknownRequestError` con el 23514 solo en el mensaje, que hoy el filtro responde como 500, y por `$executeRaw`, como P2010);
    - db-spec del nombre repetido (S2): contra una base real, crear o renombrar una empresa, un responsable y un tipo de soporte con el nombre de otra entrada responde el 409 de su catálogo, `taken` si la otra está activa y `takenInactive` si no, nunca un 500. Es la única prueba que llega al `findUnique` de `named-catalog.ts:220` sin simularlo. (`database/named-catalog.db-spec.ts`, que prueba también que otro espacio puede repetir esos nombres.)
  - **Duración de la actualización** (6.4). Es la primera migración que reescribe `Ticket`, así que 1B trae la variante sintética grande que la fase 0 no tiene. Corre como una pasada propia de la suite `upgrade`, y para eso 1B cambia también la suite y el fixture: la suite de la fase 0 compara cada pasada con `fixture.json`, y sus variantes solo cambian usuarios.
    - `e2e/scripts/fixture-v1.mjs`: `variants()` (:805) agrega la variante (por ejemplo `many-cases`), que con `generate_series` agrega miles de casos (con `nextval`, como un alta), notas, historial y responsables sobre el dump v1, sin tocar usuarios, adjuntos, archivados ni temporizadores. `VARIANT_WORKING_ADMINS` (:816) gana su entrada, 2 (los administradores que pueden entrar en el fixture), o la generación del fixture se detiene (:843-845). Esa misma prueba sobre la copia restaurada, que se deshace, mide lo que la variante agrega por tabla y las secuencias que deja, y `fixture.json` lo guarda en una clave propia: `variants` sigue siendo el SQL que lee `stack.mjs`. Después se regenera el fixture con `npm run fixture:v1`. (Hecho: `many-cases` agrega 20 000 casos, y con ellos también 20 000 filas de TicketSupportType; la clave es `variantEffects`, con `added`, `sequences` y `newCases`. En lugar de regenerar todo el fixture, `npm run fixture:v1 -- --variants` escribe de nuevo solo `variants` y `variantEffects`, probando las variantes sobre el dump que ya está, en un contenedor desechable sin puerto; el dump, los adjuntos y el resto de `fixture.json` no cambian.)
    - `e2e/support/upgrade.ts`: el tipo `Fixture` gana esa clave.
    - `e2e/tests/upgrade/upgrade-v1.spec.ts`: con esa variante, "el respaldo restaurado es el del fixture" (:103-129) espera los conteos de `fixture.json` más lo que agrega, los códigos del fixture seguidos de los nuevos y las secuencias que guardó `fixture.json`, y lo demás (archivados, temporizador, SLA, preferencias, adjuntos e IA) igual que sin variante. `ENV_ADMIN_AFTER` (:90-100) la agrega con el resultado de la pasada sin variante (`{ logsIn: true, role: 'ADMIN' }`), o la prueba del admin del `.env` falla (:213-214). La prueba del navegador busca los casos del fixture por su código, con el buscador de la lista, porque la lista muestra 50 casos por página (:249). La comparación de antes y después (:131-154) no cambia.
    - `.github/workflows/ci.yml`, job `upgrade` (:221-237): una tercera pasada, con `npm run stack:down`, `npm run stack:upgrade:v1 -- --variant many-cases` y la suite, y el `timeout-minutes` del job revisado. (Hecho: 40 minutos para `upgrade`, 30 para las demás suites.)
    - `stack.mjs upgrade --variant` ya la aplica antes de tomar el snapshot y de arrancar el API (`stack.mjs:647-651`).
    - La actualización cabe en el presupuesto del healthcheck del api (`start_period` de 120 s más 6×5 s, healthcheck del servicio `api` en `docker-compose.yml`); si no, `stack.mjs` ya falla desde la fase 0 (6.4). 1B solo agrega, si se quiere, un mensaje que diga que se pasó del presupuesto, o un margen. (Hecho, los dos: `healthBudget` lee el presupuesto del healthcheck del contenedor `api`, `start_period` más `retries` × `interval`; si el API no queda healthy y pasó ese tiempo, el error lo dice, y si la actualización usa más de dos tercios, `stack.mjs` avisa que hay que subir `start_period`. En local, la actualización de `many-cases` tardó unos 9 s, y la migración sola, unos 0,7 s.)
- **Documentación.** Las secciones de respaldo y restauración del README: carpetas por espacio y reubicación de las copias planas. (Hecho, y además: en el README, el párrafo de esta migración en "Actualizar", el MCP (by-code y `X-Soporte-Client`), lo que prueba `test:db` y la carga de "Pasar a Docker los datos de la base de desarrollo", que pasa a `pg_dump --inserts --on-conflict-do-nothing`: las migraciones del paso 1 ya insertan Espacio 1 y `InstanceSetting.defaultSpaceId`, que el dump de la base de desarrollo también trae, y sin esas opciones la carga se detendría con duplicate key. CONTRIBUTING explica los espacios, la numeración, los adjuntos por espacio, los db-specs nuevos y la variante grande, y el CHANGELOG lo anota.)

**Criterios de aceptación**
- [x] La suite upgrade está en verde en sus tres pasadas (el respaldo tal cual, `env-admin-inactive` y la variante grande), y las demás pruebas e2e pasan sin cambios (salvo `fresh-install.spec.ts`, que solo cambia el archivo del que lee los módulos y el SLA iniciales, ahora `api/src/spaces/space-provisioner.ts`; lo que comprueba no cambia). De la suite upgrade solo cambian `upgrade-invariants.sql` (el código desde `number`) y lo que pide la variante grande (arriba). (En local, en verde: `chromium`, `fresh` con `entrypoint-check` y las tres pasadas de `upgrade`, con `stack:backup-check`. En GitHub Actions, los 7 checks del PR de 1B, el 2026-12-14.)
- [x] Las pruebas del MCP pasan con id y número distintos. (En `mcp/test/fake-api.mjs`, `SOP-00007` es el caso con id 107 y `SOP-00012` el de id 112; `npm test` de `mcp/` está en verde.)
- [x] `q=SOP-00012` encuentra el `number` 12. (`ticket-filters.spec.ts` y, contra PostgreSQL, `database/numbering.db-spec.ts`, en un espacio con contador donde el número 12 no es el id 12.)
- [x] `migrate diff --exit-code` queda limpio, y los db-spec de las FKs compuestas, del trigger de `spaceId` y del nombre repetido pasan. (En local, contra un PostgreSQL 17 desechable: `migrate diff` no encuentra diferencias, y `npm run test:db` está en verde, con `spaces.db-spec.ts` y `named-catalog.db-spec.ts`.)
- [x] Un `connect` de prueba en `api/src` hace fallar el lint. (Un archivo de prueba con `connect` y `connectOrCreate` dio dos errores `no-restricted-syntax`; después se borró.)
- [x] La variante grande se actualiza dentro del presupuesto del healthcheck en el job `upgrade` (si no cabe, la pasada ya falla: 6.4). (En local, 20 009 casos: la actualización queda lista en unos 7 s de los 150 s del presupuesto. En el job `upgrade` del PR de 1B, restaurar y actualizar la variante grande tardó 27 s en total.)

**Riesgos.**
- La duración de la migración con candados ACCESS EXCLUSIVE sobre Ticket: la mide la variante grande, que falla si no cabe en el healthcheck; si hace falta, se sube `start_period`. En S2, una migración equivalente tardó unos 2 s sobre datos v1 chicos. El respaldo se detiene durante la actualización.
- La reutilización de códigos: el contador sale de la secuencia, con un invariante que lo comprueba.
- Un MCP v1 es seguro mientras el espacio numera por id. En modo contador lo frena la guarda de la fase 2.

**Tamaño.** L: 14 modelos, unas 45 llamadas y unos 25 specs.

#### 1C: contexto del inquilino, extensión de Prisma y transacciones (L)

- **Base de datos.** Migración `*_space_guc_defaults`. En el mismo PR, el `@default` de `spaceId` de los 14 modelos de inquilino pasa al texto canónico de la sección 2 (S3): si falta uno, el paso de `migrate diff` de la CI falla. (Hecho: `20261214120000_space_guc_defaults` escribe la forma legible, `NULLIF(current_setting('app.space_id', true), '')::integer`, en las 14 tablas, y `schema.prisma` lleva el texto canónico en los 14 modelos; `migrate diff` no encuentra diferencias. Sin contexto, un create de Prisma falla con P2011 (`meta.constraint` es `['spaceId']`) y el SQL crudo, con P2010 (23502). Los dos tests de `spaces.db-spec.ts` que contaban con el `DEFAULT 1` de 1B escriben ahora en un lote con `set_config`, y `writeThrough` de `db-roles.db-spec.ts` da su `spaceId`.)
- **API**
  - `prisma.module.ts:9` provee `PrismaService` (raíz), `SpaceContext` (ALS), `ScopedPrisma` y `TenantPrisma` (3.2). (Hecho: los dos clientes y sus tipos, `ScopedClient`, `ScopedTx` y `TenantTransactionOptions`, están en `spaces/tenant-prisma.ts`, y los hooks de la extensión en `spaces/prisma-extension.ts`, con las listas `TENANT_MODELS` y `GLOBAL_MODELS`, que su spec compara con el esquema; un modelo que no está en ninguna, o una operación de un modelo de inquilino que la extensión no conoce, lanza un error. Un servicio inyecta `TenantPrisma` sin `@Inject`, y `app.module.spec.ts` comprueba que solo `PrismaModule` los da. El tipo de `TenantPrisma` se arma con `Pick` y no con `Omit`: solo los modelos, `$queryRaw`, `$executeRaw` y `tenantTransaction`, así que tampoco tiene las variantes `Unsafe`, que la extensión rechaza también en tiempo de ejecución. El `set_config` de cada lote y de cada transacción nombra, como texto, el espacio, el usuario, `allSpaces` y la consola (`app.space_id`, `app.user_id`, `app.all_spaces` y `app.console`), con `''` para lo que el contexto no tiene. Fuera de una transacción, el SQL crudo necesita un contexto y corre en su lote, y los modelos globales corren sin lote, aun sin contexto (ver 1F). Una llamada encadenada se rechaza antes de correr, sin desempaquetarla: la extensión la reconoce por `__internalParams.dataPath`, y `prisma-extension.spec.ts` lo prueba con un cliente de Prisma de verdad que nunca se conecta, así que una versión de Prisma que deje de llenarlo hace fallar esa prueba. Además, `spaces/client-guard.spec.ts` busca en el código las llamadas encadenadas (un método que no es `then`, `catch` ni `finally` sobre `findUnique`, `findFirst`, `create`, `update`, `upsert` o `delete` de un modelo) y falla si encuentra una, antes de que corra. Una consulta de un modelo global que sigue una relación hacia un modelo de inquilino se rechaza antes de correr, también sin contexto y desde un modelo de inquilino que pasa por uno global (3.2, `refuseGlobalToTenant`). El `cursor` de una lectura lleva también `spaceId`: Prisma busca la fila del cursor con una subconsulta sin el `where`, y sin el espacio un cursor sobre una fila de otro espacio decía si existe y dónde ordena entre las filas propias (`tenant-context.db-spec.ts` lo prueba contra PostgreSQL). Un `cursor` dentro de una relación (la página de un `include` o de un `select`), que la extensión no alcanza, se rechaza; ninguna consulta del API lo usa. `PrismaModule` no exporta `ScopedPrisma`, y `client-guard.spec.ts` rechaza su nombre fuera de los archivos que arman los clientes, como el de `PrismaService`.)
  - **Middleware** en `app.setup.ts`, después de los parsers (3.1). `JwtGuard` llena el store con el espacio implícito (el espacio por defecto) y lo guarda en `req`. (Hecho: `spaceContextMiddleware` y `fillRequestStore` de `spaces/space-context.ts`, con `run` y nunca `enterWith`; el store queda en `req[STORE]`. La `ip` la pone el middleware (`req.ip`), y `JwtGuard` pone el espacio, el usuario, `superadmin` (siempre `false` hasta 1D) y los permisos (vacíos hasta 1D). Sin espacio por defecto, la petición corre con `spaceId` null y solo falla lo que necesita un espacio, como en 1B.)
  - **`@Uploads()`** con `SpaceContextInterceptor` en las 4 rutas multipart, en la forma de suscripción de la sección 3.1. (Hecho: `Uploads(limits, multer)` de `common/uploads.ts`, con `SpaceContextInterceptor` de `spaces/space-context.interceptor.ts`.)
  - **Rutas públicas.** `/branding` y `/branding/logo` resuelven su espacio como dice la sección 3.1. (Hecho: `GET /branding` lee con `BrandingService.defaultLogo()`, que usa `withSpace(defaultSpaceId())`. `GET /branding/logo?v=<hash>` busca `Space.logoHash` y lee con `withSpace(space.id)`; sin hash, o con uno que ningún espacio tiene, responde el logo del espacio por defecto, el que respondía en 1B. `BrandingService.logo(spaceId)` pide siempre el espacio.) (Desde la fase 2, `defaultLogo()` es el logo del único espacio activo, o ninguno si hay más.)
  - **Helpers:** `withSpace`, `allSpaces`, `forUser`, `asConsole`, `currentSpaceId` y `tenantTransaction`, este último abierto sobre `ScopedPrisma` y con redirección (3.2 y 3.3). `currentSpaceId()` y la extensión lanzan un error sin store. (Hecho: los cuatro primeros, en `spaces/space-context.ts`, esperan el trabajo dentro del contexto, conservan la `ip` de la petición y lanzan un error dentro de una transacción. `tenantTransaction(fn, options)` es un método de `TenantPrisma`, y anidado lanza un error. `currentSpaceId()` lanza también con un store sin espacio. `allSpaces` ya es de solo lectura en la extensión: una escritura de un modelo de inquilino lanza un error antes de correr, y también el SQL crudo de `TenantPrisma` y `tenantTransaction`, que podrían escribir: el `tx` que recibe `fn` corre SQL crudo directo en su conexión, sin pasar por ningún hook (en la base, desde 1F). Un `spaceId` o un `userId` del store que no es un id ni null (`undefined`, `NaN`, un texto) hace fallar `currentSpaceId()`, la extensión, `set_config` y `tenantTransaction`, y `fillRequestStore` no lo deja entrar (`storedId` de `spaces/space-context.ts`): Prisma descarta un filtro `undefined`, y la consulta llegaba a todos los espacios (3.1). Hoy solo los tipos lo impedían, y la fase 2 llenará el store desde el header `X-Space`. `forUser` no tuvo llamadores en el API hasta 1D. `setCurrentSpaceId` de 1B ya no existe: el espacio por defecto se lee con `defaultSpaceId()`, y las pruebas lo ponen con `setDefaultSpaceId`; la fase 2 quitó también esos dos.)
  - **Pool y errores** (S4): `maxWait` de las transacciones interactivas igual a `pool_timeout` (3.3). `prisma-exception.filter.ts` agrega P2024 al 503 que ya da P2028 (`:25-26`), y registra P2011 como error (3.4). (Hecho: `maxWait` es `transactionMaxWait()` y `timeout`, 5 000 ms (`DEFAULT_TRANSACTION_TIMEOUT`), salvo que la llamada dé otros. El `timeout` de Prisma no corta la sentencia que está corriendo: la conexión seguía ocupada y la respuesta esperaba hasta que la sentencia terminara, como mucho los 30 s del rol, y recién entonces Prisma deshacía todo. Por eso el mismo `set_config` del comienzo de cada transacción fija su `statement_timeout` en su `timeout`, o en los 30 s del rol si es menor (`ROLE_STATEMENT_TIMEOUT`); la importación sube el suyo a 120 s, como antes. Las transacciones que solo agrupan lecturas (la lista de casos, la campana, la plantilla de importación y los nombres de los filtros del PDF) tienen 30 s por cada lectura (`readTransaction(n)`), lo que cada una tenía suelta: en la transacción corren una tras otra, por su única conexión, y con 5 s, o con 30 s para todas, una búsqueda lenta respondería 503 en lugar de cargar lenta. Cada sentencia se sigue cortando a los 30 s. P2024, P2028 y una sentencia cortada por su `statement_timeout` (SQLSTATE 57014) responden 503 y quedan en el log como aviso, con el código, el método, la ruta y lo que dijo Prisma: Nest no registra una `HttpException`, y sin esa línea un pool agotado no dejaba rastro. El 503 dice `BUSY_MESSAGE` («…no se guardó nada…») en una solicitud GET y en un P2028, cuya transacción se deshizo o no empezó; en las demás escrituras dice `UNFINISHED_MESSAGE`, que pide revisar si el cambio quedó guardado antes de repetirlo: P2024 y 57014 pueden venir de la lectura que sigue al commit (el alta lee el caso nuevo después de su transacción), y un reintento lo guardaría dos veces. La importación responde su propio 503 solo cuando su transacción se pasa de su tiempo (el P2028 de una transacción expirada, o 57014), y lo registra como aviso; el P2028 de una transacción que no consiguió conexión a tiempo sigue al filtro, que lo registra como cualquier otro. El P2028 de una consulta que llega a una transacción ya confirmada o deshecha es trabajo que `fn` dejó corriendo, un error del código y no carga, y queda como error (Prisma 6.19 dice «on a committed transaction» o «on a transaction that was rolled back»). P2011 responde el mismo 500 de siempre, y el log nombra la columna, el método y la ruta.)
  - **Conversiones:** las 9 transacciones, el SQL crudo y las firmas por parámetro de la sección 3.3. (Hecho. El candado de los administradores es `pg_advisory_xact_lock(7310, spaceId)`, con dos claves `int`: otro espacio de claves que el `bigint` 7311 de `db-roles` (y que el `bigint` 7310 que usaba 1B, que ya no se toma). `importSheet`, `templateFile`, `pdfExport` y `filterNames` reciben `TenantPrisma` y no `ScopedClient`, porque abren su propia `tenantTransaction`; las funciones que llaman dentro (`storeCases`, `namesOf`, `exportRows`) usan `ScopedTx` o `ScopedClient`. Sin espacio por defecto, quitarle a alguien el rol de administrador o desactivarlo responde 500, como todo lo que necesita un espacio. El renombre de una entrada de catálogo con casos tiene 30 s (`RENAME_TRANSACTION_TIMEOUT`): reescribir los casos de una empresa con 100 000 tardó unos 3,4 s en local. La importación abre sus transacciones una después de otra, nunca dos conexiones a la vez: la de las lecturas, con 30 s por cada una de sus cinco lecturas (`IMPORT_READS`, `readTransaction(5)`), porque antes eran consultas sueltas de hasta 30 s cada una, límite que cada consulta conserva; la de la reserva del bloque, corta, solo en modo contador; y la de la importación, con `IMPORT_TRANSACTION`. El INSERT crudo de las preferencias, una sola sentencia, corre en su propia `tenantTransaction`, como pide el punto de SQL crudo de 3.3, aunque la recomendación de S4 sobre las consultas sueltas lo dejaría en el lote de `TenantPrisma`.)
  - **`Promise.all` agrupados**, uno por `tenantTransaction`:
    - `tickets.service.ts:68-89` y `:241-247`
    - `import-template.ts:299-304`
    - `pdf-export.ts:99-110`
    - `sheet-import.ts:235-246`
    - (Hecho. La lista de casos y la campana van en una transacción cada una; la configuración que usan (`SettingsService`, con su caché por espacio) se lee antes, fuera de ella, con consultas sueltas. Las lecturas de los catálogos del alta y de la edición de un caso van en la misma transacción que su escritura, y la nota y la subida de adjuntos, en una cada una. En `pdf-export.ts`, los nombres de los filtros van en una transacción solo con dos búsquedas o más: una sola va suelta, como pide S4.)
  - **Cliente acotado inyectado** en:
    - `companies.service.ts:67`
    - `assignees.service.ts:61`
    - `support-types.service.ts:73`
    - `transfer.service.ts:24`
    - el servicio del tablero
    - `common/exports.ts:43`
    - `export-cases`
    - los exportadores de xlsx y pdf
  - `named-catalog.ts:98-139` recibe tipos explícitos `ScopedClient` y `ScopedTx`. (Hecho: `renameWrites` recibe el `tx` del renombre y escribe con él, después del update de la entrada.)
  - `ai.service.ts:145`: el `updateMany` lleva también `where: {spaceId}` explícito. (Hecho.)
  - **Fuera de una petición:** el seed usa `withSpace(default)`, el mover lee con `allSpaces` y el heartbeat de SSE usa `withSpace`. (Hecho: el seed corre en `asConsole` (los usuarios y los espacios son globales), y `SpaceProvisioner` escribe en cada espacio con `withSpace(id)`. El mover lee con `allSpaces` el espacio de la fila de cada archivo y lo pasa a la carpeta de ese espacio; los que ninguna fila nombra van al espacio por defecto. El flujo SSE toma el espacio, el usuario y los permisos al abrirse, y su latido lee el usuario con `withSpace` de ese espacio (sin espacio por defecto, lo lee sin contexto, como `JwtGuard`); desde 1D los dos lo leen con `forUser`.)
  - (Hecho, además: un `upsert` cuyo `where` es solo una clave única con el espacio del contexto, como `spaceId_key`, `spaceId_priority` o `spaceId_provider`, queda como viene, y Prisma lo sigue corriendo en la base como un solo `INSERT … ON CONFLICT`. Con el `AND spaceId` de 3.2, Prisma leería primero y escribiría después, y dos primeras escrituras de una misma clave a la vez podían fallar con P2002. Una clave que nombra otro espacio lanza un error.)
- **Pruebas**
  - `prisma-extension.spec`:
    - inyección de filtros por operación;
    - lanza un error sin contexto;
    - dentro de `tenantTransaction`, una llamada con el cliente inyectado va por `tx`, también en los modelos globales y en `$queryRaw`/`$executeRaw`;
    - el trabajo diferido después del commit falla;
    - nunca anida `$transaction`, y `TenantPrisma.$transaction` lanza un error;
    - no hay llamadas fluidas sobre `TenantPrisma`.
    - (Hecho en `spaces/prisma-extension.spec.ts`, que prueba además los helpers, el `upsert` por la clave del espacio, que cada modelo del esquema esté en una de las dos listas, el rechazo de las relaciones de un modelo global hacia uno de inquilino y el `statement_timeout` de cada transacción. Las llamadas encadenadas se buscan también en el código, en `spaces/client-guard.spec.ts`.)
  - Un helper en `common/testing.ts` para correr specs dentro de un espacio; `app.module.spec.ts` (middleware). (Hecho: `inSpace`, `inRequest`, `spaceGuard`, `fakeTenantPrisma` y `withFakeDatabase`, explicados en CONTRIBUTING; `app.module.spec.ts` prueba el orden del middleware y un contexto por petición.)
  - e2e de las 4 rutas multipart, que comprueba el `spaceId` correcto en la escritura (S5). (Hecho en `e2e/tests/uploads-space.spec.ts`, de una vez por nginx y en trozos de hasta 16 KB cada 5 ms directo al API, porque nginx junta el cuerpo; la ruta de la IA, sin proveedor en la pila, se prueba con su 422.)
  - Spec de inventario: toda ruta con `FileInterceptor` o `FilesInterceptor` termina sus interceptores con `SpaceContextInterceptor` (`@Uploads`). Opcional: una regresión con subida lenta en trozos (16 KB cada 5 ms reprodujo la pérdida en S5; un cuerpo chico enviado de una vez nunca). (Hecho en `spaces/route-inventory.spec.ts`, que comprueba también que las rutas `@Public` sean solo el login, el health y las dos de la marca. La regresión con subida lenta está en el e2e de arriba.)
  - `security-headers.spec.ts:98` sigue respondiendo 200 sin sesión. (En la pila e2e local, con `chromium`.)
  - db-spec:
    - los que porta S1 ([`docs/multi-tenant-spikes.md`](multi-tenant-spikes.md)): mismo pid y txid entre `tx` y el cliente inyectado, lo escrito sin commit visible para el cliente inyectado, rollback de lo escrito con él, P2028 para el trabajo diferido y profundidad de redirección 1 (`database/tenant-context.db-spec.ts`, etiqueta `tenant`);
    - los creates anidados toman `spaceId` (`database/guc-defaults.db-spec.ts`, etiqueta `guc`, como los dos siguientes);
    - `set_config` es local y no se filtra por las conexiones del pool: con `connection_limit=1`, el GUC es NULL en un backend nuevo y `''` (no NULL) en el mismo backend después del commit, lo que justifica el `NULLIF` de las secciones 2 y 3.5;
    - el `column_default` de `spaceId` en cada tabla de inquilino es el texto canónico (S3), para que una tabla olvidada dé un mensaje claro;
    - el candado consultivo y la importación no se bloquean entre sí (`tenant-context.db-spec.ts`: un alta no espera a una importación que tiene sus números reservados).
    - (Hecho, además, en `tenant-context.db-spec.ts`: una sentencia que dura más que el tiempo de su transacción se corta, a más tardar, ese tiempo después de empezar, y devuelve la conexión, cada transacción tiene el `statement_timeout` que le toca, y una llamada redirigida a `tx` también rechaza las relaciones de un modelo global hacia uno de inquilino.)
  - Test o lint de las firmas: `PrismaService`, `PrismaClient` y `Prisma.TransactionClient` solo aparecen en los archivos permitidos. (Hecho con un spec, `spaces/client-guard.spec.ts`, que busca esos identificadores, y `ScopedPrisma`, en el código y no en comentarios ni textos; la lista de archivos permitidos está en el spec.)

**Criterios de aceptación**
- [x] Las pruebas unitarias y e2e (2 workers) están en verde. (En local: `npm test` y `npm run test:db` en verde, y `chromium` pasó 54 de 54 con 2 workers y sin reintentos el 2026-12-14, también después de los arreglos de la revisión. En GitHub Actions, los 7 checks del PR de 1C, el 2026-12-15.)
- [x] Una consulta de inquilino sin contexto lanza un error. (`prisma-extension.spec.ts` y `current-space.spec.ts`; contra PostgreSQL, una escritura sin contexto falla además por el default, en `guc-defaults.db-spec.ts`.)
- [x] El pool no se agota durante la corrida e2e. (En la corrida local de `chromium` del 2026-12-14, con 2 workers, el log del API no tiene ningún aviso ni error: ni P2024, ni P2028, ni 57014, que `PrismaExceptionFilter` registra como aviso, ni P2011. En GitHub Actions, `chromium` también pasó con 2 workers el 2026-12-15; la CI solo publica el log del API si el job falla.)
- [x] La pantalla de login carga la marca sin sesión. (En local: `GET /api/branding` y `GET /api/branding/logo?v=<hash>` responden 200 sin sesión, con el logo como `image/png`. Lo prueban `app.http.spec.ts` (`GET` y `HEAD /api/branding` sin sesión, sobre el `AppModule`), `branding.db-spec.ts` (el logo por su hash, sin espacio en el contexto) y `e2e/tests/uploads-space.spec.ts` (`/api/branding/logo?v=` sin sesión), que también pasaron en la CI del PR de 1C.)
- [x] El spec de inventario de las rutas multipart pasa. (`spaces/route-inventory.spec.ts`, dentro de `npm test`.)

**Riesgos.**
- Agotamiento del pool: S4 midió que el pool no es el cuello de botella con 5, 10 o 20 conexiones. Se fija `connection_limit=10` y `pool_timeout=10` en las URLs (1A; se cambian con `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT`), `maxWait` igual a `pool_timeout` y lecturas agrupadas.
- Pérdida del contexto ALS: el re-ingreso en la forma de suscripción después de multer, nada de ALS en los callbacks de multer y el contexto explícito en los temporizadores.
- Fricción de tipos: los tipos acotados de arriba.

**Tamaño.** L: 124 llamadas a Prisma en 22 archivos, 9 transacciones, 5 sentencias SQL crudas y unos 30 specs cuyos mocks cambian.

#### 1D: roles, membresías, permisos 1:1 y protección de cuentas globales (L)

- **Base de datos.** Migración `*_roles_memberships` (6.1, paso 3, con el cast a `text`). (Hecho: `20261215120000_roles_memberships`. Los permisos de un rol de sistema quedan vacíos en su fila, porque el trigger no dejaría corregirlos después: salen de `SYSTEM_PERMISSIONS`, en `common/permissions.ts`. La migración copia el `active` de la v1 a la membresía y deja `User.active` como estaba. Membership a User es `ON DELETE CASCADE`, como UserPreference; a Space y a SpaceRole, RESTRICT. Membership no tiene un índice que empiece por `spaceId`: con un solo espacio no hace falta, y la fase 2 puede agregarlo con los espacios.)
- **API**
  - **`AuthUser`** (`common/auth.ts:17-27`, la interfaz y `authUser()`) pasa a ser `{id, username, name, superadmin, space, role, spaceRole, permissions, viaSuperadmin}`.
    - **Compatibilidad:** `role` queda como campo derivado (`systemKey`: `ADMIN`, `AGENT`, o `null` en un rol personalizado) en el login, en `/auth/me` y en `GET /users`, y se acepta como alias de entrada.
    - El objeto completo viaja en `spaceRole {id,name,systemKey}`.
    - (Hecho. Para un superadmin sin membresía, `spaceRole` es null y `role`, `ADMIN`. `space` solo es null en una instalación sin espacio por defecto.)
  - **`JwtGuard`** carga el usuario, su membresía con el rol y el espacio en una sola consulta, bajo `forUser`. El espacio implícito es la única membresía usable del usuario. Si no tiene ninguna, responde 401, como ante una sesión terminada. Un superadmin sin membresía entra al espacio por defecto con todos los permisos y `viaSuperadmin`. (Hecho en `spaces/access.ts`: `spaceAccess`, que comparten el login, `JwtGuard` y el latido de SSE. Es una sola consulta de Prisma, que en la base son cuatro SELECT en un lote, después del `set_config`; la de un superadmin sin membresía usable lee además el espacio. Usable es una membresía activa, sin baja y de un espacio activo. Si un usuario tiene varias, algo que hoy solo se hace a mano en la base, entra al espacio por defecto si es uno de ellos, y si no al de menor id, hasta que la fase 2 le deje elegir. Un superadmin con la membresía desactivada también entra: "Desactivar" no lo deja fuera, y solo otro superadmin puede hacerlo.)
  - **`PermissionsGuard`** reemplaza a `RolesGuard` (:95-106) y deniega por defecto. Los decoradores son `Public`, `NoSpace`, `Member`, `Permission`, `AnyPermission` y `Superadmin`. (Hecho, con uno más que este plan no nombraba: `SpaceAdmin`, para las dos rutas del logo, que la matriz reserva al rol de sistema Administrador o al superadmin y que ningún permiso cubre; sirve también para `GET /audit`, en la fase 5. El decorador de la ruta gana al del controlador, y dos en la misma ruta lanzan un error al cargar el API: solo valdría uno, y el otro parecería una comprobación que no está. Una ruta sin decorador responde 403 a todos, también a un superadmin, y queda en el log como error.)
  - Se anotan las ~60 rutas según la sección 4, con las implicaciones entre permisos. El texto del 403 sigue siendo el de la v1. (Hecho: las implicaciones se aplican al leer los permisos de un rol, `rolePermissions`.)
  - `session-token.ts`: se quita el claim `role`, y se siguen aceptando los tokens viejos que lo traen.
  - `users/admins.ts:9`: `workingSpaceAdmin(spaceId)` y `WORKING_SUPERADMIN`.
  - **`users.service.ts`**
    - Lista a través de Membership con `removedAt` nulo (:64).
    - El alta (:69) reserva el id con `nextval`, crea el User con `createMany` (sin RETURNING) y la Membership, todo en una `tenantTransaction`.
    - Los cambios de rol y de estado actúan sobre la membresía (:81-118), bajo `pg_advisory_xact_lock(7310, spaceId)`. Desactivar o cambiar de rol sigue aplicando `END_SESSIONS`, como en la v1, hasta la fase 2.
    - `roleOf` pasa a ser `membershipOf`.
    - Asignar a un usuario `isAssistant` un rol distinto de Agente responde 409.
    - Los DTOs aceptan `roleId` y el alias `role`. (Si vienen los dos, vale `roleId`.)
    - (Hecho. La regla de `User.active`: en falso deja al usuario fuera de toda la instalación. "Desactivar" escribe solo `Membership.active`. "Activar" escribe `Membership.active` y, si `User.active` era falso, como en un usuario que la v1 dejó inactivo, también lo quita; eso último es una edición de la cuenta global, y responde 403 si el usuario es superadmin o tiene membresías en otros espacios. El `active` que responde `GET /users` es verdadero solo si los dos lo son. Alta y reglas de la cuenta están en `users/accounts.ts`: `createAccount`, `refuseProtectedAccount` y `otherSpacesOf`.)
    - `GET /roles` de solo lectura (`@Member`).
  - **Protección de cuentas globales** (sección 4; Q5, decidido el 2026-12-15 con su default):
    - `PATCH /users/:id` responde 403 si intenta editar la contraseña, el nombre o el `active` global de un superadmin o de un usuario con membresías en otros espacios, o el rol o el estado de la membresía de un superadmin, salvo que quien actúa sea superadmin.
    - Los nombres de usuario reservados del `.env` reciben el 409 genérico.
    - Esta regla de Q5 deja de esperar a la fase 4.
    - (Hecho en `refuseProtectedAccount`, con el 403 «Solo un superadministrador puede cambiar esta cuenta.». Cuenta como edición todo campo que se envía, aunque traiga el valor que ya tenía. Las membresías en otros espacios cuentan en cualquier estado. La regla vale también para la cuenta propia: quien administra un espacio y está en otros no cambia su nombre desde Usuarios; su contraseña la cambia en Mi cuenta. `otherSpacesOf` cuenta las membresías ajenas con SQL crudo, sin filtro de espacio y solo como un número: 1F lo reemplaza por `app_user_other_spaces`.)
  - **Login** (`auth.service.ts:61-73`):
    - Una sola consulta trae el usuario y sus membresías antes de bcrypt.
    - `usable = user.active && passwordHash && (isSuperadmin || al menos una membresía usable)`.
    - En cualquier otro caso responde el mismo 401, con el mismo trabajo de bcrypt (`DUMMY_HASH`, :21).
    - `User.active` es un bloqueo global; "Desactivar" en un espacio actúa sobre la membresía.
    - (Hecho, con un cambio: antes de bcrypt se lee solo la cuenta, por su nombre y bajo `allSpaces`, y las membresías después de comprobar la contraseña, con `sessionUser`, la misma consulta de `JwtGuard`. Con una sola consulta, Prisma hacía cuatro SELECT para quien tiene una membresía y uno para un nombre que no existe: el 401 de este llegaba unos 2 ms antes y decía qué usuarios hay, algo que en la v1 no pasaba. Ahora todo nombre cuesta un SELECT y un bcrypt. A quien no tiene un espacio donde trabajar se le compara su propio hash, del mismo costo, en lugar de `DUMMY_HASH`: recibe el mismo 401, y la lectura de más solo ocurre con su contraseña correcta.)
  - `GET /users` responde `{id,name}` a quien no tiene `usuarios.gestionar`. `pdf-export.ts:109` resuelve `createdBy` solo entre los miembros del espacio.
  - **`seed.service.ts`**: `seedAdmin` (:100), que pasa a ser `seedSuperadmin`, y `seedAssistantUser` (:77) según la sección 6.1, con espacio por defecto, reglas de adopción y sin tumbar el arranque. (Hecho. Los pasos van en este orden: los módulos de una instalación nueva, antes de crear ningún usuario, porque un arranque cortado después la dejaría con usuarios y sin módulos para siempre; los roles y el SLA de cada espacio; el asistente; y el superadmin al final, porque devolver al asistente a Agente puede dejar a la instalación sin administrador. Cada paso de usuarios es una transacción bajo el candado de los administradores, y si falla se deshace, queda en el log como error y el arranque sigue. Si el usuario de `MCP_USERNAME` pertenece a otro espacio, no se adopta. Si ya existía y no era el asistente, se adopta, y un aviso en el log dice que perdió su contraseña o su rol: `MCP_USERNAME` puede nombrar por error la cuenta de una persona. Al cambiar `MCP_USERNAME`, el seed le quita `isAssistant` al que lo era antes en el espacio por defecto, que sigue como Agente; sin eso, el 409 de otro rol lo dejaría así para siempre. Con `MCP_PASSWORD` vacía no toca a nadie. Las filas `seed.*` de auditoría llegan con 1E.)
  - `env-check.ts:69-77`: el comentario y el mensaje dicen "superadministrador".
- **Web**
  - `core/api.ts`: los tipos `Permission`, `AuthUser` con `permissions` y `spaceRole`, y `User.spaceRole` (la fila de la lista de usuarios, `User extends AuthUser`, api.ts:22).
  - `core/auth.ts:41`: `isAdmin` pasa a ser `can(p)`. (Hecho, y además `isSpaceAdmin()`, para la pestaña Logo: el mismo requisito que `@SpaceAdmin`. Una sesión guardada por la web anterior, que no trae `permissions`, usa los de su `role` hasta que la web relee la sesión al cargar.)
  - **Llamadas:**
    - `settings.ts:105-118`: cada pestaña declara su permiso, así Administrador y Agente ven las mismas pestañas que hoy;
    - `reminders-panel.ts:137`;
    - `ticket-filters.ts:253`;
    - `ticket-reply.ts:79,85`.
  - `users-tab.ts` mantiene "Hacer agente/administrador", ahora asociado a los ids de los roles de sistema. Con un solo espacio, la fila del superadmin conserva la etiqueta de su rol en el espacio (Administrador, como hoy en `users-tab.ts:109` con `core/ui.ts:28-31`); "Superadmin" se muestra solo cuando hay más de un espacio. Quien no es superadmin ve esa fila sin acciones (Q5, decidido el 2026-12-15 con su default). (Hecho: la columna Rol muestra el nombre del rol de cada fila, y la web envía `roleId`. `GET /users` responde además `assistant`, y la fila del asistente no ofrece cambiar el rol, que el API rechaza.)
- **Pruebas**
  - Reescribir `common/auth.spec.ts`: la guarda, más la tabla completa del inventario. (Hecho: `INVENTORY`, con el requisito de cada ruta.)
  - **Actualizar** los specs que dependen de `role` o de `RolesGuard`:
    - API: `session-token.spec`, `users.controller.spec`, `auth/auth.controller.spec.ts:33-39,86-106,156,175,240,264,442-490` (el fake, el claim `role` del token y los `AuthUser`), `app.module.spec.ts:57-65` (orden de guardas con `PermissionsGuard`), `seed.service.spec:9-238`, `app.http.spec:39-51,142-191`, `env-check.spec` (por el texto del mensaje, no por `role`), `common/throttle.spec.ts:40-41,235`, `events/events.controller.spec.ts:55` y `preferences/preferences.controller.spec.ts:11-12`.
    - Web: `core/auth`, `catalogs`, `reminders`, `unsaved-changes`, `layout/reminders-panel`, `layout/shell`, `settings/named-catalog-tab`, `settings`, `users-tab`, `tickets/ticket-filters`, `tickets/ticket-reply` y `tickets` (`*.spec.ts`).
    - Una fábrica compartida de usuario de prueba con membresía y permisos (`common/testing.ts` y `web/src/app/testing`). (Hecho: `testUser`, `storedUser` y `storedMembership` en el API, con `fakeAccounts` de `users/testing.ts` para las tablas de usuarios en memoria; `sessionUser` y `listedUser` en `testing/users.ts` de la web.)
  - **Nuevas:**
    - un admin de espacio no puede resetear, renombrar, desactivar ni degradar al superadmin (unitaria y e2e; Q5, decidido el 2026-12-15 con su default). (Hecho: `users.controller.spec.ts` y `e2e/tests/roles-space.spec.ts`, que prueba además que un superadmin sí puede);
    - un usuario sin membresías usables recibe el 401 idéntico (amplía `auth.controller.spec.ts:118-130`);
    - sin ningún superadmin que pueda entrar, el seed vuelve superadmin al admin del `.env` desactivado, conserva su contraseña y termina sus sesiones; con un superadmin que puede entrar, no toca nada; sin `ADMIN_PASSWORD`, solo avisa (las filas `seed.*` de auditoría llegan con 1E);
    - el seed devuelve a Agente al asistente al que le cambiaron el rol, y le quita la marca al que lo era antes de cambiar `MCP_USERNAME`; el API responde 409 a otro rol para un `isAssistant`;
    - el seed rechaza adoptar a un usuario con membresías en otro espacio (db-spec con un segundo Space insertado a mano). (Hecho en `accounts.db-spec.ts`, con el alta, el último administrador con dos ediciones a la vez y dos arranques a la vez);
    - la migración corre sobre el fixture v1. (Hecho en `migrations.db-spec.ts` y en la suite `upgrade`, que en `accounts.spec.ts` comprueba también que una sesión abierta en la v1 sigue abierta. La CI suma una pasada con la variante `no-active-admin`, la de la recuperación);
    - los invariantes de membresías; en el mismo PR, `users` de `e2e/scripts/upgrade-invariants.sql` lee el rol de la membresía, como pide su encabezado. (Hecho; los triggers, las claves y lo que se lee bajo `forUser` y `allSpaces`, en `memberships.db-spec.ts`.)
  - Las pruebas e2e `roles.spec`, `sessions.spec` y `login.spec`, junto con `e2e/support/api.ts`, pasan **sin cambios** gracias al campo `role` derivado. Su migración a la forma nueva va en la fase 4.
- **Documentación.** README "Actualizar": qué hace el seed cuando ningún superadmin puede entrar. (Hecho, y además: en "Usuarios y roles", el superadministrador y cómo recupera su contraseña desde el servidor, porque ningún administrador puede ponerle otra; y en CONTRIBUTING, los permisos, los decoradores y dónde va una ruta nueva.)

**Criterios de aceptación**
- [x] El test de inventario pasa y cada ruta tiene metadatos. (`INVENTORY` de `common/auth.spec.ts`, dentro de `npm test`: compara el requisito de cada ruta con la lista, y falla si una ruta no dice quién puede usarla.)
- [x] Todas las pruebas e2e existentes pasan sin cambios. (Ningún spec de `e2e/tests` que ya existía cambia, ni `e2e/support/api.ts`; lo nuevo va en `roles-space.spec.ts`, `fresh/accounts.spec.ts` y `upgrade/accounts.spec.ts`. De la suite `upgrade` cambian `upgrade-invariants.sql` (arriba) y `support/upgrade.ts`, que calcula cómo quedan las cuentas después del arranque. En local, el 2026-12-15, en verde: `chromium` (61 pruebas, con 2 workers y sin reintentos), `fresh` con `entrypoint-check` y `upgrade` con el respaldo tal cual, que incluye `stack:backup-check`, y con las variantes `env-admin-inactive`, `env-admin-agent`, `no-active-admin` y `many-cases`. Falta la corrida en GitHub Actions.)
- [x] Un token emitido por la v1 sigue funcionando. (`common/auth.spec.ts`, `session-token.spec.ts` y `app.http.spec.ts`, sobre el `AppModule`; y `upgrade/accounts.spec.ts`, con un token de cada usuario firmado como los de la v1 antes de actualizar.)
- [x] Después de actualizar, cada usuario v1 tiene el rol equivalente. (`migrations.db-spec.ts`, y en la suite `upgrade` los invariantes y `accounts.spec.ts`: lo que guarda la base, lo que responde `GET /users` y la sesión con la que entra cada uno.)
- [x] Un Administrador del espacio no puede tomar la cuenta del superadmin (Q5, decidido el 2026-12-15 con su default). (`users.controller.spec.ts` y `e2e/tests/roles-space.spec.ts`: nombre, contraseña, estado y rol responden 403, y la sesión del superadmin sigue abierta. Mientras la instalación no tiene superadmin, esta protección no existe: ver Riesgos.)

**Riesgos.**
- El choque de nombres entre el enum y el modelo: el modelo se llama SpaceRole y la migración usa el truco del renombre.
- La invariante de "último administrador" pasa a ser por espacio.
- Reactivar en la actualización al admin del `.env` que un administrador había cerrado: solo ocurre si no queda ningún Administrador activo, que es la regla de recuperación de la v1; termina sus sesiones, queda auditado (`seed.superadmin_restored`) y la sección "Actualizar" del README lo avisa. Si queda otro Administrador, la cuenta no se toca y la instalación queda sin superadmin hasta que el operador cambie `ADMIN_USERNAME`. Adoptar a un usuario de otro espacio: lo impiden las reglas de adopción y su db-spec.
- Una instalación sin superadmin (la tercera fila de la tabla de 6.1): un Administrador puede ponerle una contraseña a la cuenta de `ADMIN_USERNAME`, activarla y pasarla a Administrador, y el siguiente arranque la hace superadmin con una contraseña que él conoce. No se bloquea, porque recuperar la contraseña del superadmin cuando queda otro Administrador ("Usuarios y roles" del README) pasa por ahí. "Actualizar" del README pide arreglar `ADMIN_USERNAME` cuanto antes y dice por qué.

**Tamaño.** L: 6 archivos importan `Role` (5 de código y un spec), unas 60 rutas, el seed, users, unas 8 llamadas en la web y unos 30 specs.

#### 1E: AuditLog, escritura (M)

- **Base de datos.** (Hecho: `20261215140000_audit_log`. Además de los triggers de inmutabilidad, uno de INSERT rechaza con 42501 una fila con `spaceId` NULL de quien no es el dueño de la tabla: antes de RLS, es lo que hace que las filas globales entren solo por `audit_insert_global`. El `search_path` de la función se fija al esquema de la instalación, que puede no ser `public`. `db-roles` da EXECUTE a `app_*` y a `audit_insert_global` por su nombre, así que las funciones de 1F no necesitan cambios ahí.) Migración `*_audit_log` (6.1, paso 4). `ensureDbRoles` revoca UPDATE, DELETE y TRUNCATE sobre la tabla. También, en cada arranque y antes del `GRANT EXECUTE` al rol de la app, `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC` y `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` (3.6, Permisos): un respaldo con `--no-privileges` restaurado le devuelve EXECUTE a PUBLIC sobre `audit_insert_global`, y otro rol del clúster podría escribir filas globales de AuditLog. `checkAppRole` falla si PUBLIC tiene EXECUTE sobre una función del esquema.
- **API**
  - `AuditModule`, con `AuditService.record(tx, …)` y `recordDetached(…)`. El actor sale del store de ALS. Los detalles se sanean. (Hecho: `api/src/audit/`. Las acciones son una unión tipada en `actions.ts`; el store lleva además `actor` y `userAgent`. Lo de `recordDetached` se escribe en orden y de a uno, con una sola conexión del pool, y el API espera hasta 3 s a lo que falte al detenerse, antes de cerrar las conexiones.)
  - Las filas globales van por `audit_insert_global`.
  - La extensión bloquea las actualizaciones y los borrados de AuditLog.
  - **Atomicidad:** cada cambio y su fila de auditoría van en la misma `tenantTransaction`. Estos puntos hoy no están en una transacción:
    - `settings.service.ts:63`. `PUT /settings/reminders`, que hoy hace dos escrituras separadas (`setStaleHours` y `setPromiseSoonDays`), pasa a una sola transacción;
    - `branding.service.ts:66,72`;
    - `modules.service.ts:71,81`;
    - `named-catalog.ts:179,189,205`;
    - `users.service.ts:74,106`;
    - `tickets.service.ts:162` (`DELETE /tickets/:id`).
  - Ya están en una transacción y solo suman su fila de auditoría a la misma `tenantTransaction`: `sla.service.ts:30` (hoy un `$transaction` en lote, que pasa a una transacción interactiva) y `ai.service.ts:124-152`.
  - La importación audita dentro de su transacción. Las exportaciones auditan después de generar el archivo.
  - **Logins fallidos** (sección 5): el resumen con hash para usuarios inexistentes y el tope por minuto. (Hecho: `auth/login-audit.ts`. La huella es un HMAC con una clave derivada de `JWT_SECRET`, para que una copia de la base no permita probar una lista de nombres. El tope es de 30 filas por minuto de cada tipo, para que una avalancha de nombres inventados no tape los fallos de los usuarios que existen, y el resto queda en una fila `auth.login_failed_summary` del actor `system`. El actor de un fallo es `anonymous`: el usuario va en `target` y en los detalles. `auth.username_locked` y `auth.address_blocked` se anotan solo cuando el intento falla de verdad, porque los dos contadores suman cada intento antes de comparar la contraseña.)
  - **Puntos de escritura:**
    - auth: `auth.service.ts:61-73,85-98`, `login-failures.ts:48` y `address-failures.ts:53`;
    - usuarios y membresías;
    - catálogos, con `audit.entity` en las reglas de `named-catalog.ts`;
    - configuración;
    - datos: `transfer.controller.ts:60,66` y `dashboard.controller.ts:21,33`;
    - `ticket.deleted`;
    - los eventos del seed.
- **Pruebas**
  - db-spec:
    - UPDATE, DELETE y TRUNCATE se rechazan para `support_app` **y** para el dueño;
    - con `session_replication_role=replica` siguen bloqueados (`ENABLE ALWAYS`);
    - `support_app` no puede insertar filas globales fuera de la función;
    - después de restaurar un respaldo con `--no-privileges` y de un arranque, PUBLIC no tiene EXECUTE sobre `audit_insert_global`, y un rol del clúster que no es el de la app no puede llamarla.
  - Unitarias:
    - una escritura que falla (por ejemplo, un 409) no deja fila de auditoría;
    - las filas de IA no contienen la clave ni `keyHint`;
    - un login fallido sigue el mismo camino y no se espera, exista o no el usuario; las copias por espacio de Q4 se escriben en segundo plano y no cambian el tiempo de respuesta;
    - el usuario intentado inexistente no se guarda en texto plano;
    - el tope por minuto genera la fila de resumen.
  - e2e. (No estaban en el plan: `tests/audit.spec.ts`, la fila que deja cada acción de un administrador a través de nginx, y que un cambio rechazado no deja ninguna; y `database-rules.spec.ts` en `fresh` y `upgrade`, que intenta cambiar, borrar y vaciar la auditoría como el rol del API y como el dueño, y lee la fila del seed.)
- **Documentación.** (Hecho: en el README, "Auditoría", con cómo leerla por SQL hasta la fase 5 y cómo exportarla, y los avisos en las dos formas de restaurar; y en CONTRIBUTING, cómo se registra un evento. La carga de "Pasar a Docker los datos de la base de desarrollo" usa `pg_dump --disable-triggers`, que deja los triggers de AuditLog encendidos, pero ya no `ENABLE ALWAYS`: el README los repone con un comando.)

**Criterios de aceptación**
- [x] Cada acción listada escribe su fila, más las copias por espacio que indica la sección 5, con su actor y su espacio. (Las acciones de esta fase están en `audit/actions.ts`: las de la consola, los roles y los espacios llegan con las suyas, y `auth.space_entered`, con la 2. Las prueban los specs de cada servicio; con el rol del API, `audit.db-spec.ts`, `accounts.db-spec.ts` y `config-audit.db-spec.ts`; y en la pila, `tests/audit.spec.ts`, con quién, dónde, desde qué dirección y con qué navegador.)
- [x] Las pruebas de inmutabilidad pasan. (`audit.db-spec.ts`, y en la pila, `database-rules.spec.ts`, también con `session_replication_role = replica`.)
- [x] `PUT /settings/reminders` es atómico. (`config-audit.db-spec.ts`.)

**Riesgos.**
- El volumen: el tope de logins fallidos, los 429 sin auditar y los índices por `(spaceId, createdAt)`. No hay retención en la v2.0.0 (Q17).
- `pg_restore --clean` reemplaza la tabla, y un superusuario puede deshabilitar los triggers: ambos casos se documentan, y una cadena de hashes queda como posible mejora futura. (Hecho: README, "Seguridad" y "Auditoría". Los pasos de "Restaurar" se corrieron sobre una v1 actualizada: la auditoría vuelve a la del respaldo, sus triggers siguen `ENABLE ALWAYS` y la suite `upgrade` pasa después.)
- Dos ediciones de lo mismo a la vez. Si la segunda lee el valor de antes mientras la primera no termina, y devuelve lo que esta cambió, no ve ninguna diferencia: no deja fila, y la última de la auditoría contradice a la base. (Hecho: `lockEdit`, en `spaces/edit-lock.ts`, toma un candado consultivo, `pg_advisory_xact_lock(7313, …)`, antes de leer lo que se va a cambiar, y las ediciones de una misma entrada de un catálogo, de un usuario, del logo, los recordatorios, el SLA o la IA de un espacio van una después de la otra. Una fila de configuración puede no existir todavía, así que no sirve bloquear la fila. `concurrent-edits.db-spec.ts` hace dos ediciones opuestas a la vez de cada una: las dos dejan su fila, y la última dice lo que hay en la base. Con el mismo candado, activar dos proveedores de IA a la vez deja activo uno solo.)
- Un ingreso que termina en un error de la base. Cuenta como fallido antes de consultarla, así que puede ser el que bloquea al usuario o a la dirección: `LoginAudit.broken` anota ese bloqueo, con la huella del nombre, aunque nadie sepa si la contraseña era la correcta. El API rechaza con un 400, antes de contarlo, un usuario con caracteres que PostgreSQL no admite (NUL o medio par sustituto), que antes terminaba en un 500. (Hecho: `auth.controller.spec.ts` y `app.http.spec.ts`.)

**Tamaño.** M: unos 22 puntos de escritura.

#### 1F: Row-Level Security (M)

- **Base de datos.** Migración `*_row_level_security` (sección 3.5): las funciones `STABLE`, las políticas por comando, la RLS de User, las ramas extra de Membership y SpaceRole solo en SELECT, `app_user_other_spaces` y el trigger de banderas de User. Las funciones `app_*` y `app_user_other_spaces` (SECURITY DEFINER) quedan bajo el `REVOKE … FROM PUBLIC` de cada arranque y su `GRANT EXECUTE` al rol de la app (3.6, Permisos; 1E): la migración no basta, porque un respaldo con `--no-privileges` no guarda sus REVOKE. (Hecho: `20261215160000_row_level_security`. `db-roles` no cambió: da EXECUTE a `app_*` por su nombre.)
  - **Migraciones que cambian datos.** Corren como el dueño, y `FORCE` lo alcanza si no es superusuario: no vería ninguna fila. Una migración futura que cambie los datos de una de estas tablas quita `FORCE` al empezar y lo vuelve a poner al final (CONTRIBUTING). Por lo mismo, un dueño así necesita BYPASSRLS para `pg_dump`, y `SET app.console = 'on'` para cambiar un usuario a mano (README).
  - **Otro rol que lee las tablas** (uno para informes) no tiene EXECUTE sobre las funciones de las políticas: recibe un 42501 hasta que se le da BYPASSRLS (README y CHANGELOG).
- **API**
  - `otherSpacesOf` (`users/accounts.ts`, 1D) pasa a llamar a `app_user_other_spaces`: con las políticas, su SQL crudo ya no ve las membresías de otros espacios y contaría cero, es decir, dejaría de proteger esas cuentas. (Hecho.)
  - El seed marca `isSuperadmin` e `isAssistant` dentro de `withSpace` (1D), no en `asConsole`: el trigger de banderas de User y la política de UPDATE tienen que aceptar ese contexto, o el seed tiene que pasar al de consola para esa escritura. `markUser` de `e2e/support/accounts.ts` las cambia como dueño de las tablas, con un UPDATE a mano. El README ("Usuarios y roles") hace lo mismo para recuperar la cuenta del superadmin (`isSuperadmin`) y para quitar la marca del asistente (`isAssistant`): quien opera el servidor corre ese UPDATE desde `psql`, como `support` y sin contexto, y un trigger también se dispara para el dueño de las tablas. El trigger tiene que admitirlo (por ejemplo, aplicándose solo al rol de la app), o esos textos cambian en 1F. (Hecho: el seed usa `withSpace(id, fn, { console: true })`, y el trigger deja pasar al dueño de la tabla. Los textos del README no cambiaron.)
  - Con las políticas, `allSpaces()` pasa a ser de solo lectura en la base, y `forUser` y `asConsole` (creados en 1C) habilitan sus ramas de RLS. El test de llamadores permitidos (3.5) pasa a ser obligatorio. (Hecho: `spaces/context-callers.spec.ts`.)
  - Verificar que BrandingService siga sin usar `allSpaces`. (Hecho: lo comprueba el mismo test.)
  - Desde 1C, fuera de una transacción, `TenantPrisma` corre los modelos globales (User, Space, InstanceSetting) sin `set_config`: hoy `asConsole` no llega a la base en el seed, y el cambio de la propia contraseña lee y escribe User sin `app.user_id` (las lecturas de User del login y de `JwtGuard`, bajo `allSpaces` y `forUser`, sí nombran su contexto desde 1D). Con RLS en User, la extensión tiene que nombrar el contexto también para los modelos globales (en un lote, como los de espacio), o esas lecturas y escrituras fallan. (Hecho.)
  - **Encontrado al medir:** el dashboard y las exportaciones fallaban con más de unos 8 000 casos (SQLSTATE 54001, "stack depth limit exceeded"), también sin RLS y desde 1B: con las FKs compuestas, Prisma busca las filas de cada caso con una lista de pares `(ticketId, spaceId)`, que PostgreSQL lee como una condición por caso. `everyCase` (`tickets/every-case.ts`) los lee de mil en mil, en una transacción REPEATABLE READ. La importación buscaba igual la empresa de cada caso ya guardado, y con miles de empresas distintas le pasaría lo mismo: ahora lee el id y toma el nombre del catálogo.
- **Pruebas** (db-spec como `support_app`, generadas desde la lista de tablas). (Hecho: `rls.db-spec.ts`. Los demás db-spec que pasan por los servicios del API usan el mismo rol, `apiUrl()` de `database/testing.ts`.)
  - un control de catálogo: toda tabla con `spaceId`, y también User, tiene `relrowsecurity`, `relforcerowsecurity` y sus políticas;
  - después de restaurar un respaldo con `--no-privileges` y de un arranque, PUBLIC no tiene EXECUTE sobre ninguna función del esquema, y el rol de la app sí sobre las suyas;
  - sin GUC se ven 0 filas y el INSERT falla;
  - el espacio A no puede leer, actualizar ni borrar filas del espacio B;
  - `WITH CHECK` rechaza un `spaceId` ajeno;
  - bajo `allSpaces`, el INSERT, el UPDATE y el DELETE fallan en las tablas de espacio (en la base, el UPDATE y el DELETE no alcanzan ninguna fila; el error lo da la extensión);
  - bajo `forUser`, no se pueden modificar membresías ni roles de otros espacios;
  - User: un `findMany` sin filtro solo devuelve al propio usuario, a los miembros del espacio y a los superadmins; un admin de espacio no puede hacer UPDATE de un superadmin (Q5, decidido el 2026-12-15 con su default) ni de un usuario de otros espacios; el alta sin RETURNING funciona;
  - un `EXPLAIN` de la lista de casos bajo RLS muestra un Index Scan sobre `(spaceId, …)`;
  - el trigger de banderas de User: rechaza un cambio de `isSuperadmin` o de `isAssistant` del rol de la app en el contexto de una petición, y admite los del seed y los dos UPDATE a mano del README, como `support` y sin contexto;
  - el mapeo de 42501 con una violación de RLS real;
  - el alcance de SELECT e INSERT en AuditLog;
  - los creates anidados y el SQL crudo del renombre de empresas respetan el espacio.

**Criterios de aceptación**
- [x] Las suites e2e y upgrade están en verde con RLS activo. (En local, el 2026-12-15, con el API conectado como `support_app`, en verde: `chromium` (64 pruebas), `fresh` con `entrypoint-check`, y `upgrade` con el respaldo tal cual, que incluye `stack:backup-check`, y con las variantes `env-admin-inactive`, `env-admin-agent`, `no-active-admin` y `many-cases`. En `fresh` y `upgrade`, `database-rules.spec.ts` comprueba que RLS está puesta en cada tabla y que alcanza al rol del API. Falta la corrida en GitHub Actions.)
- [x] El control de catálogo falla a propósito cuando una migración de prueba agrega una tabla sin proteger. (`rls.db-spec.ts`, con una tabla nueva dentro de una transacción que se deshace: dice cuál es y qué le falta. Su prueba del catálogo compara además la lista de la base con la del API.)
- [x] El `EXPLAIN` confirma el uso de índices. (`rls.db-spec.ts`: la sentencia de la lista tal como la escribe Prisma, con el rol del API y 12 000 casos en dos espacios, usa un Index Scan que empieza por `spaceId`.)

**Riesgos.**
- Un contexto olvidado en un camino de producción ahora falla cerrado: lo cubren la cobertura de 1C y las pruebas e2e.
- El rendimiento: funciones inlineables e índices por `spaceId`. (Medido con 20 000 casos inventados, 12 000 en un espacio y 8 000 en otro, como `support_app`, medianas sin y con las políticas: la primera página de la lista, 28 y 33 ms; con el filtro de estado, 20 y 29; con una búsqueda de texto, 50 y 67; un caso por su código, 7 y 7; la campana, 76 y 87; el dashboard de los 12 000 casos, 1 139 y 1 127; las filas de una exportación de los 12 000, 1 648 y 1 603.)
- Las estadísticas de las tablas. Sin ellas, PostgreSQL espera una fila donde la política deja todas, y vuelve a contar las observaciones por cada caso: con la variante `many-cases` recién actualizada, la lista pasaba de los 30 s y una prueba de `upgrade` fallaba, hasta que autovacuum las calculaba, alrededor de un minuto después. Por eso la migración termina con `ANALYZE`, y el README lo corre también al restaurar. (Hecho: con autovacuum apagado, la lista tarda unos 60 ms después de actualizar, y `migrations.db-spec.ts` exige las estadísticas. Con ellas, 100 espacios y 220 000 casos inventados, la lista y la campana de un espacio tardan igual con y sin políticas, unos 12 ms.) Una importación grande en una instalación nueva no pasa por esa migración, y durante ese minuto la lista y la campana daban un 503 con 20 000 casos: ya no cuentan las observaciones y los adjuntos dentro de la consulta de los casos (`_count`), sino aparte y solo los de la página (`countsOf`, en `tickets.service.ts`). (Hecho: unos 50 ms recién importados los 20 000, sin estadísticas; `large-import.db-spec.ts` lo comprueba con 12 000. La lista de empresas todavía cuenta sus casos con `_count`: en ese minuto tarda unos 140 ms con 500 empresas y 1,2 s con 2 000.)

**Tamaño.** M.

#### Control de salida de la fase 1: "sin cambios visibles"

- [x] `login.spec`, `short-screens.spec` (paradas de Tab y enlaces exactos), `roles.spec`, `sessions.spec`, `accessibility.spec` y `responsive.spec` están en verde y sin cambios. (Son los mismos archivos que en `main`, igual que los demás specs que había en `e2e/tests`: la fase 1 solo agrega otros. En local, el 2026-12-15, en verde en la corrida entera de `chromium`. Falta la corrida en GitHub Actions.)
- [x] Las URLs y los textos no cambian. Las pruebas del MCP pasan sin cambios de configuración. (Las rutas de la web son las de `main`, y en sus pantallas solo cambian las filas del superadministrador y del asistente en Usuarios, la excepción de abajo; 1E y 1F no tocan `web/` ni `mcp/`. `npm test` de `mcp/`, en verde; su configuración es la misma, y `fresh` entra con el usuario del asistente.)
- [x] La suite `fresh` muestra que una instalación nueva crea Espacio 1, con el admin del `.env` como superadmin y miembro, y con los 19 módulos de la v1 (Q1, decidido). (`fresh/accounts.spec.ts` y `fresh/fresh-install.spec.ts`, en local, sobre una pila nueva con `--mcp`. Su `database-rules.spec.ts` comprueba además la fila de auditoría con la que el arranque lo marcó.)
- [x] **Excepción aprobada (Q5, decidido el 2026-12-15 con su default):** otro administrador ya no puede cambiar la contraseña, el nombre, el estado ni el rol del superadmin. Con dos detalles de 1D en Usuarios, es la única diferencia visible para un equipo único: el asistente del MCP no admite otro rol que Agente (409, y su fila no ofrece «Hacer administrador»; en la v1 se podía, hasta el siguiente arranque), y los nombres de usuario de `ADMIN_USERNAME` y `MCP_USERNAME` no se pueden crear (409), aunque nadie los use. Y el primer arranque crea el usuario de `ADMIN_USERNAME` si no existe, aunque el equipo ya tenga administradores. Todo está documentado en el CHANGELOG. (`e2e/tests/roles-space.spec.ts`, `users.controller.spec.ts` y `accounts.db-spec.ts`; en el CHANGELOG, **Cambiado**.)

---

### Fase 2: sesión multiespacio, URL, selector y filtro SSE (L)

**Objetivo.**
- Un usuario puede pertenecer a varios espacios y trabajar en un espacio por pestaña.
- Los espacios se crean mediante el API de superadmin.
- Quien trabaja en una instalación de un solo espacio no nota más diferencias que las de la lista de la sección 1 («Espacio único implícito»): la web conserva las URLs de la v1 y ninguna petición nombra el espacio. El prefijo `/o/<slug>` aparece desde el segundo espacio (Q2).

**API**
- **Sesión y token** (`session-token.ts`; diseño completo en la sección 10.2):
  - El JWT solo identifica al usuario: `{sub, ver}`, sin `role` ni espacio. Se firma y verifica con `algorithms: ['HS256']` (10.3). (Hecho.)
  - El navegador lo recibe en la cookie `st_session_<8 hex>` (`HttpOnly`, `SameSite=Strict`, `Path=/api`); el MCP y otros clientes, en el cuerpo de la respuesta, para usarlo como `Authorization: Bearer`.
  - Las peticiones autenticadas por cookie que no sean GET o HEAD exigen `X-Soporte-Client: web` y, si traen `Origin`, que sea el del sitio (CSRF).
  - `POST /auth/logout` borra la cookie. `POST /auth/session` canjea una vez el token v1 guardado en `localStorage` por la cookie. (Hecho en el API: `common/session-cookie.ts`, `common/own-site.ts` y `auth/auth.controller.ts`; las formas de las respuestas, en `auth/session.dto.ts`. Quien envía `X-Soporte-Client: web` recibe la cookie y ningún token en el cuerpo; los demás, el token y ninguna cookie. El canje conserva la caducidad del token.)
- **Resolución del espacio en `JwtGuard`:**
  - Con `X-Space`, ese espacio si el usuario tiene acceso; si no, el mismo 404 que un slug inexistente.
  - Sin `X-Space`, la única membresía usable del usuario; para un superadmin, solo si además se cumple la condición de entrada directa (exactamente un espacio no eliminado, del que es miembro; Q16). Así siguen funcionando los tokens v1 y el MCP de un solo espacio. En otro caso responde 409 `SPACE_REQUIRED` ("Elige un espacio para continuar.").
  - `membershipStands` exige la membresía activa y no dada de baja, y el espacio ACTIVE. El superadmin pasa a cualquier espacio no eliminado, incluso suspendido.
  - (Hecho: `spaceAccess`, en `spaces/access.ts`, y las dos excepciones, en `spaces/space-errors.ts`. El 404 lleva el código `SPACE_NOT_FOUND`. Los códigos van en `code`, dentro del cuerpo de siempre (`message`, `error`, `statusCode`). Sin `X-Space`, las rutas `@NoSpace` y `@Superadmin` no dan el 409: corren sin espacio. Con un `X-Space` sin acceso dan el 404 como las demás, así que la web no lo envía a `/auth/spaces`, `/auth/space` ni `/auth/session`. Un miembro sin ninguna membresía usable recibe el 401, con `X-Space` o sin él.)
- **Login y sesión** (`auth.controller.ts`):
  - `LoginDto.space?`. El login pone la cookie de sesión y devuelve `{token, user, space|null, spaces?}`; `token` solo lo usan los clientes que no son navegador.
  - **Reglas del login:**

    | Quién | Membresías o espacios usables | Resultado |
    |---|---|---|
    | Miembro | 0 | El mismo 401 genérico, nunca un 403 distinguible |
    | Miembro | 1 | Entra directo a ese espacio |
    | Miembro | 2 o más | `space=null` más la lista, y selector |
    | Superadmin | 0 espacios | `space=null` y selector con el estado vacío |
    | Superadmin | Exactamente 1 espacio no eliminado (activo o suspendido), del que es miembro | Entra directo, sin selector ni banner |
    | Superadmin | Cualquier otro caso (2 o más espacios, o no es miembro del único) | Selector |

  - La misma condición de entrada directa del superadmin rige el shell y el banner (Q16).
  - `GET /auth/spaces` (`@NoSpace`, bajo `forUser`).
  - `POST /auth/space`: valida el acceso y devuelve el espacio, sin emitir un token nuevo; el mismo 404 para un slug desconocido y para falta de acceso.
  - `GET /auth/me`: `{user, space, role, spaceRole, permissions, viaSuperadmin}`. Esta respuesta y la del login dicen además si hay más de un espacio, para que la web elija las URLs.
  - `POST /auth/password` renueva la cookie (y devuelve el token nuevo a los clientes que no son navegador).
  - (Hecho: las respuestas del login y de `POST /auth/session` son `{token?, user, space, spaces?, multiSpace}`, y las de `GET /auth/me` y `POST /auth/space`, el usuario de siempre más `multiSpace`: hay más de un espacio no eliminado. `GET /auth/spaces` da `{id, slug, name, status, role, enter}` de cada uno; `enter` es `false` en uno suspendido para un miembro. Un `space` del login sin acceso responde el 404 `SPACE_NOT_FOUND` solo después de comprobar la contraseña; no cuenta como intento fallido, y queda en la auditoría como `no_space`. Lo prueba `session.db-spec.ts` con el rol del API.)
- **Auditoría de entradas.** `auth.space_entered {viaSuperadmin}` se registra:
  - al entrar a un espacio por el login directo o por `POST /auth/space`;
  - para un superadmin, la primera petición de cada sesión a cada espacio, sea por `X-Space` o por el espacio implícito, aunque no pase por el selector (`dedupeKey = userId:spaceId:iat`, con el `iat` del JWT de la sesión).
  - (Hecho: `spaceEntered`, en `common/auth.ts`. `JwtGuard` recuerda en memoria las últimas 5000 entradas para no repetir la escritura en cada petición; tras un reinicio, o con las más viejas, la repite y la `dedupeKey` no deja otra fila. Cuenta cualquier petición que corre en un espacio, también la de una ruta `@NoSpace`.)
- **SpacesModule mínimo** (`@Superadmin`):
  - `GET` y `POST /admin/spaces`.
    - Crear un espacio corre `SpaceProvisioner` (roles de sistema, SLA por defecto y módulos según Q10) y audita `space.created`.
    - Bajo candado consultivo, pasa a modo contador los espacios que numeraban por id (3.9).
    - Responde 409 si el API corre con RLS evadido.
  - `PATCH /admin/spaces/:id {status}` suspende o reactiva el espacio, emite `spaceClosed` y audita `space.suspended` o `space.reactivated`.
  - `PUT` y `DELETE /admin/spaces/:id/members/:userId {roleId}`: auditan `memberships.added`, `.role_changed` o `.removed`, con `asSuperadmin`. A un usuario `isAssistant` solo se le asigna Agente (409).
  - Validación del formato del slug (inmutable según Q7).
  - (Hecho: `src/admin`. Un espacio se crea en una sola transacción, que también pasa al contador a los que numeraban por id: si algo falla, la instalación sigue con un espacio y por id. Espera hasta 3 s a los casos que se están guardando, y con una importación en curso responde 503. Nace sin módulos (Q10) ni miembros. `GET` da `{id, slug, name, status, createdAt, suspendedAt}` de cada espacio no eliminado, y `PUT` de un miembro, la misma forma que `GET /users`. Un miembro que el administrador del espacio desactivó sigue desactivado aunque la consola le cambie el rol, y el espacio puede quedar sin administrador, como al crearlo. Las filas `space.*` van dos veces: la global y la del espacio. Lo prueba `admin-spaces.db-spec.ts`, con casos que se registran mientras se crea el espacio.)
- **SSE**
  - `events.service.ts`: sobre `{spaceId, event}`, con los subjects `membershipChanged`, `membershipEnded`, `rolesChanged` y `spaceClosed`. (Hecho.)
  - `events.controller.ts:50-82` (Hecho: el tope está en `events/open-streams.ts`, y la variable es `EVENTS_MAX_STREAMS`. El API no arranca si no es un entero desde 1. `rolesChanged` cierra los de quien tiene ese rol, y lo emite la edición de un rol desde la fase 4. Lo prueban `events.controller.spec.ts`, `events.http.spec.ts` y, con la aplicación entera, `spaces-isolation.spec` y `limits.spec`.)
    - exige un espacio resuelto;
    - captura ids y permisos al abrirse y filtra por espacio;
    - envía los eventos de casos solo a quien tiene `casos.ver`;
    - ante `rolesChanged` o `membershipChanged` del usuario, envía `{type:'session'}` y **cierra el flujo desde el servidor**; el cliente lo reabre y `JwtGuard` vuelve a evaluar;
    - termina con `sessionsEnded`, `membershipEnded` o `spaceClosed`;
    - el heartbeat revisa la membresía y el estado del espacio; (Hecho, y el primero va al abrirse el flujo: lo que cambió después de que `JwtGuard` leyó, y se avisó antes de que hubiera flujo, se ve ahí y no 25 s después.)
    - como máximo N flujos abiertos por usuario (default 10, configurable); el que pasa el tope recibe 429 (10.5). (Hecho. Uno cuyo navegador se fue mientras `JwtGuard` leía la base no se abre ni cuenta: Nest escucha el cierre de la conexión solo después de los guards, y ese lugar no volvía.)
  - `change-events.interceptor.ts:26` lee `spaceId` al entrar la petición. Las rutas del API no llevan prefijo de espacio, así que `nginx.conf:38` no cambia.
- **Revocación.** Los cambios de membresía y de rol emiten eventos sin `END_SESSIONS`. `tokenVersion` solo sube por un cambio de contraseña, una desactivación global o la revocación de un superadmin. (Hecho. `membershipChanged`: otro rol, una activación y entrar a un espacio. `membershipEnded`: una desactivación y salir de él. `rolesChanged`: la edición de un rol, desde la fase 4.)
- **Marca** (`branding.controller.ts:33,44`). (Hecho: `BrandingService.defaultLogo`. La web toma `GET /branding/space` cuando la pestaña está en un espacio con prefijo, y `GET /branding` en lo demás.)
  - El `GET /branding` público devuelve la marca del espacio si hay exactamente un espacio activo; si hay más, sigue Q13.
  - El binario del logo se sirve por hash.
  - El nuevo `GET /branding/space` (`@Member`) da la marca dentro de un espacio.
- **SSRF de la IA** (implementa el default de Q12 antes de que pueda existir un segundo espacio). Archivos: `ai/types.ts:34-36,85-127` y `ai.service.ts:159-162,288-310`.
  - Resuelve el DNS y bloquea loopback, redes privadas (RFC 1918 y ULA), link-local (incluidos los metadatos de la nube), CGNAT y los nombres de servicio de compose.
  - Se conecta a la IP ya validada y usa `redirect: 'manual'`.
  - La lista opcional `AI_ALLOWED_HOSTS` del `.env` amplía lo permitido.
  - Solo devuelve el extracto del cuerpo de los hosts permitidos.
  - (Hecho: `ai/guarded-fetch.ts`, el único camino del API hacia una dirección que escribió una persona. Rechaza toda dirección que no sea de internet, también escrita como IPv4 dentro de IPv6 o como un solo número, y una redirección. El nombre de un servicio de compose no necesita una lista: resuelve a una dirección privada. `AI_ALLOWED_HOSTS` lleva `host:puerto`, y `docker-compose.yml` deja `host.docker.internal:11434` si no se define; en desarrollo no hay ninguno. El API no arranca con una entrada mal escrita. De cada respuesta lee hasta 5 MB: sin ese tope, el administrador de un espacio podía agotar la memoria del API con un servidor suyo que respondiera sin fin, y dejar sin servicio a todos. Por lo mismo, cada espacio tiene como máximo 10 solicitudes a la IA en curso, y la siguiente recibe 429: el tope es de cada espacio, y no uno de toda la instalación, para que ninguno deje a los demás sin IA. Lo prueban `guarded-fetch.spec.ts`, `ai.http.spec.ts` y `limits.spec`.)
- **Guarda del MCP v1.** En un espacio en modo contador, toda petición a `/tickets/:id*` o `/attachments/*` de un usuario `isAssistant` sin `X-Soporte-Client: mcp/2` recibe un 409 que pide actualizar el servidor MCP. (Hecho: `McpClientGuard`, en las rutas que llevan un id. Buscar, registrar y `GET /tickets/by-code/:code` siguen abiertos, y una versión posterior, `mcp/3`, también pasa.)
- **Cuentas globales.**
  - El bloqueo por intentos fallidos (`login-failures.ts`) cuenta por (usuario, IP), con un umbral global por usuario más alto. Así nadie deja fuera al superadmin de los lugares desde donde ingresa. (Hecho: 5 seguidos desde una dirección bloquean un minuto al usuario para ella, y 100 en 15 minutos, desde donde sea, un minuto en todas partes, menos en las últimas 20 direcciones desde las que ese usuario ingresó: ahí solo cuenta el de (usuario, IP), que no deja adivinar más rápido que en cualquier otra. Una sola dirección no llega a 100: entre bloqueo y bloqueo caben 75. Pero cada red /64 de IPv6 es una dirección, y una sola máquina puede tener cientos: con ellas sí llega, y mientras siga, el usuario solo ingresa desde donde ya lo había hecho. Esas direcciones están en la memoria del API, y un reinicio las olvida. Las sesiones abiertas siguen. No se pone un tope a lo que suma una red mayor (una /48): desde ella se podría adivinar sin llegar nunca a los 100. Con Docker Desktop todos los equipos llegan desde una sola dirección, y el bloqueo de (usuario, IP) alcanza a todos, como en la v1.)
  - El 409 de "el usuario ya existe" se limita por actor y se audita (`users.create_conflict`). (Hecho: 10 en 15 minutos, y después 429.)
- **Autores.** La lista de casos agrega `createdByName`, para no depender de la lista de usuarios (`case-row.ts:82`, `tickets.ts:130`). (Hecho: el detalle ya lo tenía, las exportaciones leen el nombre por su relación, y la web lo toma de la fila.)
- **Arranque.** (Hecho: `bootProblems`, antes de que el API mueva un archivo o escriba una fila. Una carpeta vacía no cuenta, y un espacio eliminado sigue siendo conocido.)
  - No arranca si hay carpetas de espacios inexistentes en `UPLOAD_DIR` (3.8).
  - No arranca si hay más de un espacio y la app corre como superusuario o con BYPASSRLS.
- **Contraseñas** (10.4): mínimo 10 caracteres para las nuevas o cambiadas (`auth.controller.ts:15`, `users.service.ts:19,27`), lista de contraseñas comunes, bcrypt costo 12 con rehash al entrar y `DUMMY_HASH` del mismo costo. (Hecho.)
- **nginx** (10.5): `limit_req` y `limit_conn` por IP, `client_max_body_size` de 1 MB salvo en las rutas de subida e importación, y tiempos de espera cortos para el cuerpo y las cabeceras. (Hecho, ver 10.5.)

**Web** (Hecho, salvo lo que cada punto dice que llega después.)
- **Archivos nuevos:**
  - `core/space.ts` (`SpaceSession`: `active`, `can(p)`, `slug`, `link(...)`, `enter`, `refresh`). (Hecho, salvo `can(p)`, que está en `Auth`, donde están los permisos. Agrega `needed` y `canSwitch`, que dicen si falta elegir un espacio y si hay otro al que cambiar, y `visit`, que entra al espacio de una dirección. El último espacio de cada persona en ese navegador queda en `st.space.<userId>`.)
  - `core/space-guards.ts` (`spaceGuard`, `permissionGuard`, `superadminGuard`, `homeRedirect`, `legacySpaceRedirect`). (Hecho, más `spacesGuard`, el de `/espacios`. `superadminGuard` llegó con la consola, en la fase 3, y `permissionGuard` llega con la interfaz por permisos, en la 4.)
  - `core/auth-interceptor.ts` y `core/headers.ts`, lo que `core/auth.ts` hacía con cada petición.
- **Rutas** (`app.routes.ts:7-34`):
  - `o/:slug` con los hijos existentes, y `/espacios`.
  - Mientras exista un solo espacio, la web conserva las URLs de la v1 sin prefijo (`/casos`, `/tablero`, `/dashboard`, `/configuracion`) y no envía `X-Space`: el API usa el espacio implícito (Q2).
  - Desde el segundo espacio, los enlaces usan `/o/<slug>/…`, y las URLs sin prefijo redirigen al espacio activo y conservan el query string (`?caso=`, `?olvidados=1`, `?promesa=due`).
  - `''` pasa por `homeRedirect`.
  - `?caso=` acepta el código (`SOP-00012`) y los enlaces nuevos lo usan; el id numérico se sigue aceptando.
  - `app.config.ts:19`: `paramsInheritanceStrategy: 'always'`.
- **Autenticación** (`core/auth.ts:11-147`):
  - La sesión es la cookie `HttpOnly` (10.2): la web deja de guardar el token y de enviar `Authorization`. Al cargar, canjea una vez el token v1 de `localStorage` por la cookie (`POST /auth/session`) y lo borra.
  - El interceptor agrega `X-Space` (del prefijo de la URL, si lo hay) y `X-Soporte-Client: web`.
  - Ninguna respuesta del API queda en el navegador (`Cache-Control: no-store`, en `configureApp`), salvo el logo por versión. La dirección de una petición es la misma en todos los espacios, y con **Atrás** el navegador mostraba lo que había guardado del último, bajo la dirección de otro. Además, `Api.me(slug)` falla si la respuesta es de otro espacio. Lo prueba `spaces-isolation.spec`.
  - Ante un 401 va al login. Ante un 404 o un 403 del espacio, va a `/espacios` con un toast. Ante un 409 `SPACE_REQUIRED`, va al selector. (Hecho, con dos diferencias. Solo el 404 `SPACE_NOT_FOUND` saca del espacio: un 403 es de un permiso que falta, y la pantalla dice su mensaje. Y un 409 en una pestaña que ya trabajaba, porque alguien creó el segundo espacio mientras tanto, no la interrumpe: la petición sale otra vez con su espacio, y los enlaces ya llevan el prefijo. La dirección de la pantalla abierta lo toma al pasar a otra o al recargar: cambiarla en ese momento dibujaría la pantalla de nuevo, sin lo que la persona estuviera escribiendo. Solo va al selector quien no tiene uno.)
  - La sincronización entre pestañas usa solo `st.user` y un contador de sesión, sin secretos. El logout llama a `POST /auth/logout`.
  - El cambio de espacio recarga el documento completo, mediante un `OPEN_URL` inyectable. (Hecho. Chrome y Edge devuelven con **Atrás** el documento anterior tal como quedó, con el selector esperando o con la contraseña escrita en el ingreso: `SpaceSession` lo recarga al volver. Se comprobó a mano en los dos, porque el Chromium de Playwright no tiene esa caché.)
- **`layout/shell.ts`:**
  - Los enlaces son relativos y calculados.
  - **Con un solo espacio no eliminado** (Q16): un miembro no ve "Cambiar de espacio", ni el selector, ni el nombre del espacio. El superadmin que es miembro de ese espacio tampoco, y no ve el banner.
  - **En cualquier otro caso:** "Cambiar de espacio" aparece para quien tiene más de una membresía o es superadmin. El banner "Estás en {{nombre}} como superadmin", con "Salir del espacio", aparece siempre que el superadmin está dentro de un espacio.
  - Los enlaces a la consola ("Ir a la consola" en el banner y "Consola" en el menú de la cuenta) llegan con la fase 3, junto con su interfaz. (Hecho en la fase 3.)
- **`pages/spaces/space-selector.ts`:** la lista con el estado de cada espacio (un miembro no puede entrar a uno suspendido) y los estados vacíos "Todavía no hay espacios" (superadmin; el botón "Consola de superadmin" llegó en la fase 3) y "Tu usuario no pertenece a ningún espacio…".
- **Otros archivos:**
  - `core/live.ts:7,91,96`: `credentials: 'same-origin'` con `X-Space` en lugar del header `Authorization`, reconexión al cerrarse el flujo y el evento `session`. (El plan pedía además filtrar por `spaceId`: no hace falta, el flujo es de un solo espacio y lo filtra el API. Ante un 429 por el tope de flujos espera y vuelve a intentar.)
  - `core/user-preference.ts:46-47`: la clave pasa a `st.<key>.<spaceId>.<userId>`.
  - `core/branding.ts:33`: URL por hash y `/branding/space` dentro de un espacio.
  - `reminders-panel.ts:143,149`: navegación con `link()`.
  - `login.ts`: `returnUrl`.

**MCP.** Sin cambios de código: sigue usando `Authorization: Bearer`, y un agente con una sola membresía entra a ese espacio sin `X-Space`. `contract.test.mjs:131-147` acepta el `space` opcional del login y los campos nuevos de la respuesta. (Hecho: comprueba además que `server.mjs` no diga ser la web, con lo que el login no le daría el token.)

**Pruebas**
- **Specs del API:** (Hecho.)
  - `auth.controller`: 0, 1 y 2 o más membresías; superadmin con 0 espacios, con un solo espacio (miembro o no) y con 2 o más; el 401 idéntico; el parámetro `space`; un espacio suspendido; `exp` conservado.
  - `session-token`.
  - `events.controller`: cierre del flujo ante un cambio de rol.
  - `change-events.interceptor`.
  - `branding`.
  - SSRF: un proveedor compatible con `http://127.0.0.1:3000`, `http://db:5432`, una IP link-local o una redirección hacia una red privada recibe 400.
  - La guarda del MCP v1: 409 en modo contador, normal en modo por id.
  - El bloqueo por (usuario, IP), y el de todas partes, que no alcanza a las direcciones desde las que el usuario ingresó.
  - La entrada del superadmin auditada por cada camino.
  - La suspensión, la reactivación y los cambios de membresías desde `/admin/spaces` dejan su fila de auditoría; un rol distinto de Agente para un asistente recibe 409.
  - La detección de una restauración equivocada.
  - La negativa a crear un segundo espacio con RLS evadido.
- **Specs web:** `auth`, `space`, `space-guards`, `live`, `app.routes`, `shell` (espacio único frente a varios), `user-preference` y `space-selector`. (Hecho.)
- **Helpers e2e:** (Hecho, más `support/live.ts`, que abre un flujo en vivo, `support/spaces.ts`, con el selector y el aviso, y `support/single-space.ts` y `support/short-menu.ts`, que comparten las suites.)
  - `support/session.ts`;
  - `api.ts` (`selectSpace`, `createSpace`, `addMember`);
  - `fixtures.ts` (`newSpace()`, `pageAs(user, {space})`);
  - el proyecto `setup` (creado en la fase 0) entra a `espacio-1`; en la suite `main` crea además un segundo espacio antes de cualquier test, así ningún resultado depende del orden.
- **E2E existentes:** las comprobaciones de un solo espacio (`login.spec` llega a `/casos` sin selector ni banner; `short-screens` sin cambios, también para el superadmin; Q16) corren en las suites `fresh` y `upgrade`, que nunca crean un segundo espacio. En la suite `main`, que crea espacios, `login.spec` verifica la variante con prefijo `/o/<slug>/casos`, y `short-screens` suma una variante para usuarios con varias membresías. (Hecho: lo de un solo espacio está en `support/single-space.ts` y `support/short-menu.ts`, y lo corren `fresh/single-space.spec` y `upgrade/single-space.spec`, esta con cada persona del respaldo.)
  - (Además: `audit.spec` espera la fila `auth.space_entered` de cada login y la `users.create_conflict` de un nombre repetido; `roles-space.spec` y `upgrade/accounts.spec`, el `multiSpace` de `GET /auth/me`; `uploads-space.spec`, que el logo público no sea el de un equipo; y `sessions.spec`, el texto del mínimo de 10 caracteres.)
- **E2E nuevos:** (Hecho, más `session-cookie.spec`, `limits.spec` y `mcp-version.spec`.)
  - `space-selector.spec`.
  - `spaces-isolation.spec`, que recorre: listas, búsqueda, tablero, dashboard, exportaciones, plantilla de importación, catálogos, usuarios, preferencias, logo, SLA, IA y SSE.
    - Los ids de otro espacio responden 404, adjuntos incluidos.
    - Cada espacio nuevo empieza en `SOP-00001`.
    - Dos pestañas en dos espacios no se cruzan.
    - Altas concurrentes en modo contador dan números únicos.
  - La verificación del banner.
- **Accesibilidad y responsive:** `accessibility.spec` y `responsive.spec` cubren el selector y el banner. (Hecho.)

**Documentación.** (Hecho.)
- README:
  - URLs con prefijo desde el segundo espacio y redirección de marcadores;
  - `AI_ALLOWED_HOSTS`;
  - el MCP v1 sigue funcionando sin cambios mientras haya un solo espacio; hay que actualizarlo antes de crear el segundo.
- CONTRIBUTING: el espacio en la URL y la recarga completa al cambiar de espacio.

**Criterios de aceptación**
- [x] En una instalación de un solo espacio, un miembro (y el superadmin que es miembro de ese espacio) llega a `/casos`, como en la v1, sin selector, sin nombre de espacio y sin banner. Con dos o más espacios se llega a `/o/<slug>/casos`, y las URLs sin prefijo redirigen al espacio activo. (En local: `single-space.spec` en `fresh` y en `upgrade`, con las cinco variantes del respaldo; `login.spec` y `space-selector.spec` en la suite principal.)
- [x] Un token v1 sigue funcionando. (En local: `accounts.spec` de `upgrade`, como `Bearer`, con los tokens firmados antes de actualizar; `single-space.spec` de `upgrade`, en el navegador.)
- [x] El spec de aislamiento con dos espacios está en verde, y el flujo SSE del espacio B no recibe nada del espacio A. (En local: `spaces-isolation.spec`.)
- [x] Un servidor MCP v1 recibe un error claro en un espacio en modo contador y nunca modifica otro caso. (En local: `mcp-version.spec` y `mcp-client.guard.spec.ts`.)
- [x] `POST /ai/models` no llega a la red interna. (En local: `limits.spec`, contra la pila, y `guarded-fetch.spec.ts` y `ai.http.spec.ts`.)
- [x] La web no guarda ningún token en `localStorage`; una sesión abierta con la v1 sigue sin volver a entrar; un POST con la cookie y sin `X-Soporte-Client`, o con un `Origin` ajeno, recibe 403; un token firmado con otro algoritmo se rechaza. (En local: `session-cookie.spec`, y `own-site.spec.ts` y `auth.spec.ts`.)
- [x] Una contraseña nueva de menos de 10 caracteres, común o igual al usuario se rechaza; un hash de costo 10 pasa a costo 12 al entrar. (`passwords.spec.ts`, `users.controller.spec.ts` y `auth.controller.spec.ts`; con el rol del API, `session.db-spec.ts`.)
- [x] nginx responde 413 a un cuerpo de más de 1 MB fuera de las rutas de subida e importación, y limita a una IP que pasa `limit_req`; el flujo SSE número N+1 de un usuario recibe 429. (En local: `limits.spec`, el 413 y el flujo número 11. `limit_req`, a mano, porque ninguna prueba llega a los valores de una instalación: con la imagen de la web y `NGINX_API_RATE_LIMIT=300`, de 80 solicitudes a la vez pasaron 32 y 48 recibieron 429 con `Retry-After`; con `NGINX_MAX_CONNECTIONS=5`, lo mismo por conexiones.)

**Riesgos.**
- Pestañas que cruzan espacios: `X-Space` por pestaña y la membresía comprobada en cada petición.
- Robo de la sesión por XSS: la cookie `HttpOnly` y la CSP estricta. CSRF: `SameSite=Strict`, `X-Soporte-Client` y el control de `Origin` (10.2).
- Cookie sin `Secure` mientras la instalación sirva HTTP: HTTPS queda anotado para después (10.1).
- Singletons con datos viejos: la recarga completa.
- Enumeración de slugs: el logo por hash.
- Fricción en instalaciones de un solo espacio: no se admite ninguna fuera de la lista de la sección 1. Las suites `fresh` y `upgrade`, que nunca crean un segundo espacio, verifican con `single-space.spec` que las URLs, los textos, las pantallas y las paradas del tabulador sean los de la v1, también en pantallas bajas.
- Un MCP v1 en la máquina de un técnico: la guarda del servidor y las notas de actualización.

**Tamaño.** L: unos 16 archivos del API, unos 20 de la web, unos 25 specs y los helpers e2e.

---

### Fase 3: consola de superadmin (L)

**Objetivo.** El ciclo de vida completo de los espacios y la administración global de usuarios desde la interfaz.

**Base de datos.** Migración `*_must_change_password` (`User.mustChangePassword`). (Hecho: `20261216120000_must_change_password`.)

**API** (`@Superadmin`; las escrituras globales van bajo `asConsole`)
- Renombrar un espacio: cambia el nombre (audita `space.renamed`); el slug sigue Q7. (Hecho: `PATCH /admin/spaces/:id` acepta `name` y `status`. Dos espacios no pueden llamarse igual, sin contar mayúsculas ni tildes: 409 al crear y al renombrar, porque por el nombre se elige a cuál entrar y cuál eliminar. La importación de la fase 6 tiene que cumplirlo también. `GET /admin/spaces` trae los miembros y los casos de cada espacio, cuál es el predeterminado y cuáles se están eliminando. Las formas de toda la consola están en `admin/admin.dto.ts`.)
- **Espacio por defecto:** `PUT /admin/default-space` (audita `space.default_changed`). El espacio por defecto no se puede eliminar (409) hasta designar otro. (Hecho, y tampoco suspender, ni un espacio suspendido puede ser el predeterminado. Cambiarlo no mueve a nadie: el seed deja a `MCP_USERNAME` en el espacio donde ya está, con un aviso en el log, y solo sin ninguno lo pone en el predeterminado, si ese no tiene uno creado en la consola; a un superadmin que puede entrar no lo agrega a ninguno.)
- **Eliminar un espacio** (Q6):
  1. Marca `deletedAt`: el espacio desaparece y se emite `spaceClosed`.
  2. Purga por tabla en lotes, bajo `withSpace(id)`, en un orden explícito: hijos de casos, casos, catálogos, Membership, SpaceRole (el trigger lo permite porque `deletedAt` está marcado), Setting, SLA, IA y preferencias. La purga se reanuda al arrancar si se interrumpe.
  3. Borra el `Space` con el cliente raíz y luego `UPLOAD_DIR/<id>`.
  4. Invalida las cachés y audita la acción. AuditLog no se toca.
  - (Hecho: `DELETE /admin/spaces/:id` con `{ name }`, que tiene que ser el del espacio, responde 202 después del paso 1 y audita `space.deleted`; `space.purged` dice cuándo terminó. `SpacePurge` borra 200 casos por transacción, con lo que cuelga de ellos, y un espacio a la vez. Corre siempre bajo `withSpace(id, …, { console: true })`, así que el filtro y RLS le impiden tocar otro espacio. Lo que falla queda en el log, se intenta otra vez a los 3 minutos y en el arranque siguiente, y nunca detiene un arranque. Si una petición que ya estaba en curso guarda algo mientras tanto, los pasos se repiten desde el primero, la encuentre el paso que la encuentre. La carpeta va al final, con la nota de 3.8. Ni siquiera un superadmin entra a un espacio que se está eliminando. Lo prueba `space-purge.db-spec`: roles de sistema, archivos y 5000 casos, un corte después de cada transacción, y otro espacio cuyas filas no cambian.)
- **Usuarios globales:** listar, crear, fijar contraseña, desactivar globalmente (`END_SESSIONS`) y gestionar membresías entre espacios. (Hecho: `GET` y `POST /admin/users`, `PATCH /admin/users/:id` con `{name?, active?, superadmin?}` y `POST /admin/users/:id/password`. La lista viene por páginas, con la búsqueda en el servidor. Las membresías siguen en `PUT` y `DELETE /admin/spaces/:id/members/:userId`, y `GET /admin/spaces/:id/roles` da los roles de un espacio sin entrar en él. Cambiar el nombre audita `user.updated`. Nadie se desactiva ni se pone una contraseña a sí mismo desde ahí. Las rutas que ponen una contraseña comparten un límite de 20 por minuto y superadmin, porque cada una cuesta un bcrypt.)
  - Cuando el superadmin fija una contraseña, se marca `mustChangePassword`, se aplica `END_SESSIONS` y el evento se copia en cada espacio del usuario.
  - Con `mustChangePassword`, el login entrega un token restringido a `/auth/me` y `/auth/password`. (Hecho, sin otro token: `JwtGuard` lee la marca en cada petición, y con ella solo abre `GET /auth/me`, `POST /auth/password`, `POST /auth/session` y `POST /auth/logout`; las demás responden 403 `PASSWORD_CHANGE_REQUIRED`. Así también alcanza a la cabecera `Authorization`. Cambiar la propia contraseña la apaga, y la nueva no puede ser la misma. La que pone un administrador de espacio sigue como en la v1: no la enciende y, si estaba encendida, la apaga. Un asistente nunca la tiene. Un cambio de contraseña que espera mientras la consola pone otra no la pisa: dentro de su transacción comprueba otra vez la sesión y responde 401.)
- Otorgar o revocar superadmin, bajo un candado de último superadmin (7314; el 7311 lo usa `db-roles` desde 1A, el 7312 la numeración de los casos desde 1B y el 7313 las ediciones desde 1E). (Hecho: `lockSuperadmins` y `refuseLastSuperadmin`, en `users/admins.ts`. El candado va antes que los demás, 7314, 7310 y 7313, y dentro de él se comprueba otra vez que la sesión de quien lo pide sigue abierta (401) y que es superadmin (403). Lo toman todas las escrituras de la consola, también las de los espacios y sus miembros. Crear y editar usuarios desde un espacio lo comprueba también dentro de la transacción, para el superadmin y para el administrador, bajo el candado de la cuenta de quien lo pide. El último que puede iniciar sesión no se revoca ni se desactiva: 409. Revocar cierra las sesiones; otorgar, no.)
- **Un usuario asistente por espacio:**
  - `isAssistant`, con el rol fijo en Agente (el API responde 409 a cualquier otro rol, desde el espacio y desde la consola) y como máximo una membresía. En el espacio por defecto, con `MCP_PASSWORD` en el `.env`, el asistente es el de `MCP_USERNAME`, y la consola no crea ahí un segundo. (Si el predeterminado ya tiene uno creado en la consola, porque el del `.env` trabajaba en otro espacio que se eliminó, se queda con ese, y la consola lo sigue manejando.)
  - Una contraseña aleatoria que se muestra una sola vez.
  - Un `soporte-<slug>.env` descargable (`MCP_USERNAME`, `MCP_PASSWORD`, `MCP_SPACE`).
  - (Hecho: `GET /admin/assistants` y `POST`, `POST …/password` y `DELETE /admin/spaces/:id/assistant`. Propone `asistente-<slug>`, que se puede cambiar, y la contraseña tiene 32 caracteres al azar. El archivo lo arma la web: el servidor no lo guarda. `server.mjs` ya lee de él el usuario y la contraseña con `SUPPORT_ENV_FILE`, y con eso trabaja en el único espacio de ese asistente; `MCP_SPACE` lo leerá desde la fase 7. Como el archivo no trae `WEB_PORT`, en otro puerto u otra máquina hace falta también `SUPPORT_API_URL`. "Quitar" saca al asistente de su espacio y desactiva su cuenta. El asistente de un espacio eliminado conserva su cuenta, en ningún espacio, y su nombre sigue ocupado.)
- El superadmin queda exento de la regla de "mantener un Administrador". (Hecho desde la fase 2: en `/admin/spaces/:id/members/:userId` no se aplica, y un espacio puede quedar sin administradores, como uno recién creado.)
- **Cifrado** (`common/crypto.ts`): AES-GCM con AAD `ai-key:<spaceId>:<provider>` y formato `v2.`. La lectura vuelve a los valores v1 sin AAD, y un job idempotente los vuelve a cifrar. (Hecho: `AiKeysUpgrade`, al arrancar, bajo el candado de las ediciones de la IA. Una que no se puede descifrar queda como está, con un aviso.)
- El logo de instancia (`InstanceSetting`), si Q13 lo pide. (No se hizo: con el default de Q13, el ingreso muestra el icono de la aplicación.)

**Web.** `pages/console/*` con `superadminGuard` y layout propio, sin el shell de espacio: (Hecho: `/consola/espacios`, `/consola/usuarios` y `/consola/asistentes`, cargadas aparte, con `layout/console-shell.ts`. Todo lo que piden está en `core/admin-api.ts`, sin `X-Space`. "Cambia tu contraseña" es `/cambiar-contrasena`, con el aspecto del ingreso; quien tiene esa contraseña no llega a ninguna otra pantalla, tampoco con una recarga.)
- **Espacios:**
  - crear, con vista previa del slug;
  - renombrar;
  - marcar como predeterminado;
  - suspender o reactivar;
  - eliminar, con confirmación escribiendo el nombre;
  - entrar.
- **Usuarios:**
  - lista de usuarios globales;
  - editor de membresías;
  - interruptor de superadmin;
  - "Restablecer contraseña", que explica que el usuario deberá cambiarla.
- **Asistentes MCP por espacio.**
- Auditoría e Importar quedan ocultos hasta las fases 5 y 6.
- **Acceso a la consola** (Q16):
  - el selector siempre muestra al superadmin el botón "Consola de superadmin"; con cero espacios, el estado vacío "Todavía no hay espacios" lleva a ese botón;
  - el banner de superadmin suma "Ir a la consola";
  - el menú de la cuenta del superadmin suma "Consola", la vía cuando entra directo a su único espacio.
  - (Hecho. El estado vacío se prueba con una respuesta sin espacios: como el predeterminado no se puede eliminar, ninguna instalación llega a no tener ninguno.)

**Pruebas** (Hechas. En el API: `space-purge.db-spec`, `admin-spaces.db-spec`, `admin-accounts.db-spec` y `ai-keys.db-spec`, con el rol del API y la base bajo RLS, más los specs de cada controlador. `space-purge.db-spec` compara además sus tablas con las que tienen `spaceId` en la base: una tabla nueva que falte en la purga la hace fallar.)
- **Specs del API:**
  - purga con los roles de sistema presentes (db-spec);
  - purga interrumpida y reanudada;
  - eliminar el espacio por defecto da 409;
  - designar el espacio 2 como predeterminado, eliminar Espacio 1 y reiniciar: el API arranca, el seed usa el espacio 2 y no siembra módulos;
  - un reset hecho por el superadmin deja `mustChangePassword`, las copias de auditoría y las sesiones terminadas;
  - último superadmin;
  - restricciones del asistente;
  - AAD: una clave copiada a otro espacio no se descifra, y los valores v1 se descifran y se vuelven a cifrar.
- **E2E `superadmin-console.spec`:**
  - crear un espacio;
  - un slug duplicado recibe un 409 en español;
  - asignar un miembro;
  - suspender cierra las sesiones y el flujo SSE;
  - reactivar;
  - eliminar conserva las filas de auditoría;
  - un admin de espacio recibe 403 o 404 en las rutas de la consola (403 en todas, las 16, y 401 sin sesión);
  - el superadmin llega a la consola desde el selector (también con cero espacios), desde el banner y desde el menú de su cuenta.
- **Accesibilidad y responsive:** `accessibility.spec` y `responsive.spec` cubren la consola. (Hecho, con sus diálogos y "Cambia tu contraseña", y también en `short-screens.spec` y en `security-headers.spec`: las cuatro recorren lo mismo con `walkConsole`, de `support/console.ts`.)

**Documentación.** Sección del README "Espacios y superadmin". (Hecho, y el orden de la purga, con lo que pide una tabla nueva, en CONTRIBUTING.)

**Criterios de aceptación**
- [x] Los flujos listados pasan de punta a punta y cada acción deja su fila de auditoría. (En local: `superadmin-console.spec`, que al final de cada flujo compara las filas que dejó su superadmin, y `fresh`, el espacio único, el asistente del `.env` y el último superadmin.)
- [x] Ninguna eliminación ni reinicio deja el API en un bucle de reinicios. (En local: `space-purge.db-spec` corta la purga después de cada transacción y arranca otra vez, y arranca con "Espacio 1" eliminado y otro predeterminado. A mano, sobre una pila con las imágenes de Docker: `docker kill` al API con 33 000 de 40 000 casos por borrar, y otro arranque, que quedó healthy y terminó la purga; y "Espacio 1" eliminado con otro predeterminado, y dos reinicios, healthy los dos.)

**Riesgos.**
- El orden de las FKs RESTRICT en la purga: orden explícito y una db-spec.
- Borrados accidentales: confirmación escrita, auditoría y respaldos.
- Fuga de las contraseñas de asistentes: se muestran una sola vez y quedan en un archivo env.

**Tamaño.** L.

---

### Fase 4: permisos por campo, roles personalizados y UI por permisos (L)

**Objetivo.** Roles personalizados por espacio, aplicados campo por campo en el API y reflejados en la interfaz.

**API**
- **Roles.** `RolesController` y `RolesService`: `GET`, `POST`, `PATCH` y `DELETE /roles` (`usuarios.gestionar`).
  - Un permiso desconocido recibe 400, y un conjunto que no cumple las implicaciones también.
  - Los roles de sistema se rechazan (trigger y 409).
  - Borrar un rol que sigue asignado da 409.
  - Emite `rolesChanged` y audita.
  - (Hecho: `users/roles.controller.ts` y `roles.service.ts`. `GET /roles` sigue siendo de todos los miembros. El nombre no se repite en el espacio, sin contar mayúsculas ni tildes, y un espacio tiene como máximo 50 roles, contando los dos de sistema. Un rol sin ningún permiso recibe 400. El 409 dice cuántos usuarios tienen el rol, contando los desactivados. Los que ya se quitaron del espacio no lo impiden: su membresía pasa a Agente, que no les da nada mientras no los agreguen otra vez desde la consola, con el rol que se elija. Una edición que no cambia nada no audita ni avisa.)
  - **Nadie da lo que no tiene** (sección 4). (Hecho: `refuseBeyond`, en `users/managers.ts`, con un 403 distinto para el rol que se asigna, la persona que se cambia y el rol que se edita.)
  - **Un rol no cambia bajo lo que se apoya en él.** `stillManages` leía los permisos del rol sin candado. (Hecho: `lockRoles`, en `users/managers.ts`. `space-roles.db-spec.ts` corre a la vez la eliminación de un rol y su asignación, en los dos órdenes, y la edición que quita `usuarios.gestionar` con el alta que se apoyaba en él.)
- **`requiredTicketPermissions`** se aplica en `tickets.service.ts:105` (alta), en `:147` (actualización) y en la importación de hojas, para filas que ya vienen RESOLVED o archivadas (Q3). (Hecho: `tickets/ticket-permissions.ts`. Una fila que ya viene RESOLVED se rechaza con su motivo, en la vista previa también, y las demás se importan.)
- **Importación.** En `transfer.controller.ts:48`, `createMissing` exige `catalogos.editar`. (Hecho en `TransferService`, solo al importar: la vista previa no crea nada.)
- **Usuarios:**
  - cualquier rol del espacio, salvo para un usuario `isAssistant`, que solo puede ser Agente (409, 1D);
  - `DELETE /users/:id/membership`, como baja lógica con `removedAt` (audita `memberships.removed`);
  - se retira el alias de entrada `role` (el campo derivado de salida se mantiene).
  - (Hecho. Nadie se quita a sí mismo (400), y el último administrador activo tampoco sale (400). Al asistente del MCP sí se lo puede quitar; el del `.env` vuelve en el arranque siguiente, si no está en otro espacio. A quien se quitó lo vuelve a agregar un superadmin, desde la consola.)
- **Textos:**
  - El 403 conserva "Solo un administrador puede hacer esto." para quien tiene un rol de sistema. Para un rol personalizado pasa a "No tienes permiso para hacer esto en este espacio." cuando hay más de un espacio, y a "No tienes permiso para hacer esto." cuando hay uno solo.
  - `AiError` (`ai.service.ts:273,276`) conserva "Un administrador debe…" para quien tiene un rol de sistema, y pasa a "Alguien con permiso de configuración de IA debe…" para un rol personalizado.
  - (Hecho: `noPermission`, en `common/auth.ts`, escribe todo 403 por falta de permiso, también los de un campo. «Más de un espacio» cuenta los que no están eliminados.)
- Se resuelven los defaults de Q3. (Hecho: quedan como los dice la matriz de la sección 4.)

**Web**
- `testing/space.ts`: `provideActiveSpace()`, con todos los permisos por defecto.
- **`can()` en estos puntos:**
  - `tickets.html:7,11,18,23,372,405`, `tickets.ts:364`;
  - `new-ticket.ts:69,103`, `ai-draft.ts:134,142`, `import-dialog.ts:235`;
  - `ticket-panel.ts:122-338`: modo de solo lectura, y `canEdit` para notas, adjuntos, tiempos y respuesta;
  - `board.ts:93,106,233` (`cdkDropListEnterPredicate`, `cdkDragDisabled`);
  - `dashboard.ts:146`;
  - `case-selects.ts:37` (`addTag`) y `:89` (`app-status-select`, con una entrada nueva `canClose`; hecho con `offered`, la lista de estados que se ofrecen, porque quien solo cierra tampoco puede pasar de Pendiente a No solucionado);
  - `catalogs.ts:91` (`companyCreator`);
  - `settings.ts:105-118`, incluidas las pestañas de catálogos;
  - `reminders-panel.ts:137,143,149`;
  - `ticket-filters.ts:163,253`;
  - los enlaces del shell y la campana de Avisos.
  - (Hecho. Lo que se puede con un caso sale de `caseRights()` (`core/case-rights.ts`): editar, cerrar, archivar, y los estados a los que esa persona puede pasarlo. Quien no puede editarlo lo lee como texto, sin campos apagados. El tablero deja arrastrar una tarjeta solo a las columnas que ese rol permite, y lo dice arriba.)
- `ui.ts:28,34`: `ROLE_LABEL` y `ROLE_OPTIONS` dejan su lugar a los roles del espacio; se agregan `PERMISSION_LABEL` y `PERMISSION_GROUPS` en español. (Hecho, con `PERMISSION_HELP`, lo que deja hacer cada uno.)
- `permissionGuard` en las rutas de casos, tablero y dashboard. (Hecho: quien no puede ver la pantalla va a la primera que sí, en el orden del menú (`core/screens.ts`), y Configuración es la última, que todos tienen por «Mi cuenta». Solo el enlace de un caso dice por qué abrió otra cosa. Si el rol cambia con la sesión abierta, el menú y la pantalla cambian al momento, y lo que seguía a los casos en vivo deja de pedirlos: `caseEvents`.)
- Pestaña nueva `pages/settings/roles-tab.ts`. Al elegir un permiso de escritura marca `casos.ver` sola y lo explica. (Hecho, con `role-form.ts`. Un rol nuevo puede empezar por los permisos de otro. Quien la ve con un rol del equipo no puede tocar los que tienen más que el suyo, ni marcar un permiso que no tiene.)
- `users-tab.ts`: el select de rol lista los roles del espacio y aplica las reglas sobre cuentas globales. "Quitar del espacio", y cualquier texto sobre espacios, solo aparece cuando hay más de un espacio; con uno solo, la fila conserva las acciones de la v1 (Desactivar y Activar, `users-tab.ts:151-152`). (Hecho: el select está en la fila y reemplaza a «Hacer administrador» y «Hacer agente». No está en la de uno mismo, la del asistente ni la de alguien a quien no se puede cambiar. `GET /users` dice de cada uno si quien pregunta puede cambiar su cuenta (`accountEditable`, con la misma regla que el 403): en la fila de quien está también en otro espacio, para quien no es superadmin, el nombre es un texto y no hay «Contraseña»; el rol, «Desactivar» y «Quitar del espacio» siguen. «Activar» tampoco está si la cuenta misma está desactivada en todos (`accountActive`). La consola usa la misma lista de roles en Espacios y en Usuarios.)

**MCP.** `mcp/GUIA.md:11-15` pasa a una regla genérica: "si el sistema dice que no tienes permiso o que el espacio está suspendido, dilo y no reintentes". La prueba de contrato verifica que Agente incluye `casos.ver`, `casos.editar`, `casos.cerrar`, `casos.archivar` y `catalogos.editar`. (Hecho; comprueba también que el 403 que cita la guía es el que responde el API.)

**Pruebas**
- `roles.controller.spec`, incluidas las implicaciones.
- Un spec de `ticket-update` para cerrar, reabrir, solo archivar, archivar con ediciones, cerrar con `customerReply`, y crear un caso RESOLVED o archivado.
- Los specs de transfer.
- Los specs web del mapa de arriba.
- **E2E:** `roles-permissions.spec` reemplaza a `roles.spec`, y `e2e/support/api.ts` (`Role`, `Session`, `User`) migra a la forma nueva. (Hecho. `roles-permissions.spec` conserva cada comprobación de `roles.spec` y agrega el ciclo de un rol por la pantalla, un rol que solo lee, uno que no ve los casos, uno que gestiona a los usuarios, un cambio de rol con la sesión abierta y «Quitar del espacio». `spaces-isolation.spec` intenta usar los roles de otro espacio. `support/roles.ts` lleva a `accessibility`, `responsive` y `short-screens` por las pantallas de un equipo con roles propios.)

**Criterios de aceptación**
- [x] Un rol que solo tiene `casos.ver` ve los casos en modo de solo lectura, sin "Nuevo caso", "Importar", "Exportar" ni "Archivar", y el API responde 403 a sus escrituras. (En local, el 2026-12-16: `roles-permissions.spec`, en la pantalla y con 11 peticiones al API, y `ticket-permissions.spec.ts`, que recorre cada campo de un caso.)
- [x] Un rol sin `casos.ver` no recibe datos de casos por ninguna ruta, el xlsx del tablero incluido. (En local, el 2026-12-16: `roles-permissions.spec`, por la lista, la búsqueda, los avisos, el id, el código, el adjunto y las descargas, y con un flujo en vivo abierto, al que no le llega el cambio de un caso. `common/auth.spec.ts` lista el permiso de cada ruta. El número de casos de cada entrada de los catálogos es la excepción de la sección 4: lo recibe también quien los edita, y lo fija `named-catalog.spec.ts`.)
- [x] Administrador y Agente se comportan exactamente como en la fase 1. (En local, el 2026-12-16, con lo que agrega la lista de la sección 1: las suites `chromium`, `fresh` y `upgrade` en verde, esta con la v1 y sus tres variantes. De los specs que ya existían solo cambian los que esta fase y la 5 nombran: los de la forma nueva de `api.ts`, los recorridos de pantallas, que agregan las nuevas, y `single-space.ts`, que ahora fija la lista exacta de las pestañas de Configuración de cada rol.)

**Riesgos.**
- Specs que se rompen en cascada: el default de todos los permisos.
- Evasión por la importación o por el alta: un solo `requiredTicketPermissions` compartido.

**Tamaño.** L: unos 35 puntos de la web y unos 25 specs.

---

### Fase 5: visor de auditoría (S/M)

**API.**
- `GET /audit`, acotado al espacio (permiso según Q3), con filtros de rango de fechas, actor y acción, y paginación keyset sobre `id`.
  - (Hecho: `audit/audit-reader.ts`. `from` y `to` son instantes, con `to` sin incluir: los días los arma la web, en la zona horaria del navegador. `actor` es el id de un usuario, `system` o `anonymous`; `action`, una lista de acciones; `before`, el id desde donde sigue. Pide una fila de más para saber si hay otra página, y no cuenta el total. `GET /audit/actors` lista quién tiene filas, para el filtro. De quien escribió un usuario que no existe, la respuesta trae solo el largo, sin la huella. Con el índice `(spaceId,id)`, una página de un espacio con 100 000 filas ajenas lee solo las suyas: lo mide `audit-viewer.db-spec.ts` con su EXPLAIN.)
- `GET /admin/audit` (superadmin): todos los espacios más las filas globales, con filtro por espacio. Devuelve además el tamaño de la tabla (`pg_total_relation_size('"AuditLog"')`), y la sección Auditoría de la consola lo muestra (Q17). (Hecho.)
- No hay rutas que modifiquen: PATCH, PUT y DELETE responden 404. (Hecho.)

**Web.** Un `core/audit-table.ts` compartido (solo lectura, con las acciones en español), que usan `pages/settings/audit-tab.ts` y la sección Auditoría de la consola. (Hecho: es una lista, no una tabla, porque una frase no cabe en una columna de un teléfono. Cada evento es un `<details>` con sus datos en líneas. Las frases están en `core/audit-sentences.ts`, y `api/src/audit/sentences.spec.ts` falla con una acción del API que no tenga la suya. Una acción que la web no conoce muestra su código. No hay búsqueda de texto ni exportación.)

**Pruebas.** e2e `audit.spec`:
- los eventos aparecen (filtrados por `uid`);
- un admin de espacio solo ve su espacio y el superadmin ve todo;
- un agente recibe 403;
- las rutas de edición y borrado responden 404, incluso al superadmin;
- la sección Auditoría de la consola muestra el tamaño de la tabla.

(Hecho. Las rutas de edición y de borrado responden 404 sobre `/api/audit` y `/api/admin/audit`. `roles.*` y `memberships.removed` tienen su fila y su frase en la pantalla.)

`accessibility.spec` y `responsive.spec` cubren la pestaña. (Hecho, y la sección de la consola, también en `short-screens.spec`.)

**Alertas** (10.9): `AlertService`, el aviso en la app para los administradores del espacio afectado y los superadmins, y el webhook opcional `ALERT_WEBHOOK_URL` con el control de SSRF de la fase 2. Pruebas: cada disparador genera un aviso y una llamada al webhook simulado, sin secretos en el JSON. (Hecho: `src/alerts`, con lo que decide cada punto en 10.9. `alerts.spec` corre contra un webhook de verdad, un servicio de la pila de pruebas en la red de Docker, y busca en su JSON y en el log del API lo que no debe estar: la contraseña, el nombre que alguien escribió y la dirección del webhook con su clave.)

**Criterios de aceptación**
- [x] Se cumple lo descrito en las pruebas. (En local, el 2026-12-16: `audit.spec`, `alerts.spec` y los recorridos, en la suite `chromium`; y `audit-viewer.db-spec.ts` y `alerts.db-spec.ts`.)
- [x] En el visor no aparece ningún usuario intentado en texto plano ni ningún secreto. (En local: `audit.spec` y `audit-reader.spec.ts`; de un nombre que no existe, la respuesta trae solo el largo.)
- [x] Superar el umbral de logins fallidos y la entrada de un superadmin a un espacio ajeno generan su alerta. (En local: `alerts.spec`, en la campana, en la consola y en el webhook.)

**Riesgos.**
- Tablas grandes: la paginación.
- Datos personales en los detalles: el saneamiento de 1E y Q17.

---

### Fase 6: paquete de exportación e importación de instalaciones (L)

**API**
- Módulos nuevos `src/spaces/export` y `src/spaces/import` (sección 6.2). Una migración agrega `SpaceStatus.IMPORTING` y reemplaza el trigger de roles de sistema para que acepte también ese estado.
- Los archivos se escriben a disco en streaming. Las guardas contra zip-bombs se adaptan de `xlsx-size.ts`.
- **Entradas (Q9):** el paquete de espacio v2 y el respaldo de una instalación v1 (`.dump` más `adjuntos/`), que el importador convierte por su cuenta. El importador lee el `.dump` con `pg_restore --data-only --file=-` (la imagen del api agrega `postgresql17-client`) y convierte los bloques COPY de las tablas v1 en filas del espacio nuevo, sin restaurarlo en otra base: `support_app` no tiene CREATEDB y el proceso no tiene la URL del dueño (6.2).
- **Archivos grandes** (por encima de los 151 MB y 180 s de nginx; `web/nginx.conf`): también desde la consola, con una subida por partes reanudable o eligiendo un archivo ya copiado a una carpeta del servidor. La CLI `node dist/cli.js space:export|space:import` queda como alternativa.
- La importación tiene una vista previa y luego la ejecución, y se audita.
- El exportador audita `space.exported {incluye}`.
- Por defecto el paquete excluye `passwordHash` y `apiKeyEnc`. Incluir contraseñas exige una frase de paso (Q9).
- La pila desechable para un origen v1 se documenta solo como procedimiento de respaldo.

(Hecho todo, con lo que decidió cada punto en 6.2.)

**Web.** Secciones de la consola "Importar instalación" (subir por partes o elegir un archivo de la carpeta del servidor, paquete v2 o respaldo v1, vista previa, mapeo de usuarios, confirmar, resumen) y "Exportar espacio". (Hecho: la importación es una pantalla, `/consola/espacios/importar`, y la exportación, un diálogo de la lista de espacios.)

**Pruebas.**
- Unitarias del remapeo de ids.
- db-spec de la lectura del respaldo v1: con `e2e/fixtures/v1/soporte-v1.dump`, `pg_restore --data-only --file=-` (cliente 17) entrega los bloques COPY de todas las tablas v1, y el importador los convierte con los conteos de `fixture.json`, sin crear ninguna base.
- db-spec de ida y vuelta (exportar y luego importar): conteos, códigos, historial, autores y sha256 de los adjuntos.
- e2e `space-import.spec` con las dos entradas: el fixture v1 (`soporte-v1.dump` más `adjuntos/`) tal cual, y un paquete v2 que genera el exportador (`node dist/cli.js space:export`) desde ese fixture ya migrado, regenerable con un script nuevo (`npm run fixture:package`).
- Una subida por partes interrumpida se reanuda, y un archivo de la carpeta del servidor se importa sin pasar por nginx.
- **Casos de seguridad:**
  - un paquete con un usuario superadmin se importa como usuario normal;
  - un `storedName` con `../2/<uuid>.pdf` o con `../../../proc/self/environ`, y una entrada symlink, se rechazan o se ignoran;
  - zip-bomb rechazada;
  - las claves de IA no están;
  - las contraseñas no están, salvo en un paquete cifrado.
- Limpieza después de un fallo a mitad de la importación, con los roles de sistema presentes.

(Hechas: `space-package.db-spec.ts`, con el respaldo v1 y la ida y vuelta; `space-transfer.db-spec.ts`, con el API entero; `space-import.spec`; y las de cada archivo que se rechaza, junto a su código. El paquete de `npm run fixture:package` está en `e2e/fixtures/v2/espacio-1.zip`.)

**Documentación.** README "Importar otra instalación como espacio". (Hecho, y "Exportar un espacio" y "Exportar e importar desde la terminal"; en CONTRIBUTING, el formato del paquete y qué hacer con una tabla o una columna nueva.)

**Criterios de aceptación**
- [x] Importar desde la consola el fixture v1 y su paquete v2 crea, en cada caso, un espacio nuevo con los mismos conteos y los mismos códigos SOP, sin tocar `espacio-1`. (En local, el 2026-12-16: `space-import.spec`, con los conteos de `fixture.json`. Y a mano, sobre la v1 ya actualizada: con los dos importados, ninguna fila ni ningún archivo de `espacio-1` cambió, comparados uno por uno antes y después, salvo el contador, que pasa a valer con el segundo espacio, 3.9. Que no cambia ningún otro espacio lo comprueba también `space-package.db-spec.ts`.)
- [x] Un archivo por encima de los límites de nginx se importa desde la consola. (En local: `space-import.spec` sube uno de 160 MB, lo corta en la parte 4, vuelve a abrir la página y sigue solo con las que faltan; el respaldo v1 llega además desde la carpeta del servidor.)
- [x] Ningún archivo del paquete se escribe fuera de `UPLOAD_DIR/<nuevoId>/`. (En local: `space-import.spec` sube un `.zip` con una ruta hacia la carpeta de otro espacio y otro con un enlace, que se rechazan sin escribir nada; `zip-file.spec.ts`, con las demás formas; y cada adjunto recibe un nombre nuevo.)
- [x] Ningún usuario importado tiene poderes globales. (En local: `space-import.spec` lee en la base las cuentas que creó, y `space-package.db-spec.ts`, con un superadmin en el paquete.)

**Riesgos.**
- Memoria y tiempo: streaming, transacciones por lote y el estado IMPORTING.
- Colisiones de nombres de usuario: la vista previa obliga a mapearlas.
- Importar el mismo paquete dos veces: el `storedName` siempre se regenera y el slug es único.

**Tamaño.** L.

---

### Fase 7: MCP por espacio (M)

**MCP** (`server.mjs`)
- `:1`: encabezado.
- `:47-50`: `SUPPORT_SPACE`, y `MCP_SPACE` leído desde `SUPPORT_ENV_FILE`.
- **El espacio de cada petición.** (El plan decía que un token quedaba ligado a un espacio en el login. Los tokens no llevan espacio, 10.2: no hay nada que ligar.)
  - Con `SUPPORT_SPACE` o `MCP_SPACE`, el ingreso lleva `space` y cada petición, `X-Space`; un ingreso nuevo, cuando el token vence, es al mismo.
  - Sin él y con un usuario que está en uno, cada petición lleva en `X-Space` el espacio del primer ingreso, también cuando la instalación tiene uno solo. (El plan decía que con uno solo no se enviaba nada. Un servidor que ingresó entonces seguía sin enviarlo después de crear el segundo, hasta su siguiente ingreso, y si pasaban a su usuario, cerraba el caso del mismo código del otro equipo.) Si pasan al usuario a otro con el servidor en marcha, no se hace nada más hasta que se reinicie, y la respuesta dice en cuál trabajaba. El API de la v1, cuyo ingreso no dice ningún espacio, no recibe ninguno.
  - Sin él y con un usuario que está en varios, no hace nada: responde con la lista de slugs y cómo definir `SUPPORT_SPACE`.
  - Un 403 y un 404 `SPACE_NOT_FOUND` llegan al asistente con lo que hay que decirle a la persona, y nunca se reintentan. Con su único espacio suspendido, el ingreso responde 401, y el texto lo dice si la configuración nombra el espacio o si un ingreso anterior dijo que hay varios. El primer ingreso de una configuración que no lo nombra dice lo mismo que con una contraseña mala, porque el API responde igual a las dos cosas y quien tiene un solo espacio no lee nunca de espacios.
- `:609`: versión 2.0.0 e instrucciones.
- `:631`: `listar_catalogos.espacio`, solo con `SUPPORT_SPACE` o varios espacios: con uno solo, ninguna respuesta lo nombra.

(Hecho, y además: la guía de estilo `.local` se lee solo en el espacio predeterminado, Q11.)

**Pruebas y simulador.**
- `fake-api.mjs` simula varios espacios: un mapa de tokens, datos por espacio, `request.space`, `dataOf`, `suspendSpace` y `removeMembership`.
- Pruebas según el mapa del MCP. `connection.test.mjs:34-41` queda sin cambios, como guarda del espacio único implícito.
- (Hecho: `mcp/test/spaces.test.mjs`.)

**API.** Ningún cambio, salvo `defaultSpace` en la respuesta del ingreso, que dice si el espacio es el predeterminado (Q11).

**Documentación**
- `mcp/GUIA.md`: trabajar solo dentro de un espacio; los códigos son únicos solo dentro de un espacio; nunca copiar datos entre espacios.
- `skills/soporte-casos/SKILL.md`: se pueden conectar varios servidores `soporte-*`.
- Sección MCP del README:
  - una fila para `SUPPORT_SPACE`;
  - un ejemplo con dos espacios (`soporte-acme`, `soporte-beta`) y un archivo env por espacio;
  - la nota de que un MCP v1 sigue funcionando sin cambios con un solo espacio y deja de funcionar en espacios en modo contador, así que se actualiza antes de crear el segundo espacio.
- `.env.example:31` y `CONTRIBUTING.md:432`.
- e2e opcional `mcp-space.spec` (definir `MCP_PASSWORD` en `stack.mjs:75-76`). (Hecho, con asistentes que crea la consola; corre el servidor MCP del proyecto, no un simulador.)

(Hecho todo.)

**Criterios de aceptación**
- [x] Una configuración existente funciona sin cambios. (En local, el 2026-12-16: en la suite `fresh`, el servidor MCP con el `.env` de la instalación, como en la v1, trabaja y ninguna respuesta nombra un espacio; y `connection.test.mjs`, con sus pruebas de antes sin cambios; la fase 8 agrega la de la versión.)
- [x] Un usuario con varias membresías y sin `SUPPORT_SPACE` recibe el error con la lista de slugs. (En local: `mcp-space.spec` y `spaces.test.mjs`.)
- [x] Dos servidores corriendo a la vez quedan aislados. (En local: `mcp-space.spec`, cada uno con el archivo que la consola descarga para su espacio.)

---

### Fase 8: documentación, endurecimiento y publicación v2.0.0 (M)

**README.** Cada fase ya actualizó lo suyo; aquí se revisa todo junto. (Hecho, fila por fila.)

| Sección del README | Cambio |
|---|---|
| Contenido y Características | Espacios, roles, auditoría |
| Instalación | Primer arranque (Q1) |
| Actualizar | Pasa a "Actualizar a la versión 2.0": respaldar primero; `docker compose stop backup`; `git fetch --tags` y `git checkout v2.0.0`; `docker compose pull db` y `docker compose build --pull --no-cache`, como toda actualización desde la fase 0; `docker compose up -d db api web`, sin el respaldo; `docker compose up -d` cuando el api esté healthy, que enciende el respaldo con su imagen nueva (6.3); el primer arranque tarda más; qué cambia; si ningún superadmin puede entrar, `ADMIN_USERNAME` pasa a superadmin (se crea con `ADMIN_PASSWORD`, o se marca si es un Administrador activo; solo se reactiva, con su contraseña y sus sesiones terminadas, si no queda ningún Administrador activo); si queda sin superadmin, poner en `ADMIN_USERNAME` un Administrador activo y reiniciar; el MCP v1 sigue funcionando con un solo espacio y solo hace falta actualizarlo antes de crear el segundo; reversión a `v1.0.0` exportando antes la auditoría; qué hacer ante P3009; no restaurar un dump v1 sobre una instancia con varios espacios |
| Pruebas (289-346) | Suites `fresh` y `upgrade`, `test:db`, CI en `develop` |
| Accesibilidad (347-410) | Selector, banner y consola |
| Cambios en la base de datos (411) | `spaceId`, RLS, control de catálogo |
| Configuración (448-487) | Tabla de variables: `ADMIN_*` es el superadmin inicial; `MCP_*` es el Agente del espacio por defecto; `DIRECT_DATABASE_URL`, `APP_DB_PASSWORD`, `AI_ALLOWED_HOSTS` |
| Personalizar (488-512) | Marca por espacio y de instancia (Q13) |
| Respaldos y Restaurar (514-598) | Un dump cubre todos los espacios; adjuntos por espacio; la restauración afecta a toda la instancia; verificación con RLS; el paquete de espacio como respaldo por espacio |
| Inteligencia artificial | Guía de estilo (Q11) y SSRF |
| Asistentes de IA: MCP | Ver la fase 7 |
| Usuarios y roles (993-1013) | Superadmin, membresías, roles de sistema y personalizados, permisos |
| Arquitectura | Árbol con `spaces/`, `audit/` y el entrypoint |
| Seguridad (1070) | Aislamiento, poderes del superadmin, auditoría inmutable y sus límites, límites conocidos (ids globales, nombres de usuario globales) |

**Otros documentos.**
- `.env.example:22-29`: el texto de ADMIN pasa a describir al superadmin inicial.
- `mcp/GUIA.md:11-15`.
- **CONTRIBUTING:**
  - reglas del inquilino: toda tabla de espacio lleva `spaceId`, política RLS y control de catálogo;
  - decoradores de permisos;
  - reglas de `END_SESSIONS`;
  - prohibición de `allSpaces` para escribir;
  - `test:db`;
  - convenciones e2e;
  - checklist "Publicar una versión".

**Archivos de la publicación.**
- `CHANGELOG.md` (creado en la fase 0): la sección "Sin publicar" pasa a 2.0.0.
- `api/package.json` y `web/package.json` en 2.0.0.
- Capturas de `docs/img` regeneradas con datos inventados.
- `start_period` del healthcheck del servicio `api` (`docker-compose.yml`) según la medición.

**Seguridad** (sección 10):
- Respaldos cifrados con `age` y `BACKUP_AGE_RECIPIENT` (10.7), con la restauración probada.
- README "Seguridad": rotación de `JWT_SECRET` (10.3), DDoS fuera del alcance del código (10.5), respaldos cifrados y lo anotado para después (HTTPS y doble factor del superadmin).

**Hecho en la fase 8:**
- **El README, seguido al pie de la letra** en proyectos desechables, en bash y en PowerShell, con un remoto local donde `main` pasó de la v1.0.0 a la v2.0.0:
  - la instalación desde cero, también con un `change-me` olvidado;
  - la actualización de una v1.0.0 con los datos del fixture, con `mcp/GUIA.md` adaptada, y otra vez después de volver atrás;
  - el segundo espacio, su asistente, y el servidor MCP de la versión 1 y el de la 2 contra uno y contra dos espacios;
  - exportar e importar un espacio desde la terminal, en claro y cifrado;
  - el respaldo y la restauración, en claro y cifrados, con uno y con varios espacios;
  - la restauración cifrada en una máquina limpia (un contenedor con su propio Docker, y solo el README), con el `.env` de antes y con uno nuevo;
  - la vuelta a la v1.0.0, con la copia en claro y con la cifrada;
  - la rotación de `JWT_SECRET`, `APP_SECRET`, `MCP_PASSWORD` y `POSTGRES_PASSWORD`, y la recuperación de un superadministrador sin contraseña.
- **Lo que esa pasada corrigió:**
  - En Windows, `npm install` en `mcp/` dejaba `package-lock.json` como cambiado, y `git checkout` se negaba a pasar a otra versión. Ahora `.gitattributes` lo deja en LF, el README usa `npm ci`, y dice qué hacer la primera vez.
  - La copia de antes de actualizar llevaba solo la fecha: repetir los pasos el mismo día la reemplazaba por una de la base ya actualizada. Ahora lleva la hora.
  - Después de volver a la v1.0.0 desde varios espacios, actualizar otra vez dejaba el API sin arrancar, por las carpetas de los demás. El README dice cómo quitarlas.
  - Cada `docker compose down` dejaba un volumen vacío del servicio `backup` (`tmpfs` en `docker-compose.yml`).
- **La CI completa, en local** (2026-12-16): sus siete jobs, en Windows y en una imitación del runner de GitHub (Ubuntu 24.04 con 4 núcleos, un Docker propio y el usuario sin privilegios), con los pasos leídos de `ci.yml` y un checkout limpio. Las fases 1D a 8 no habían corrido en Linux, y ahí se vio lo que en Windows no:
  - En una tableta, con la letra de Linux, el menú de Exportar quedaba en parte detrás de la barra lateral. Lo tenía también la v1.0.0.
  - Una prueba del API pasaba de los 5 s que da Jest, y otra, de la base de datos, también en Windows con la máquina cargada. Ahora tienen 30 s.
- **La fecha del Espacio 1.** La migración `*_spaces` la escribía en la hora local del servidor, y la consola podía decir el día anterior o el siguiente. La corrige `20261216190000_space_created_at_utc`.
- **Medido con 100 000 casos** (endurecimiento): la actualización desde la v1.0.0 tarda 4,3 s, así que `start_period` sigue en 120 s. Los picos de memoria del API, de los 1 536 MB de su límite: 890 MB con la hoja más pesada que acepta, 290 MB al importar 20 000 casos de 2 000 caracteres, 790 MB con el Excel más grande, 1 010 MB con el PDF más pesado, 570 MB con 30 análisis de imágenes a la vez, 250 MB con 150 MB de adjuntos y 210 MB con el dashboard.
- **Lo que corrigió su verificación:**
  - Una hoja hecha para eso tumbaba o detenía el API de todos los espacios. Con una celda combinada, un ancho de columna o un nombre sobre la hoja entera, un `.xlsx` de 2 KB agotaba su memoria. Un nombre de módulo con miles de espacios lo detenía minutos. Ahora ExcelJS abre el archivo en un proceso aparte (`transfer/xlsx-rows.ts`), con 768 MB y 30 s, y sin las claves de la instalación. Lo que se lee de una celda tiene un tope. Medido en su contenedor con más de 20 archivos hostiles: ninguno lo reinicia, y `/api/health` nunca tardó más de 0,6 s.
  - Con 100 000 casos guardados, importar sube el API a 550 MB: compara la hoja con ellos por páginas, sin tener sus textos en memoria.
  - Quien perdía el acceso mientras su archivo esperaba turno lo recibía igual. `FileQueue` vuelve a comprobar la sesión, el espacio y los permisos de la ruta cuando le toca.
  - Después de cambiar la clave de los respaldos, `.clave-publica` seguía con la anterior (10.7).
  - Un PDF de casos con palabras de miles de letras, sin espacios, detenía el API de todos los espacios dos minutos, y un agente podía hacerlo. Ahora los dos PDF se escriben en un proceso aparte (`common/draw-pdf.ts`), con 768 MB y 30 s, y pasan por `FileQueue`. El más pesado que se admite tarda unos 14 s, y mientras tanto `/api/health` responde en menos de 0,1 s.
  - Diez análisis de imágenes a la vez, de un solo equipo, agotaban la memoria del API. Las imágenes ya no llegan a la memoria sino al disco, y las que se envían a la vez tienen un tope por espacio y otro para toda la instalación.
  - Un adjunto que se llama `….age` se copiaba sin cifrar antes de poner la clave, y `backup.sh encrypt` lo dejaba así sin decirlo (10.7).
  - Doce dashboards a la vez de un espacio con 100 000 casos ocupaban las diez conexiones a la base de datos, y los demás espacios recibían un 503. Ahora cada espacio tiene dos lecturas a la vez, entre todas usan la mitad de las conexiones, y quienes piden lo mismo comparten una (`dashboard/dashboard-readings.ts`). Medido: con 24 a la vez, otro espacio responde en menos de 0,1 s.
  - Veinte ingresos a la vez, que una sola dirección puede enviar sin tener cuenta, detenían el API de todos los espacios más de 4 s: bcrypt trabaja en su único hilo. Ahora va una contraseña a la vez (`passwordWork`), y mientras dura, lo demás responde en 0,2 a 0,4 s.
  - La cola de los archivos solo tenía límite por espacio. Con varios equipos, uno podía esperar más que los 180 s de nginx, y el API lo hacía para nadie. Ahora los espacios se turnan (`common/turns.ts`), el que espera 120 s recibe un 429 que lo explica, y el de quien cerró la conexión no se hace.
  - El 429 de quien crea usuarios con nombres repetidos no decía en `Retry-After` cuánto falta.
- **Lo que queda como límite:** el Excel más grande ocupa el proceso del API cerca de 1,5 s. Está en el README.

**Compuerta de publicación.** La prueba con copia real (6.4) y el checklist de la sección 7.

**Criterios de aceptación**
- [ ] Pasan todas las compuertas de la sección 7, y el tag `v2.0.0` está publicado con su Release. (Falta lo que la sección 7 deja al dueño.)

---

## 9. Preguntas para el dueño

Cada pregunta abierta trae el default que asume el plan; el trabajo avanza con él y el default se puede cambiar después. Las marcadas "(decidido)" ya están resueltas y conservan su número para que las referencias sigan valiendo.

1. **Instalaciones nuevas (decidido).** El primer arranque deja "Espacio 1" (lo inserta la migración `*_spaces`), con el admin del `.env` como superadmin y Administrador, y siembra en él los 19 módulos de la v1 (`seed.service.ts:12-32`), igual que la v1. Una instalación nueva de un solo equipo nunca ve selector, banner ni nombre de espacio; el superadmin solo tiene la entrada "Consola" en el menú de su cuenta (fase 3), y el usuario MCP del `.env` tiene membresía. Esto define la suite `fresh` y el texto de instalación.
2. **URL con un solo espacio (decidido).** Mientras exista un solo espacio, la web conserva las URLs de la v1 sin prefijo (`/casos`, `/tablero`, `/dashboard`, `/configuracion`) y ninguna petición lo nombra: el API usa el espacio implícito. El prefijo `/o/<slug>/…` se usa desde el segundo espacio, y entonces las URLs sin prefijo redirigen al espacio activo.
3. **Acciones fuera de los 11 permisos.** La lista de 11 permisos es fija y no se agrega ningún permiso nuevo. Queda abierto cómo se reparten estas acciones; la matriz de la sección 4 usa los mismos valores.
   - **Única excepción al reparto:** el logo y el visor de auditoría del espacio quedan reservados al rol de sistema Administrador (el logo, también al superadmin). Sigue el diseño acordado ("los administradores de cada espacio ven su auditoría") y el logo de la v1, que solo cambiaba un ADMIN. Un rol personalizado con los 11 permisos no los obtiene.
   - Pregunta: ¿se mantiene esa excepción o se asignan a `usuarios.gestionar`, que Agente no tiene?
   - **Default: se mantiene la excepción.**

   | Acción | Default propuesto |
   |---|---|
   | Ajustes de recordatorios | `config.sla` |
   | Logo del espacio | Rol de sistema Administrador y superadmin |
   | `DELETE /tickets/:id` | `casos.archivar`, auditado (`ticket.deleted`), porque su TicketHistory se borra en cascada |
   | Reabrir un caso resuelto | `casos.cerrar` |
   | Respuesta con IA | `casos.editar` o `casos.cerrar` |
   | Análisis con IA | `casos.editar` |
   | "Crear empresa" desde el formulario del caso | `catalogos.editar` (Agente lo tiene) |
   | Importar filas ya resueltas o archivadas | Las resueltas exigen `casos.cerrar` y las archivadas `casos.archivar`, como el alta |
   | Visor de auditoría del espacio | Rol de sistema Administrador |
   | xlsx del tablero | `dashboard.ver`, `exportar` y `casos.ver` |

4. **Logins fallidos en la auditoría del espacio.**
   - Pregunta: ¿se copia el login fallido de un usuario existente en cada espacio donde es miembro?
   - **Default: sí.** Se escribe sin esperar y por el mismo camino que para usuarios inexistentes, que solo guardan un hash.
   - Alternativa: solo filas globales.
5. **Campos globales del usuario.**
   - Un admin de espacio no edita la contraseña, el nombre ni el estado global de un usuario que es superadmin o que pertenece a otros espacios. **Default: solo el superadmin puede.** Decidido el 2026-12-15 con ese default, e implementado en 1D. Es una diferencia visible para un equipo único, porque en la v1 otro administrador sí podía editar al admin del `.env` (`users.service.ts:81-118`): está en el CHANGELOG.
   - ¿Puede un admin de espacio agregar un nombre de usuario que ya existe? **Default: no.** El 409, limitado por frecuencia y auditado, avisa que el nombre existe, y solo la consola puede vincular al usuario existente.
6. **Eliminar un espacio.**
   - Pregunta: ¿purgar de inmediato y sin vuelta atrás, o una baja lógica con `deletedAt` y un período de retención?
   - **Default: purgar de inmediato**, con `deletedAt` como paso previo y purga reanudable. El espacio por defecto no se puede eliminar.
   - ¿Se podan sus archivos en `backups/adjuntos`? Hoy nunca se podan, y el espacio también sigue en los dumps durante `BACKUP_KEEP_DAYS`. **Default: no se podan**, como hoy; el espacio sale de los dumps cuando vence `BACKUP_KEEP_DAYS`, y su carpeta `adjuntos/<spaceId>/` se puede borrar a mano.
7. **Slugs.**
   - Pregunta: ¿inmutables una vez creados, o renombrables con alias?
   - **Default: inmutables**; `SUPPORT_SPACE` del MCP y los marcadores dependen de ellos.
8. **Autenticación del MCP en cada espacio (decidido).** Cada espacio tiene su usuario asistente (`isAssistant`, rol Agente, con contraseña), que reutiliza los límites de login, las versiones de sesión y la auditoría. No hay tokens de API.
9. **Importar instalaciones.** (Implementado en la fase 6, con todos sus defaults.)
   - ¿Formato? **Default: la consola acepta las dos entradas**: el paquete de espacio v2 y el respaldo de una instalación v1 (`.dump` más `adjuntos/`), que el importador convierte por su cuenta (lee el `.dump` con `pg_restore --data-only`, sin restaurarlo en otra base; 6.2). La pila desechable queda solo como procedimiento de respaldo.
   - ¿Contraseñas? **Default: el paquete no las incluye**; los usuarios importados quedan sin contraseña y con `mustChangePassword`. Opción: incluirlas solo en un paquete cifrado con frase de paso.
   - ¿Colisiones de nombres de usuario? **Default: mapeo obligatorio en la vista previa.**
   - ¿Archivos por encima de los 151 MB / 180 s de nginx? **Default: también desde la consola**, con una subida por partes reanudable o eligiendo en la consola un archivo ya copiado a una carpeta del servidor. La CLI queda como alternativa.
   - ¿Puede un admin de espacio descargar el paquete de su espacio? **Default: solo el superadmin.**
10. **Módulos de los espacios nuevos.**
    - Opciones: sembrar los 19 módulos de `seed.service.ts:12-32`, que están pensados para ERP; empezar vacío; o usar una lista genérica corta.
    - **Default: empezar vacío.** Solo aplica a los espacios creados desde la consola; el Espacio 1 de una instalación nueva siembra los 19 módulos, como la v1 (Q1).
11. **Guía de estilo de respuestas** (`api/assets/estilo-respuestas*.md`, que leen `ai.service.ts:320-333` y `mcp/server.mjs:28`).
    - **Default nuevo, implementado en las fases 6 y 7:** la guía `.local` (la del equipo anfitrión) solo se usa en el espacio por defecto; los demás espacios usan la guía general. (En el API, `ai.service.ts`; en el servidor MCP, por `defaultSpace` de la respuesta del ingreso. Si el API rechaza el ingreso, o pide elegir entre varios espacios, `leer_guia` da la general y dice por qué. Con el API apagado y sin un espacio nombrado sigue valiendo la del anfitrión, como cuando había uno solo.)
    - Alternativa: una guía por espacio en Setting, con lo que `leer_guia` pasaría a llamar al API.
12. **SSRF del proveedor de IA "compatible".**
    - **Default, implementado en la fase 2:** bloquear redes privadas, loopback, link-local y los servicios de compose, salvo los hosts de `AI_ALLOWED_HOSTS`.
    - Pregunta: ¿además, restringir ese proveedor al superadmin? **Default: no**; basta `config.ia` con el control de SSRF.
13. **Logo de la pantalla de login con varios espacios.**
    - Opciones: el ícono por defecto del producto, o un logo de instancia que gestiona el superadmin (`InstanceSetting`).
    - **Default: el ícono por defecto.**
14. **Mecánica de publicación.**
    - (decidido) El dueño etiqueta el `main` actual como `v1.0.0` en la fase 0 y publica el tag (`git push origin v1.0.0`), porque lo necesitan la reversión y el fixture, también en otro clon. `api` y `web` pasan a 2.0.0 con la publicación, igual que el tag.
    - ¿La GitHub Release se crea sola al empujar el tag o a mano? **Default: a mano.** (Está en "Publicar una versión", de `CONTRIBUTING.md`.)
15. **Contraseña de `support_app`.**
    - **Default nuevo:** una contraseña propia. `APP_DB_PASSWORD` es opcional; si está vacía, `db-roles` la deriva de `APP_SECRET` (HMAC-SHA256 de la etiqueta `support-tickets-db-app-password` con `APP_SECRET` como clave, en hex y en Node; 3.6). Se vuelve a aplicar en cada arranque: cambiar `APP_SECRET` o `APP_DB_PASSWORD` y reiniciar la cambia. No hay variable nueva obligatoria y la actualización es transparente.
    - El nombre del rol también es opcional: `APP_DB_USER`, con default `support_app`. Dos instalaciones en el mismo clúster de PostgreSQL necesitan nombres distintos: el rol es del clúster, y con el mismo nombre se pisan la contraseña y cada una puede leer los datos de la otra (S6).
    - Si `DATABASE_URL` viene definida, el rol y la contraseña salen de ella, y esta contraseña no se aplica.
    - Alternativa descartada: reutilizar `POSTGRES_PASSWORD`, porque ata el rol de la app al superusuario.
16. **Superadmin después del login (decidido).** Una sola condición rige el login, el shell y el banner: hay exactamente un espacio no eliminado (activo o suspendido) y el superadmin es miembro de él.
    - Si se cumple, entra directo: sin selector, sin "Cambiar de espacio" y sin banner, y abre la consola desde el menú de su cuenta. Así prevalece el espacio único implícito.
    - En cualquier otro caso: selector después del login, siempre con el botón "Consola de superadmin"; con cero espacios, el estado vacío "Todavía no hay espacios" lleva a ese botón. El banner "Estás en <nombre> como superadmin" aparece siempre que está dentro de un espacio, sea miembro o no.
    - El botón y los enlaces a la consola llegan con su interfaz, en la fase 3.
17. **Retención y datos personales de AuditLog (decidido).** AuditLog es inmutable: nadie edita ni borra filas, ni la app, ni el superadmin, ni una tarea del operador. En la v2.0.0:
    - no hay retención;
    - el crecimiento queda acotado por el tope de logins fallidos;
    - no se guarda texto plano de usuarios inexistentes;
    - la consola informa el tamaño de la tabla (fase 5).
18. **Ids globales visibles.** `Ticket.id`, `Attachment.id` y `TicketNote.id` son SERIAL globales. Sus saltos permiten deducir la actividad de otros espacios.
    - **Default:**
      - la web usa el código en los enlaces nuevos (`?caso=SOP-…`);
      - las rutas del API conservan los ids;
      - la limitación se documenta en Seguridad.
    - Alternativa: ids opacos (UUID) en las rutas.
19. **Dependabot antes de la v2.0.0.** GitHub lee `.github/dependabot.yml` solo desde la rama por defecto (`main`), y el `schedule` de un workflow también. Si el archivo llega a `main` con la v2.0.0 (fase 8), Dependabot no propone actualizaciones de versión durante las fases 1 a 7. El job de dependencias e imágenes no tiene `schedule`: corre con un push o un PR a `develop`, y a mano solo desde que el `ci.yml` de `main` tiene `workflow_dispatch` (GitHub solo ofrece lanzar a mano un workflow cuya versión en la rama por defecto lo tiene), que hoy no lo tiene (10.8).
    - Pregunta: ¿se llevan el archivo y el disparador a `main` antes, o se espera a la v2.0.0 y se anota en el CHANGELOG?
    - **Default: llevar a `main`, en un PR propio antes de la v2.0.0, `dependabot.yml` y el `workflow_dispatch:` de `ci.yml`** (solo ese disparador; el resto del `ci.yml` de `develop` llega con la v2.0.0). (Al 2026-12-16, sin hacer: `main` no tiene ninguno de los dos. Si el dueño no abre ese PR, llegan con la v2.0.0.) El archivo ya apunta a `develop` con `target-branch`. El PR sigue el camino de un hotfix (sección 7): sale de `main` y luego se fusiona en `develop`. Con el archivo en `main`, cada PR de versión de Dependabot hacia `develop` corre la CI completa, el job de dependencias e imágenes incluido: ese es todo el efecto del default sobre ese job, que sigue sin correr solo. Con el disparador, la CI de `develop` se puede lanzar a mano desde la pestaña Actions. Sin `schedule` antes de la v2.0.0: un `schedule` corre el `ci.yml` de `main` sobre `main`, que no tiene ese job hasta entonces.

---

## 10. Seguridad: endurecimiento

Medidas acordadas con el dueño, además del aislamiento de las secciones 3 a 5. Lo que un equipo de un solo espacio nota de ellas está en la lista de la sección 1 («Espacio único implícito»), y nada más.

### 10.1 Resumen

| # | Medida | Fase |
|---|---|---|
| 1 | Sesión del navegador en cookie `HttpOnly` y protección CSRF | 2 |
| 2 | JWT con algoritmo fijo y rotación de `JWT_SECRET` documentada | 2 (rotación: 8) |
| 3 | Contraseñas: mínimo 10, lista de comunes, bcrypt 12 con rehash al entrar | 2 |
| 4 | DoS: límites en nginx, tamaño de cuerpo por ruta, tope de flujos SSE por usuario, `statement_timeout` | 1A (base) y 2 (nginx y SSE) |
| 5 | Prohibición de SQL crudo sin parámetros | 0 |
| 6 | Respaldos cifrados | 8 |
| 7 | Dependencias e imágenes revisadas en la CI | 0 |
| 8 | Alertas de seguridad | 5 |

**Anotado para después (decisión del dueño, fuera de la v2.0.0):**
- **HTTPS obligatorio.** Hoy la instalación sirve HTTP en `:4300`, y en la misma red se pueden capturar contraseñas y la cookie de sesión. El README ya recomienda un proxy con HTTPS. Cuando se haga: proxy con certificado (también en la red interna), HSTS y cookie `Secure` siempre.
- **Doble factor (TOTP) para el superadmin.**

### 10.2 Sesión del navegador en cookie `HttpOnly`

Hoy la web guarda el token en `localStorage` (`web/src/app/core/auth.ts:62-68`): un XSS podría leerlo. La CSP estricta (`web/security-headers.conf`) lo mitiga, pero la cookie `HttpOnly` lo impide: JavaScript no la puede leer.

- **Cookie.** El login y el cambio de contraseña responden `Set-Cookie: st_session_<8 hex>=<jwt>; HttpOnly; SameSite=Strict; Path=/api`, con `Max-Age` igual a lo que le queda al token. `Secure` se agrega cuando la petición llegó por HTTPS (`req.secure`, con el `trust proxy` de `app.setup.ts:11`); con HTTP no se puede, porque el navegador la descartaría.
- **Nombre de la cookie.** El sufijo son los primeros 8 hex de un HMAC-SHA256 con `JWT_SECRET` como clave y la etiqueta fija `support-tickets-session-cookie`. Las cookies no distinguen puertos: con el nombre `st_session` para todas, dos instalaciones en la misma máquina (la que se usa, en `:4300`, y una de prueba en otro puerto) se sobrescribirían la sesión, y cada login cerraría la de la otra. Cambiar `JWT_SECRET` cambia también el nombre: la cookie anterior queda sin uso hasta que vence, como su token, que ya no vale. (Este plan decía `st_session` a secas.)
- **Contenido.** El JWT de la cookie solo identifica al usuario (`{sub, ver}`, sin espacio): el espacio activo no vive en la cookie, porque es una sola por navegador y cada pestaña puede estar en otro espacio.
- **Espacio de cada pestaña.** La web envía `X-Space: <slug>` en cada petición (del prefijo de la URL, o nada con un solo espacio). `JwtGuard` resuelve el espacio con la misma regla de la fase 2: con `X-Space`, ese espacio si el usuario tiene acceso (si no, el mismo 404 que un slug inexistente); sin `X-Space`, la única membresía usable o la entrada directa del superadmin (Q16); en otro caso, 409 `SPACE_REQUIRED`. La membresía se comprueba en cada petición, como hoy `sessionStands`.
- **CSRF.**
  - `SameSite=Strict` impide que otro sitio envíe la cookie.
  - Además, toda petición autenticada por cookie que no sea GET o HEAD exige el header `X-Soporte-Client: web`. Un formulario de otro sitio no puede ponerlo, y el API no habilita CORS, así que un `fetch` de otro origen con ese header no pasa el preflight.
  - Si llega `Origin`, debe ser el del propio sitio. La regla completa (`common/own-site.ts`), en orden:
    1. `X-Soporte-Client: web`, siempre. Sin él, 403.
    2. Si llega `Sec-Fetch-Site` (el navegador lo manda por HTTPS y a localhost), decide él: solo pasa `same-origin`. Lo calcula el navegador, ninguna página puede escribirlo, y no depende de lo que hagan los proxies con el host.
    3. Si no llega (HTTP en una red interna) y hay `Origin`, su host y su puerto tienen que ser los de `Host` o los de `X-Forwarded-Host`. `web/nginx.conf` pasaba `Host $host`, que no lleva el puerto: con la web en `:4300`, ningún cambio habría pasado. Ahora pasa `$http_host`. El proxy de `ng serve` deja el `Host` como llegó. El esquema no se compara, porque detrás de un proxy con HTTPS el API solo ve HTTP.
    4. Si hay un proxy del operador delante (más de una dirección en `X-Forwarded-For`, o `TRUST_PROXY_HOPS` mayor que 1) que cambia el `Host` y no manda `X-Forwarded-Host`, no hay con qué comparar: protege solo el punto 1. Rechazar ahí dejaría a todos sin poder guardar.
  - Un 403 por el host deja un aviso en el log, como mucho uno por minuto, con el `Origin` y el `Host` recibidos y lo que hay que cambiar en el proxy (README, "Acceso desde otras máquinas").
- **Clientes que no son navegador.** El MCP y cualquier otro cliente siguen usando `Authorization: Bearer`, sin cookie ni CSRF. Si llegan los dos, gana el header y la cookie se ignora. Solo cuenta `Bearer`: un proxy que pide su propia contraseña hace que el navegador mande `Authorization: Basic` en cada petición, junto a la cookie, y eso no es una sesión.
- **Cierre de sesión.** `POST /auth/logout` (nuevo) borra la cookie. Es una ruta pública, para poder borrar también la de una sesión que ya terminó, y pasa por la misma regla de CSRF. El cierre en todas partes sigue siendo `END_SESSIONS`.
- **SSE.** `core/live.ts` ya lee el flujo con `fetch` (`live.ts:54`): pasa a `credentials: 'same-origin'` en lugar del header. (Hecho.)
- **Pestañas.** La sincronización entre pestañas usa un marcador sin secretos en `localStorage` (`st.user` y un contador de sesión), nunca el token. (Hecho: el contador es `st.session`.)
- **Migración sin fricción.** Al cargar, si la web encuentra un token v1 en `localStorage`, lo canjea una vez por la cookie (`POST /auth/session` con `Authorization: Bearer`) y lo borra. Nadie tiene que volver a entrar. (Hecho: `Auth.opened`. Todo lo demás espera ese canje, y si el servidor no responde, el token queda para el intento siguiente.)
- **Consecuencias en la fase 2:** no hay un token por espacio; `POST /auth/space` no emite token (solo valida el acceso, devuelve el espacio y audita `auth.space_entered`); y el `dedupeKey` de la entrada del superadmin usa el `iat` del JWT de la cookie.

### 10.3 JWT

- Firma y verificación con `algorithms: ['HS256']` explícito (`session-token.ts:28`, `jwtOptions`), para que nunca se acepte otro algoritmo. (Hecho.)
- Se mantienen: secreto con largo mínimo y sin el valor de ejemplo (`env-check.ts`), vida de 12 h (`DEFAULT_TOKEN_LIFETIME`) y revocación inmediata por `tokenVersion` en cada petición.
- **Rotación (README, fase 8):** cambiar `JWT_SECRET` y reiniciar cierra todas las sesiones de todos los usuarios. Es el paso a seguir si se sospecha que el secreto se filtró. (Hecho: "Cambiar los secretos", con los demás secretos del `.env`. Probado con una sesión abierta, que recibe 401, y con un servidor MCP en marcha, que vuelve a ingresar solo.)

### 10.4 Contraseñas

- **Mínimo 10 caracteres** para contraseñas nuevas o cambiadas (hoy 6: `auth.controller.ts:15` y `users.service.ts:19,27`). Las contraseñas existentes siguen sirviendo para entrar; el mínimo solo se exige al cambiarlas.
- **Lista de contraseñas comunes** incluida en el API (sin llamadas externas): una contraseña nueva que esté en la lista, o que sea igual al nombre de usuario, se rechaza con un 400 que lo explica. (Hecho: `users/passwords.ts` y `api/assets/common-passwords.txt`, unas 5 300 entradas en minúsculas, armadas en el repositorio con palabras, nombres, fechas y secuencias de teclado muy usadas en español y en inglés; se comparan sin distinguir mayúsculas.)
- **bcrypt costo 12** (hoy `PASSWORD_COST = 10`, `credentials.ts:25`). `DUMMY_HASH` pasa al mismo costo, para que el login siga tardando lo mismo exista o no el usuario. Un login correcto con un hash de costo menor lo vuelve a calcular con costo 12 (sin `END_SESSIONS`). (Hecho. Mientras un usuario no vuelve a entrar, su hash sigue en costo 10, y rechazarlo tardaría la cuarta parte que a uno que no existe: `restOfTheWork`, en `auth.service.ts`, completa el trabajo que falta con comparaciones de los costos intermedios.)
- Las contraseñas del `.env` (`ADMIN_PASSWORD`, `MCP_PASSWORD`) que no cumplan el mínimo dan un aviso al arrancar, no un error. (Hecho en `env-check.ts`: también si son de las más usadas o iguales a su nombre de usuario.)
- (Agregado en la fase 8: una contraseña a la vez en todo el API, `passwordWork` en `users/credentials.ts`. El costo 12 hace cuatro veces el trabajo del anterior, en el hilo que atiende a todos.)

### 10.5 DoS

- **nginx** (`web/nginx.conf`):
  - `limit_req` por IP para `/api/` y uno más estricto para `/api/auth/login`; `limit_conn` por IP. Los valores se leen del entorno, como `API_RATE_LIMIT`.
  - `client_max_body_size` de 1 MB por defecto; los 151 MB de hoy (`nginx.conf:21`) quedan solo para las rutas de subida de adjuntos y de importación.
  - `client_body_timeout` y `client_header_timeout` cortos, contra conexiones lentas.
  - (Hecho: `web/limits.sh` escribe los límites al arrancar el contenedor, con `NGINX_API_RATE_LIMIT` (30 000 por minuto, y la décima parte de una vez), `NGINX_LOGIN_RATE_LIMIT` (120 por minuto) y `NGINX_MAX_CONNECTIONS` (500), y no lo deja arrancar si uno no es un número. Son altos a propósito: con Docker Desktop todos los equipos llegan desde una sola dirección, y una sola pestaña pide varias cosas a la vez. El límite que distingue a cada persona sigue siendo el del API. La dirección de cada cliente sale de `X-Forwarded-For` según `TRUST_PROXY_HOPS`, con una expresión cuyo tiempo no se dispara con una cabecera larga: nginx la necesita antes de contar la solicitud, así que ningún límite la protege (lo prueba `limits.spec`). Las imágenes de la IA y el logo tienen su propio tope, 34 MB. Las cabeceras tienen 10 s y el cuerpo, 20 s entre una lectura y la siguiente. Lo que nginx rechaza lleva la forma de los errores del API, en español, y un 429, `Retry-After`.)
- **SSE:** como máximo N flujos abiertos por usuario (default 10, configurable). El que pasa el tope recibe 429 y el más viejo no se corta. (Hecho: `EVENTS_MAX_STREAMS`.)
- **PostgreSQL** (`ensureDbRoles`, 1A): `ALTER ROLE support_app IN DATABASE <base> SET statement_timeout = '30s'` y `idle_in_transaction_session_timeout = '60s'`. `IN DATABASE` limita el ajuste a esta base: sin él, valdría en todo el clúster (3.6). La importación (`IMPORT_TRANSACTION`, `sheet-import.ts:118`, 120 s) sube el suyo a 120 s dentro de su transacción: `set_config('statement_timeout', IMPORT_STATEMENT_TIMEOUT, true)` (`:121`), que equivale a `SET LOCAL` con el valor como parámetro (10.6).
- Se mantienen el límite general por usuario o IP (`throttle.ts`), el bloqueo por intentos fallidos y el límite de logins fallidos por IP.
- (Agregado en la fase 8: lo que ocupa el hilo, la memoria o una conexión del API durante segundos va por turnos entre los espacios, con `Turns`: las contraseñas, los archivos y las lecturas del dashboard.)
- **Fuera del alcance del código:** un DDoS de volumen se frena antes de llegar al servidor (no exponerlo a internet, o un servicio de mitigación delante). Se documenta en Seguridad (fase 8). (Hecho: "Límites conocidos" del README.)

### 10.6 SQL crudo

- Hoy todo el SQL escrito a mano usa plantillas parametrizadas (`` $executeRaw`…` ``) y no hay ninguna `$queryRawUnsafe` ni `$executeRawUnsafe`.
- Una regla de ESLint (`no-restricted-properties`) en `api/` prohíbe `$queryRawUnsafe` y `$executeRawUnsafe`. `set_config` y las demás sentencias nuevas (secciones 3.3 y 3.5) pasan sus valores como parámetros, nunca concatenados.
  - El id del espacio va como texto: `` $executeRaw`SELECT set_config('app.space_id', ${String(spaceId)}, true)` ``. Un número de JS se enlaza como bigint y `set_config` falla con P2010 (S4).
  - Las sentencias de roles de `ensureDbRoles`, que no aceptan parámetros, reciben sus valores por `set_config(…, true)` y los arman con `format(%I, %L)` dentro de un bloque `DO` (3.6).
  - La misma regla prohíbe `Prisma.raw`, que mete su texto tal cual dentro de una plantilla. El único uso es el nombre de una base de prueba en `api/src/database/testing.ts` (un identificador, que una sentencia no recibe como parámetro), revisado contra una lista de caracteres permitidos y con la regla apagada solo en esa línea. La otra excepción, también apagada en una sola línea, es `api/src/database/migrations.db-spec.ts`: corre con `$queryRawUnsafe` el archivo del repositorio `e2e/scripts/upgrade-invariants.sql`, una consulta que no recibe valores.

### 10.7 Respaldos cifrados

- `backup/backup.sh` cifra con [age](https://age-encryption.org/) a una clave pública (`BACKUP_AGE_RECIPIENT`): el dump (`soporte-*.dump.age`) y cada adjunto nuevo al copiarlo (`adjuntos/<espacio>/<archivo>.age`).
- La clave privada no vive en el servidor: quien robe los respaldos no puede leerlos.
- Sin `BACKUP_AGE_RECIPIENT`, los respaldos siguen como hoy y el log avisa en cada copia. Así una instalación existente no se rompe al actualizar.
- El README explica cómo generar la clave, guardarla fuera del servidor y restaurar (`age -d`).
- **Hecho (fase 8), y además:**
  - Las claves que propone el README son las de `age-keygen -pq`, que resisten a un computador cuántico. Una X25519 de las de antes también vale.
  - `backup.sh encrypt` reemplaza por su copia cifrada lo que la carpeta ya tenía, también las copias de la v1 enlazadas en `adjuntos/1/`, sin duplicar disco. `backup.sh decrypt` deja en otra carpeta el respaldo y sus adjuntos en claro, para restaurar: lee la clave de la terminal, sin mostrarla, o de la entrada estándar, y nunca la escribe en el disco.
  - Un `BACKUP_AGE_RECIPIENT` que no sirve detiene el respaldo, en lugar de dejarlo sin cifrar.
  - La carpeta guarda la clave pública que se usa (`.clave-publica`), que sirve para configurar una máquina nueva. Al cambiarla, las de antes pasan a `.claves-publicas-anteriores`, y el log avisa mientras `adjuntos/` tenga copias cifradas.
  - No cifra los demás archivos de la carpeta, como un CSV de la auditoría. Un adjunto cuyo propio nombre termina en `.age` se reconoce por cómo empieza su contenido: copiado sin cifrar, pasa a ser `….age.age`. Solo uno que alguien adjuntó ya cifrado con age se deja como está.
  - Lo prueba `stack.mjs backup-check`, en la suite `upgrade`.

### 10.8 Dependencias e imágenes

- `.github/dependabot.yml`: npm de `api/`, `web/`, `mcp/` y `e2e/`, las imágenes de Docker y las acciones de GitHub.
  - GitHub lee este archivo solo desde la rama por defecto (`main`), y un `schedule` de un workflow también. Si el archivo llega a `main` con la v2.0.0 (fase 8), Dependabot no propone actualizaciones de versión durante las fases 1 a 7. El default (Q19) lleva a `main` antes de la v2.0.0 el archivo y el `workflow_dispatch:` de `ci.yml`. El job de dependencias e imágenes no tiene `schedule` ni lo gana con eso: corre con cada push o PR a `develop`, también con los PR de Dependabot, y a mano desde que `main` tiene el disparador.
  - Las versiones de Node, PostgreSQL y nginx se cambian a mano: `dependabot.yml` ignora la mayor de Node y la de PostgreSQL, y la menor de nginx, que marca su rama estable (par, `1.30`; la siguiente sale cada abril). Con las etiquetas de hoy (`node:22-alpine`, `postgres:17-alpine`, `nginx:1.30-alpine`), la entrada de Docker no tiene qué proponer para ellas: queda para las imágenes que se agreguen. Lo que trae los arreglos de cada etiqueta es `pull: true` en `api`, `web` y `backup` de `docker-compose.yml`, que baja la imagen base en cada construcción, más el "Actualizar" del README, que también baja la de `db` y construye de cero.
- Job nuevo en la CI: `npm audit --audit-level=high --omit=dev` en cada paquete, y un escaneo de las imágenes construidas (por ejemplo Trivy) que falla con vulnerabilidades altas o críticas que tengan corrección.
  - Excepción, `e2e/`: todos sus paquetes son de desarrollo, así que `--omit=dev` no revisaría nada. Se revisa el árbol entero con `--audit-level=critical`: sus pruebas corren contra una pila desechable y con archivos que ellas mismas hacen, donde una vulnerabilidad alta no llega, y lo que sí llegaría es un paquete malicioso, que los avisos califican como crítico.
  - `api/` sube con `overrides` de `package.json` tres paquetes cuya versión corregida no piden todavía sus padres: `deepmerge-ts` (a la 8) y `effect`, del CLI de Prisma 6.19 (la última 6.x; npm audit solo los corrige con Prisma 7), y `unzipper` (a la 0.12), de exceljs, que el API usa sin su lector en streaming. Cada uno se quita cuando su padre lo pide por su cuenta.
  - Se escanean las imágenes de `api/`, `web/` y `backup/`. La de `backup` es `postgres:17-alpine` con un script y el paquete `age` de Alpine (10.7), así que cubre también la imagen del servicio `db`, salvo `gosu`, que el escaneo salta (`skip-files`, `ci.yml`). La imagen de postgres lo corre una vez al arrancar, solo para pasar de root al usuario postgres; sus avisos son de la biblioteca estándar de Go con la que se compiló, código que gosu no usa, y solo una imagen nueva de postgres trae uno recompilado. Una vulnerabilidad alta de gosu deja el job en verde.
- **Imágenes sin lo que no se usa** (fase 0).
  - La etapa final de `api/Dockerfile` borra npm, npx, corepack y yarn (`:33-36`). El npm que trae `node:22-alpine` arrastra paquetes con vulnerabilidades altas y críticas que Trivy marca, y nada lo usa en ejecución. El CMD llama a Prisma con `node node_modules/prisma/build/index.js migrate deploy && exec node dist/main.js` (`:52`), y así lo hará el entrypoint de 1A (3.6). Ningún comando dentro de la imagen del api puede usar `npx` ni `npm`, tampoco los del README.
  - La etapa nginx de `web/Dockerfile` corre `apk upgrade --no-cache` (`:16`): toma los arreglos de los paquetes de Alpine sin esperar una imagen nueva de nginx. Docker reutiliza esa capa mientras la imagen de nginx no cambia, así que solo vuelve a correr en una construcción sin caché. Por eso el "Actualizar" del README construye con `docker compose build --pull --no-cache`, y `docker-compose.yml` lleva `pull: true` en `api`, `web` y `backup`.

### 10.9 Alertas

- `AlertService` revisa la auditoría (sección 5) al escribirla y avisa cuando:
  - un usuario o una IP superan un umbral de logins fallidos en una ventana (`auth.login_failed`);
  - un superadmin entra a un espacio del que no es miembro (`auth.space_entered` con `viaSuperadmin`);
  - se otorga o revoca superadmin, o se suspende o elimina un espacio;
  - se exporta un espacio completo (`space.exported`, hecho en la fase 6: la ven los administradores del espacio y los superadmins).
- **Canales:** un aviso en la app (para los administradores del espacio afectado y para los superadmins) y, si está definido, un webhook (`ALERT_WEBHOOK_URL`) con un JSON sin secretos.
- El webhook pasa por el mismo control de SSRF que el proveedor de IA (fase 2), con su propia lista de hosts permitidos.
- Las alertas no se pueden silenciar desde un espacio; sí se ajustan los umbrales en el `.env`.

**Hecho (fase 5):**
- **De dónde salen.** `AuditService` le muestra cada evento a `AlertService` antes de escribirlo, y la alerta va en la transacción de su fila: existe si existe lo que la causó. Ningún otro servicio sabe de ellas.
- **Umbrales.** `ALERT_USER_FAILURES` y `ALERT_ADDRESS_FAILURES` (10 los dos) en `ALERT_WINDOW_MINUTES` (15). Se cuentan en memoria, con un tope de asuntos, y hay una alerta por asunto y ventana, no una por fallo. `dedupeKey` evita que un reinicio repita la de la misma ventana, y si la alerta no se pudo guardar, la da el fallo siguiente. Se cuentan todos los fallos, también los que la auditoría no anota por su límite de filas por minuto y solo resume (5): `AuditService.withoutRow` se los muestra a `AlertService`, y la alerta se escribe sin una fila al lado. La contraseña actual equivocada en Mi cuenta cuenta como un fallo de ese usuario, como para su bloqueo. Un ingreso con la contraseña correcta de quien no tiene espacio no cuenta.
- **Un ataque desde muchas direcciones.** Cualquiera puede fallar un ingreso, con cualquier nombre. Por eso hay un tope por ventana para toda la instalación: los 5 primeros usuarios, nombres que no existen y direcciones (cada grupo aparte) tienen su alerta, y desde el sexto una sola, `login.many_failures`, dice cuántos van. El usuario que existe y ya no cabe la conserva en sus espacios.
- **Quién ve cada una.** Los fallos de un usuario que existe van a los superadmins y a cada uno de sus espacios; los de un nombre que no existe y los de una dirección, solo a los superadmins. La entrada de un superadmin es una fila del espacio, que la consola también lista. Suspender un espacio deja una en la consola y otra en el espacio; eliminarlo, solo en la consola.
- **Los superadmins que cambia el arranque.** Dan alerta como los que cambia la consola: `seed.superadmin_restored` y, si `MCP_USERNAME` nombra a uno, `superadmin.revoked`. No la da el que crea o marca el primer arranque, de una instalación nueva o recién actualizada desde la v1 (`inUse`, 6.1): es el que tiene que haber.
- **En la app.** Una sección de la campana, solo mientras hay alguna, y otra sobre la lista de la consola: las 20 más nuevas de los últimos 30 días y, aparte, las 10 más nuevas de ingresos fallidos, para que no saquen de la lista a las demás, con lo leído en el servidor. Las que causó uno mismo no le cuentan como nuevas. A la campana llegan por el SSE, con un evento `alerts` sin datos que solo reciben los administradores del espacio; la consola, que no tiene flujo, pregunta cada 2 minutos.
- **Webhook.** Un POST por alerta, una tras otra, con `{id, kind, createdAt, text, space, details}`, por `guardedFetch` con `ALERT_WEBHOOK_ALLOWED_HOSTS`. Espera 5 s, hace hasta 3 intentos (no repite un 4xx, salvo 408 y 429), y guarda hasta 100 en espera; las de ingresos fallidos, solo mientras haya menos de 50. El log dice lo que no salió una vez por minuto como máximo y sin la dirección. No lleva las copias de los espacios.

### 10.10 Avisos de asignación

Después de la fase 8, dentro de la 2.0.0. Un responsable puede ser un miembro del espacio (`Assignee.userId`, sección 2), y la campana le dice a esa persona qué casos le asignó otra. No son alertas: no salen de la auditoría, y cada aviso es de una sola persona.

- **El enlace.** `POST` y `PATCH /assignees` reciben `userId`, con `catalogos.editar`: `null` lo quita, y sin el campo queda como está. En la transacción de la escritura (en una edición, después del candado del responsable) se toma el candado del usuario (`edit-lock.ts`) y se comprueba que sea un miembro activo del espacio (membresía activa y sin `removedAt`, y cuenta activa) y que no sea el asistente (400), y que no sea ya el de otro responsable (409, que lo nombra). Esto último se busca antes de escribir: bajo RLS, el 23505 del índice único no dice qué índice fue (`violatesUnique`, 3.5). La FK `(userId, spaceId)` a Membership impide además, en la base, a un usuario que nunca estuvo en el espacio. Sacar al miembro del espacio o desactivarlo no quita el enlace, como no le quita la autoría de sus casos: quien lo lee decide si todavía cuenta. Cambiar el usuario de un responsable, o quitarlo, borra los avisos sin leer que el usuario anterior tenía de los casos de ese responsable: lo mandarían a casos que ya no son suyos. El arranque que convierte en el asistente la cuenta de alguien del equipo (`MCP_USERNAME`) le quita también el responsable del que era usuario, en la transacción de ese paso, después del candado del responsable y del de la cuenta, con una fila `catalog.assignee.updated` del sistema en el espacio, y borra todos sus avisos sin leer (`unlinkAdopted`, en `seed.service.ts`). No avisa a ningún flujo: en el arranque todavía no hay ninguno abierto. Si no, "Mis casos", `mios` del MCP y la campana serían del asistente.
- **La tabla.** `Notice` (migración `20261217110000_notices`) es una tabla de inquilino como las demás: `spaceId` con el default del GUC, el trigger `Notice_spaceId_immutable`, `ENABLE` y `FORCE ROW LEVEL SECURITY` y las cuatro políticas de 3.5. A diferencia de `Alert`, no es de solo agregar. Lo leído es una columna de cada fila (`readAt`) y no un cursor en `UserPreference`, así que no hay ninguna preferencia que dejar fuera del paquete. Las filas se borran con su caso (la FK compuesta a Ticket es Cascade) y, al purgar un espacio, en el lote de sus casos (`someCases`).
- **Quién las escribe.** Solo `TicketsService.create` y `update`, que usan la web y el MCP, en su misma transacción (`writeAssignmentNotices`, `src/notices/assignment-notices.ts`). `planTicketUpdate` sigue puro: dice qué responsables agrega y quita la edición. Hay un aviso por cada responsable agregado cuyo usuario no es quien actúa ni el asistente, tiene una membresía activa y sin `removedAt`, una cuenta activa y `casos.ver` en su rol, o es superadmin. El asistente no tiene responsable, pero un enlace dejado a mano en la base tampoco le escribe avisos. Al quitar un responsable de un caso se borran los avisos de ese caso que su usuario no ha leído. La importación de una hoja y la de un espacio no escriben avisos.
- **En vivo.** Confirmada la transacción, nunca antes, `EventsService.noticesChanged({ spaceId, userId })`, una vez por cada persona cuya campana cambió: a quien le llega un aviso; a quien pierde avisos sin leer, porque la quitaron del caso o porque dejó de ser el usuario de su responsable; a quien tiene alguno, leído o no, de un caso que se archiva, se desarchiva o se elimina; y a quien marca como leído alguno (`NoticesService`, solo si cambió alguna fila), para que sus otras pestañas y equipos dejen de contarlo como nuevo. El flujo de `/api/events` manda `{ type: 'notices', data: '' }` solo a los flujos de ese usuario en ese espacio, y solo si sus permisos tienen `casos.ver`. Sin datos, como `alerts`: el navegador vuelve a pedir la lista.
- **Lectura.** `GET /api/notices` (`casos.ver`) da los avisos del usuario en el espacio de los últimos 30 días, hasta 20, del más nuevo al más viejo, cada uno con el nombre de quien asignó el caso y el caso como una fila de la lista; y `unread`, cuántos de esos 30 días no ha leído. Deja fuera, de la lista y de `unread`, los de un caso archivado: salen de la campana como el caso sale de la lista, y vuelven al desarchivarlo. `PUT /api/notices/read` con `{ id }` marca todos los suyos hasta ese id, y `PUT /api/notices/:id/read`, uno (404 «El aviso no existe» si no es suyo); los dos responden la lista. Quién es sale de la sesión: nadie lee ni marca los de otro. Las rutas van bajo `/notices` y no bajo `/tickets`, porque `ChangeEventsInterceptor` le anunciaría a todo el espacio un cambio de casos.
- **En la web.** `Notices` (`core/notices.ts`), como `AlertFeed`: los pide al arrancar el shell, al volver el foco y con cada `notices` del flujo. La campana suma los no leídos, y el cajón tiene la sección "Asignados a ti" mientras hay alguno. "Mis casos" no pasa por el API: es el filtro por responsable con el id del enlazado al usuario de la sesión, así que las exportaciones, el encabezado del PDF y la auditoría no cambian.
- **En el MCP.** `buscar_casos` con `mios` envía `assignee=<id>`, nunca un valor que el API tenga que entender: uno que no lo conoce lo descartaría y respondería todos los casos. Es el responsable enlazado al usuario del ingreso (`answer.user.id`, sin otra petición) o, si no hay, el que nombra `SUPPORT_RESPONSIBLE` (o `MCP_RESPONSIBLE` del archivo de `SUPPORT_ENV_FILE`). El usuario asistente nunca es responsable. El enlace solo se hace en la web.
- **En el paquete.** `Assignee.userId` viaja y sigue a la cuenta elegida al importar, salvo la del asistente del espacio nuevo: ese responsable llega sin usuario (6.2). `Notice` va en `NOT_IN_PACKAGE`: le contaban a las personas del origen lo que pasó allá.
