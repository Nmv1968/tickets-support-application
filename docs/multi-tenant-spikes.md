# Spikes de la fase 0: resultados

Resultados de los seis spikes de la fase 0 del [plan multiespacio](multi-tenant.md) (sección 8, fase 0). El plan ya incorpora lo que piden; este documento guarda la evidencia para quien implemente la fase 1.

**Cómo se hicieron.** Cada spike corrió en una rama desechable tomada de `develop` (`4602122`), con su propio PostgreSQL 17 en Docker y solo con datos inventados. Versiones: Prisma y `@prisma/client` 6.19.3, PostgreSQL 17.12 (y `postgres:17-alpine` 17.11 con los argumentos de initdb de la CI, donde se indica), Node 22, NestJS 11.2.9 y multer 2.5.0. Al terminar se borraron las ramas, los contenedores y los volúmenes; nada de eso entró al repositorio.

| Spike | Tema | Veredicto | Fase |
|---|---|---|---|
| S1 | Extensión de Prisma, `tenantTransaction` y redirección a `store.tx` | Go con cambios | 1C |
| S2 | FKs compuestas con `spaceId` solapado | Go con cambios | 1B |
| S3 | Texto de `dbgenerated` del default del GUC | Go | 1C |
| S4 | Costo de `[set_config, query]` y tamaño del pool | Go con cambios | 1A (pool) y 1C |
| S5 | Contexto ALS en las rutas multipart | Go con cambios | 1C |
| S6 | `directUrl`, cliente en ejecución y entrypoint | Go con cambios | 1A |

Ninguno dio no-go. Los triggers de restricción, la alternativa de S2, quedan solo documentados.

---

## S1. Extensión de Prisma y `tenantTransaction`

**Pregunta.** Con una extensión `$extends({ query: { $allModels: { $allOperations } } })` y un `tenantTransaction` que guarda el `tx` en ALS y redirige las llamadas del cliente inyectado a `store.tx[model][operation]` (prisma#20678):
- ¿la llamada inyectada corre en la misma conexión y la misma transacción, y ve lo que aún no tiene commit?
- fuera de una transacción, ¿`root.$transaction([set_config(…, true), query])` aplica el GUC solo a esa consulta?
- ¿los creates anidados toman `spaceId` del default del GUC?
- ¿la redirección puede entrar en recursión?

**Cómo se probó.** Un esquema mínimo aparte: Space global y cuatro tablas de inquilino con el default `NULLIF(current_setting('app.space_id', true), '')::integer`, RLS con `ENABLE` y `FORCE`, y un rol sin `BYPASSRLS`, como en 3.5 y 3.6. Una tabla de sondeo guarda `pg_backend_pid()` y `txid_current()` de quien escribe. Un script de 36 aserciones, sondeos sueltos (API fluida, `$transaction` sobre el cliente inyectado, promesas diferidas) y dos controles negativos: un cliente sin redirección, y la transacción abierta sobre el cliente que redirige.

**Resultado.** 36 de 36 aserciones pasan, y `tsc --strict` queda limpio.
- **Misma conexión.** Dentro de `tenantTransaction`, `tx` y el cliente inyectado escriben con el mismo pid y el mismo txid y ven las filas sin commit. El rollback deshace también lo escrito con el cliente inyectado, incluido un modelo global. Sin redirección (el bug de prisma#20678), la llamada corre en otro backend, no ve lo pendiente y su escritura sobrevive al rollback.
- **Pool.** Una llamada sin redirección dentro de la transacción espera otra conexión del mismo pool. Con `connection_limit=1` falló con P2024 a los 3 s (`pool_timeout=3`): bajo carga, no es solo una fuga, agota el pool.
- **Lote fuera de una transacción.** El log muestra `BEGIN`, `set_config`, la consulta y `COMMIT`. La consulta siguiente en el mismo backend lee `''`, no NULL: de ahí el `NULLIF`. 20 llamadas concurrentes de dos espacios sobre una sola conexión cayeron cada una en su espacio. count, aggregate, groupBy, createManyAndReturn, updateMany y upsert funcionan en el lote.
- **Creates anidados.** Toman `spaceId` del default en los tres caminos (transacción acotada, lote y redirección), también dentro de un `update`. Un `spaceId` ajeno explícito lo rechaza el `WITH CHECK` (42501).
- **Recursión.** Cada llamada redirigida pasa por un hook del cliente inyectado y uno del acotado: profundidad 1. Con la transacción abierta sobre el cliente que redirige, el hook vuelve a entrar sin fin (la guarda del spike lo cortó en la profundidad 21).
- **Trabajo diferido.** Lo que corre después del commit falla con P2028 ("Transaction already closed"). No cae en silencio en otra conexión.

**Hallazgos que cambian el plan.**
1. Una transacción interactiva cruda no tiene `$extends` ni `$transaction`, así que `scopedTx(rawTx)` no se puede construir. Funciona abrir la transacción sobre un cliente extendido que solo filtra (`ScopedPrisma`).
2. La redirección debe cubrir todos los modelos, también los globales, y `$queryRaw`/`$executeRaw`. Si no, esas escrituras escapan de la transacción y de su rollback.
3. La API fluida (`findUnique(…).notes()`) se rompe con una redirección simple: devuelve el envoltorio `{ notes: […] }`. Se arregla recorriendo `__internalParams.dataPath`, que Prisma no documenta. Hoy la app no tiene llamadas fluidas.
4. `$transaction` sobre el cliente inyectado rompe el aislamiento en sus dos formas: la interactiva corrió el create en otro backend, y en la de lote una escritura sobrevivió a un lote que falló (cada elemento abre su propio lote). Una extensión de cliente que la reemplaza por un error funciona en las dos formas.
5. Con una entrada *checked* (`company: { connect }`), agregar `data.spaceId` falla con "Unknown argument `spaceId`". Hoy la app usa solo entradas *unchecked*.
6. Una `PrismaPromise` es perezosa: lee ALS al esperarla (`.then`), no al crearla. Creada dentro de `als.run` y esperada fuera, falla cerrada.

**Veredicto: go con cambios.**

**Recomendación para 1C.**
1. `ScopedPrisma = root.$extends(filtros)`: solo filtra y nunca redirige. `tenantTransaction` abre la transacción sobre él, ejecuta `set_config` una vez y guarda ese `tx` en ALS. Una llamada anidada lanza un error explícito.
2. `TenantPrisma = root.$extends(redirección + filtros)`: con `store.tx` redirige todo modelo y `$queryRaw`/`$executeRaw`; fuera de una transacción usa el lote `[set_config, query]`; sin store, lanza un error.
3. Prohibir la API fluida sobre `TenantPrisma` con un test o una regla de lint. El desempaquetado por `dataPath` queda como respaldo, fijado por un db-spec que se rompa al cambiar de versión de Prisma.
4. Quitar `$transaction` de `TenantPrisma` en el tipo (`Omit`) y en tiempo de ejecución.
5. Escrituras de inquilino solo con entradas *unchecked*. Una entrada *checked* (`connect`, `connectOrCreate`) no es una salida: con las FKs compuestas de S2, `spaceId` está en los `fields` de la relación y Prisma lo copia de la fila conectada, sin el filtro de la extensión ni el default del GUC. Antes de la RLS de 1F nada impide así una escritura en otro espacio. El plan las prohíbe con una regla de ESLint desde 1B (plan, 3.2).
6. La guarda de tipos de 3.3 impide también usar el cliente raíz dentro de los servicios: dentro de una transacción, agota el pool.
7. db-specs a portar: mismo pid y txid entre `tx` y el cliente inyectado; lo escrito sin commit, visible; rollback de lo escrito con el cliente inyectado; GUC vacío después del lote en un pool de una conexión; defaults de los creates anidados; error sin contexto; P2028 para el trabajo diferido; profundidad de redirección 1; `$transaction` prohibido.
8. Documentar que una `PrismaPromise` lee ALS al esperarla (importa en SSE y RxJS).

**En el plan:** 3.1, 3.2, 3.3 y 1C.

---

## S2. FKs compuestas con `spaceId` solapado

**Pregunta.** ¿Sirven en Prisma 6.19 FKs como `TicketNote(ticketId, spaceId)` → `Ticket(id, spaceId)`, con `spaceId` también como FK a Space? ¿Pasa `prisma validate`, siguen los tipos *unchecked*, queda limpio `migrate diff` después de una migración escrita a mano, y qué pasa con `Ticket.moduleId` y `SystemModule.parentId`, hoy `SetNull`?

**Cómo se probó.** El esquema real reescrito en forma v2: `spaceId` con FK a Space en las 14 tablas de inquilino, `@@unique([id, spaceId])` en las tablas referidas y relaciones compuestas de las hijas a Ticket, de Ticket a Company y SystemModule, de TicketAssignee a Assignee, de TicketSupportType a SupportType, del padre de SystemModule y de Membership a SpaceRole. Se aplicaron las 15 migraciones v1 sobre datos inventados, luego una migración al estilo de 1B escrita a mano, y `migrate diff --exit-code`. Scripts con el cliente generado probaron escrituras del mismo espacio y de otro. Para módulo y padre se probaron tres variantes: A (`SET NULL ("moduleId")` a mano), B (`Restrict`) y C (FK simple más trigger). También se midió la inserción de 100 000 notas y se compiló la app real contra el cliente v2.

**Resultado.**
- `prisma validate` pasa. Con `onDelete: SetNull` en las dos relaciones compuestas opcionales da 2 advertencias (no errores); con `Restrict` o con FKs simples, ninguna.
- Los tipos *unchecked* conservan todos los ids escalares, y las entradas anidadas omiten `spaceId`: lo heredan del padre. La app compila con 13 errores, todos ya previstos en el plan (claves compuestas y `Ticket.number`); ninguno viene de las relaciones compuestas. `named-catalog.ts:220` (`findUnique` por la clave del nombre) compila y solo falla en ejecución.
- `migrate diff` da "No difference detected." después de la migración a mano. Prisma nombra las FKs `<Tabla>_<col1>_<col2>_fkey` y compara las acciones ON DELETE, pero no ve la lista de columnas de `SET NULL (col)`, NULLS NOT DISTINCT ni los triggers. La migración sobre los datos v1 tardó unos 2 s.
- **Mismo espacio.** Las formas de escritura de la app funcionan. Los hijos reciben el `spaceId` del padre (del `RETURNING`), y borrar un caso borra en cascada por las FKs compuestas.
- **Otro espacio.** Toda referencia cruzada (empresa, módulo, nota, responsable, tipo, padre de módulo, rol de membresía) falla con P2003, que `PrismaExceptionFilter` ya responde como 400.
- **Con el default del GUC de 1C.** Sin contexto, P2011: falla cerrada. Con contexto, el INSERT del caso omite `spaceId`, y las notas y responsables anidados lo toman del padre, no del GUC.
- **Riesgo: `connect` mueve filas.** Un `connect` *checked* escribe la columna compartida. `ticket.update` con `company: { connect }` de otro espacio mueve el caso a ese espacio, y `ON UPDATE CASCADE` mueve sus notas. Un trigger `BEFORE UPDATE OF "spaceId"` que rechaza el cambio lo impide (SQLSTATE 23514). Hoy la app no usa `connect`.
- **SetNull es un problema.** Con la FK compuesta, `ON DELETE SET NULL` anula también `spaceId`: borrar un módulo en uso da P2011, que hoy termina en un 500. A funciona, pero Prisma no ve la lista de columnas y una FK regenerada volvería al P2011 sin aviso. B da P2003 (un 400), y la app no borra módulos. C conserva SetNull.
- **Costo** de 100 000 inserciones de notas: FK simple, 0,88 s; FK compuesta, 1,01 a 1,17 s (15 a 30 % más); FK simple más trigger genérico, 4,19 a 5,99 s (5 a 7 veces). Un `CONSTRAINT TRIGGER` solo puede ser AFTER.

**Veredicto: go con cambios.** FKs compuestas en 1B, sin triggers de respaldo.

**Recomendación para 1B.**
1. `@@unique([id, spaceId])` en Ticket, Company, Assignee, SupportType y SystemModule (y SpaceRole en 1D), y cada relación a ellas como `@relation(fields: [xId, spaceId], references: [id, spaceId])`. Migración a mano: la columna con `DEFAULT 1`, la FK a Space con RESTRICT, el único `(id, spaceId)`, y el DROP de la FK simple más el ADD de la compuesta con el nombre de Prisma. Se conservan los índices actuales (`@@index([ticketId])` y los demás).
2. `onDelete: Restrict` en `Ticket.module` y `SystemModule.parent` (variante B). No usar `SET NULL ("moduleId")`. Si algún día hace falta SetNull, la variante C solo para esas dos FKs.
3. Un trigger `BEFORE UPDATE OF "spaceId"` en cada tabla de inquilino, en la misma migración. Opcional: una regla de ESLint que prohíba `connect` en `api/src`, junto a la de 10.6. El plan la hace obligatoria en 1B (3.2): el trigger no cubre un INSERT, donde un `connect` deja la fila en el espacio de la conectada.
4. db-specs: P2003 por cada FK compuesta ante otro espacio, en el insert y en el update; P2003 al borrar un módulo en uso; el trigger de `spaceId` inmutable; las FKs compuestas y sus acciones en `pg_constraint`; el `findUnique` de `named-catalog`.
5. Opcional: mapear P2011 en `prisma-exception.filter.ts`, para que una escritura sin contexto quede registrada como error.

**En el plan:** secciones 2, 3.4, 3.7 y 6.1, fase 0 y 1B.

---

## S3. Texto de `dbgenerated` del default del GUC

**Pregunta.** ¿Qué texto exacto de `@default(dbgenerated("…"))` para `NULLIF(current_setting('app.space_id', true), '')::integer` deja limpio el paso de la CI `migrate diff --from-migrations … --exit-code`?

**Cómo se probó.** Dos migraciones de prueba que emulan 1B y 1C sobre dos tablas. Se leyó lo que guarda PostgreSQL (`pg_get_expr`) y lo que devuelve `db pull --print`, y se probaron 12 textos candidatos con el comando exacto de la CI, con `--script` y con `--from-url`. Las variantes decisivas se repitieron en `postgres:17-alpine` 17.11 con los argumentos de initdb de la CI.

**Resultado.**
- PostgreSQL guarda `(NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer`, y `db pull` devuelve ese mismo texto. Es igual en Debian 17.12 y en alpine 17.11.
- Prisma 6.19.3 compara el texto del esquema con `pg_get_expr`. Ignora las mayúsculas, pero no los espacios, los casts ni los paréntesis. Solo el texto canónico (y su versión en minúsculas) da exit 0. La forma legible, la forma "pretty", `::int`, espacios de más, otro nombre de GUC, `42`, `@default(1)` o ningún default dan exit 2. El chequeo es real, no un no-op.
- La forma del SQL de la migración no importa: PostgreSQL la normaliza. Tres escrituras distintas dieron exit 0 contra el mismo esquema.
- El texto canónico pasa `prisma validate` y `prisma format` sin cambios, y en el cliente `spaceId` queda opcional al crear.
- Un default `app_space_id()` también funciona (`dbgenerated("app_space_id()")`; con `public.` delante falla), pero ataría el default a una función que llega en 1F.
- El paso actual de la CI no necesita `DATABASE_URL`. Un paso nuevo de `prisma validate` sí: sin ella falla con P1012.

**Veredicto: go.**

**Recomendación para 1C.** El SQL de la migración usa la forma que mejor se lea. En `schema.prisma`, cada modelo de inquilino lleva este texto, byte por byte:

```prisma
spaceId Int @default(dbgenerated("(NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer"))
```

- 1B empareja `DEFAULT 1` en SQL con `@default(1)` en el esquema. 1C cambia los dos a la vez en las 14 tablas, o la CI falla. 1D crea SpaceRole y Membership ya con este default.
- Para cualquier default SQL futuro: aplicar la migración en una base de prueba y copiar el `@default` de `prisma db pull --print`, o `pg_get_expr(adbin, adrelid)` sin la forma "pretty".
- Opcional: un db-spec que compare el `column_default` de cada `spaceId` con el texto canónico, para que una tabla olvidada dé un mensaje claro y no solo una deriva de `migrate diff`.

**En el plan:** secciones 2 y 6.1, fase 0 y 1C.

---

## S4. Costo de `[set_config, query]` y tamaño del pool

**Pregunta.** ¿Cuánto cuesta el lote `root.$transaction([set_config, query])` frente a una consulta simple y frente a una transacción interactiva con N consultas, con concurrencia y con distintos `connection_limit` y `pool_timeout`? ¿Qué valores del pool usar?

**Cómo se probó.** Las migraciones reales y datos inventados (200 empresas y 5 000 casos). Un benchmark con el cliente generado de la app, en un contenedor `node:22-alpine` (la base de `api/Dockerfile`) dentro de la misma red de Docker que PostgreSQL, como en producción. Modos: consulta simple; `findFirst`, que Prisma no agrupa; lote; la extensión con el lote (el `TenantPrisma` del plan fuera de una transacción); y una transacción interactiva por consulta. Además, peticiones de 5 consultas, en serie y con `Promise.all`. 2 000 operaciones por celda, 5 repeticiones, medianas. También: el SQL exacto de cada modo, el GUC en un backend reutilizado, ráfagas de 4 000 lotes y el pool ocupado con `pg_sleep`.

**Resultado** (ms, p50 / p95, `connection_limit=10`):

| Consulta | Simple | Lote | Extensión | Interactiva por consulta |
|---|---|---|---|---|
| `findUnique`, en serie | 0,59 / 1,03 | 0,87 / 1,51 | 0,90 / 1,39 | 1,28 / 2,03 |
| `findMany` de 20 filas, en serie | 0,98 / 1,30 | 1,29 / 1,85 | 1,32 / 1,86 | 1,63 / 2,32 |
| `findMany`, concurrencia 25 | 21,5 / 28,2 | 20,2 / 25,4 | 18,6 / 24,2 | 22,6 / 36,2 |

- El lote manda 4 sentencias (`BEGIN`, `set_config`, consulta y `COMMIT`), y la extensión manda exactamente las mismas. Suma unos +0,3 ms de p50 y +0,5 ms de p95 por consulta en la red de Docker. Crece con la latencia: unos +1,3 ms con 0,45 ms de ida y vuelta, y unos +3 ms esperables con una base remota a 1 ms.
- Bajo carga, el lote rinde lo mismo que una consulta que Prisma no agrupa. El cuello de botella es la CPU del motor de Prisma 6 y de Node (unos 390 % de CPU contra 140 % de PostgreSQL), no las idas y vueltas ni el pool. Solo `findUnique` simple rinde más, porque Prisma junta los `findUnique` concurrentes en una sentencia, y eso se pierde dentro de `$transaction`. Para la app, la diferencia es despreciable.
- **Por petición de 5 consultas**, una transacción interactiva le gana a 5 lotes: en serie, p95 de 6,96 contra 9,95 ms; bajo carga, entre 10 y 25 % más peticiones por segundo. Además ocupa 1 conexión en lugar de hasta 5. Dentro de la transacción, `Promise.all` se serializa en su conexión.
- **`connection_limit` de 5, 10 o 20** casi no cambia nada: ráfagas de 4 000 lotes con concurrencia 100 y 200, sin un solo error, entre unas 1 600 y 2 000 transacciones por segundo. Con 5, el benchmark por petición fue algo peor.
- **Sin `connection_limit` en la URL**, el pool es `núcleos físicos × 2 + 1`: 41 conexiones en la máquina de desarrollo y 29 en el contenedor, y serían 3 a 5 en un VPS de 1 o 2 vCPU. El `pool_timeout` por defecto es 10 s.
- **`maxWait`.** Una transacción interactiva espera una conexión `min(maxWait, pool_timeout)`. Con el `maxWait` por defecto de Prisma 6, 2 000 ms, falla con P2028 bajo presión 8 s antes de que las consultas sueltas fallen con P2024. Con `pool_timeout=0`, el lote espera sin límite.
- **El GUC no se filtra.** En un backend nuevo vale NULL, dentro del lote el valor dado, y después del commit `''`, no NULL. Un número de JS como parámetro de `set_config` falla con P2010: Prisma lo enlaza como bigint.

**Veredicto: go con cambios.** El lote es aceptable: con el tráfico de un equipo de soporte, su costo no se nota.

**Recomendación.**
1. **1A.** Pool explícito en las URLs: `connection_limit=10` y `pool_timeout=10`, que se cambian con `DB_CONNECTION_LIMIT` y `DB_POOL_TIMEOUT`. Nunca `pool_timeout=0`: las peticiones esperarían sin fin. 10 conexiones dejan margen bajo `max_connections=100` para la migración, los respaldos y `psql`.
2. **1C.** `maxWait` de las transacciones interactivas igual a `pool_timeout` (10 000 ms). `timeout` explícito por uso: 5 000 ms por defecto, y la importación conserva sus 120 s. P2024 y P2028 responden 503 con un mensaje en español; P2028 ya lo hace.
3. **1C.** Mantener los `Promise.all` agrupados en una sola `tenantTransaction` por petición. No envolver una consulta suelta en su propia transacción interactiva: es el modo más lento (+0,7 ms y un 40 % menos de rendimiento).
4. **1C.** El id del espacio va como texto: `` $executeRaw`SELECT set_config('app.space_id', ${String(spaceId)}, true)` ``. Mantener `NULLIF(…, '')` en cada lectura de `current_setting`.
5. Aceptar que los `findUnique` concurrentes por `TenantPrisma` pierden el agrupamiento de Prisma.
6. **1C.** db-spec "`set_config` es local": con `connection_limit=1`, NULL en un backend nuevo, el valor dentro de la transacción y `''` en el mismo backend después del commit.

**En el plan:** secciones 3.2, 3.3 y 10.6, 1A y 1C.

---

## S5. Contexto ALS en las rutas multipart

**Pregunta.** Si un middleware global corre `als.run(store, next)`, ¿el controlador y el servicio de las 4 rutas multipart siguen viendo el store después de multer? ¿Lo arregla un `SpaceContextInterceptor` después del interceptor de multer? ¿Qué variante pierde el contexto y cuál funciona?

**Cómo se probó.** Una app de prueba con el `configureApp`, `uploadErrors`, los límites y el `attachmentStorage` reales, más:
- el middleware del plan;
- una guarda global que llena el store después de una consulta, como `JwtGuard`;
- un interceptor global que mira el store al entrar y en su `tap`, como `ChangeEventsInterceptor`;
- un servicio que lo mira al empezar, después de un temporizador y después de una consulta por una extensión de Prisma que ejecuta el lote con `set_config`;
- sondas dentro de los callbacks de multer (`_handleFile` y `fileFilter`).

Las 4 rutas, con sus campos y límites, bajo 9 variantes de interceptor: la de hoy; la corrección del plan, `als.run(store, () => next.handle())`; la forma de suscripción; un interceptor de estilo callback; y las mismas con multer 2.2.0, como control negativo. Peticiones concurrentes de varios espacios por conexiones keep-alive compartidas, con cuerpos chicos enviados de una vez y con cuerpos de 256 KB en trozos de 16 KB cada 5 ms. En Windows con Node 22, y en `node:22-alpine` y `node:24-alpine`.

**Resultado.**
- **El stack real nunca pierde el contexto** en el controlador, el servicio, la extensión de Prisma ni el GUC, en ninguna de las 4 rutas, ni siquiera sin `@Uploads`. Ninguna petición vio el store de otra. Lo protegen dos mecanismos independientes: el interceptor de Nest espera a multer con `await`, y la continuación vuelve al contexto de la función; y multer 2.3.0 o posterior envuelve `next` en un `AsyncResource` (de 2.0.2 a 2.2.0 no lo hacen).
- **Sí pierden el contexto los callbacks internos de multer**, `_handleFile` del storage y `fileFilter`, cuando una parte llega en un trozo posterior del cuerpo. Depende de los tiempos: con cuerpos chicos enviados de una vez no pasa.
- **Control negativo** (multer 2.2.0 más un interceptor que sigue desde el callback de multer): con cuerpos lentos, el controlador, el servicio y el `tap` global pierden el store, y la extensión de Prisma ejecutó `set_config('app.space_id', '', true)`.
- **La corrección del plan**, `als.run(store, () => next.handle())`, repara el controlador, el servicio y el GUC, pero no el camino de vuelta: el `tap` del interceptor global queda sin contexto. La causa está en el `InterceptorsConsumer` de Nest 11.2.9, que solo enlaza la fábrica diferida.
- **La forma de suscripción**, `new Observable((s) => als.run(store, () => next.handle().subscribe(s)))`, lo repara todo, `tap` incluido. El propio interceptor de re-entrada puede correr sin store, así que lo toma de `req[STORE]`, nunca de `als.getStore()`.
- La guarda y la entrada del interceptor global siempre tienen contexto: corren antes de multer.
- Node 22 y Node 24 (con AsyncContextFrame) dan lo mismo. Ningún fallo HTTP en ninguna corrida.

**Veredicto: go con cambios.** `@Uploads` se queda como defensa en profundidad: la protección de hoy depende del `await` de Nest y de multer 2.3.0 o posterior.

**Recomendación para 1C.**
1. `SpaceContextInterceptor` en la forma de suscripción, con falla cerrada en las rutas que no son públicas:
   ```ts
   intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
     const store = ctx.switchToHttp().getRequest()[STORE];
     if (!store) throw new InternalServerErrorException();
     return new Observable((s) => als.run(store, () => next.handle().subscribe(s)));
   }
   ```
2. `currentSpaceId()` y la extensión lanzan un error sin store. Nunca siguen con `spaceId` undefined: Prisma descarta `where: { spaceId: undefined }`, y el GUC queda en `''`.
3. Nada lee ALS ni el cliente de inquilino en los callbacks de multer (`fileFilter`, `destination`, `filename`, `_handleFile` y las funciones de límites). `attachmentStorage` sigue escribiendo en `.incoming`, y `spaceUploadDir(spaceId)` se aplica solo en `AttachmentsService`. Si un storage necesitara el espacio, lo toma de `req[STORE]`.
4. `ChangeEventsInterceptor` captura `spaceId` al entrar la petición, nunca dentro de su `tap`.
5. Un spec de inventario: toda ruta con `FileInterceptor` o `FilesInterceptor` termina con `SpaceContextInterceptor`. Opcional: una regresión con subida lenta en trozos.
6. multer se mantiene en 2.3.0 o posterior. Hoy es `^2.5.0`, y platform-express 11.2.9 fija la 2.5.0.

**En el plan:** secciones 3.1 y 3.2, 1B (eventos) y 1C.

---

## S6. `directUrl`, cliente en ejecución y entrypoint

**Pregunta.** Con `directUrl = env("DIRECT_DATABASE_URL")` en Prisma 6.19, ¿qué hace `migrate deploy` si la variable falta o es igual a `DATABASE_URL`? ¿Cómo se comporta el cliente en ejecución? ¿Funciona un prototipo de `api/docker-entrypoint.sh` (sección 3.6)?

**Cómo se probó.** `directUrl` en el esquema, el CLI de Prisma con 12 combinaciones de variables y un script del cliente con otras 6. Un prototipo de `api/src/db-roles.ts` y del entrypoint dentro de una imagen del api, contra un PostgreSQL 17 con los mismos roles que `docker-compose.yml`. Casos: primer arranque, reinicio, restauración con `DROP SCHEMA`, un despliegue viejo solo con `DATABASE_URL`, contraseñas con caracteres especiales, un rol propio, dueños que no son superusuario (con y sin CREATEROLE), arranques simultáneos y dos instalaciones en un mismo clúster.

**Resultado.**
- **`migrate deploy`** exige las dos variables definidas y no vacías (P1012), aunque solo se conecta por `directUrl`. Con `DATABASE_URL` apuntando a un rol que no existe, a un host inalcanzable o al texto `placeholder`, aplicó las 15 migraciones por la URL directa. Con las dos URLs iguales también funciona. `prisma generate` y el `migrate diff` de la CI no necesitan ninguna; `prisma validate` necesita las dos.
- **El cliente en ejecución** ignora `directUrl` y se conecta con `url`, también si `DIRECT_DATABASE_URL` falta, está vacía o es inalcanzable. Un superusuario reporta `rolbypassrls=false`: health tiene que mirar `rolsuper OR rolbypassrls`.
- **El prototipo funcionó.** En el primer arranque aplicó las 15 migraciones, dejó listo el rol, corrió el seed, y health respondió `ok`. El API se conecta como el rol de la app: sin superusuario ni BYPASSRLS, con contraseña SCRAM y los dos tiempos límite. Node es el PID 1, sin la URL del dueño ni `APP_DB_PASSWORD` en su entorno. Como el rol de la app, `_prisma_migrations` y TRUNCATE dan "permission denied", `pg_sleep(31)` se corta por `statement_timeout` y no puede crear tablas. Reiniciar es idempotente. Después de `DROP SCHEMA` y una restauración sin privilegios, el arranque vuelve a dar los permisos. `db-roles` tarda unos 270 ms.

**Problemas que encontró.**
1. **`DATABASE_URL` para migrar.** El plan la armaba después de migrar: el primer arranque con el compose de 1A fallaría con P1012. Se arregla con `DATABASE_URL="${DATABASE_URL:-$DIRECT_DATABASE_URL}"`, limitado al comando de migración. El `docker compose run … migrate deploy` del README fallaría por lo mismo con ese compose.
2. **`ENTRYPOINT` ignora el comando.** Con `ENTRYPOINT`, `docker compose run api <comando>` arranca el API en lugar del comando, y los `chown` del README correrían el API como root. Va como `CMD`.
3. **`ALTER ROLE … NOSUPERUSER NOBYPASSRLS` falla** para un dueño que no es superusuario, aunque no cambie nada. Esos atributos van solo en `CREATE ROLE`. El `ALTER` de contraseña y tiempos tolera `insufficient_privilege`, y después se verifican `rolsuper` y `rolbypassrls`. Un dueño sin CREATEROLE y sin el rol creado falla con un mensaje claro; un rol creado antes por el DBA, con `DATABASE_URL` explícita, recibe los permisos.
4. **Logs.** Prisma descarta los `RAISE NOTICE` y `WARNING`: el bloque `DO` debe devolver un estado, o el log diría "listo" aunque la contraseña no haya cambiado.
5. **Concurrencia.** Sin candado, 4 de 6 arranques simultáneos fallaron con duplicate key en `pg_authid`; con `pg_advisory_xact_lock`, los 6 pasaron. El candado es por base: no protege a dos instalaciones del mismo clúster.
6. **Los roles son del clúster.** Una segunda instalación con el mismo nombre de rol y otro `APP_SECRET` cambió la contraseña de la primera, que dejó de poder conectarse, y sus credenciales leyeron los datos de la primera. `ALTER ROLE … SET` también vale para todo el clúster.
7. **`DATABASE_URL` explícita.** Aplicar siempre la contraseña de Q15 pisaría la del operador: el rol y la contraseña se toman de esa URL.
8. **Derivar en Node, no en shell.** La URL necesita `encodeURIComponent` en el usuario y la contraseña, y `openssl dgst -hmac` pondría `APP_SECRET` en argv.
9. **Respaldos con GRANTs.** Restaurar un dump con privilegios en un clúster sin el rol da 27 errores y exit 1: `--no-privileges` en `backup.sh` y también en el `pg_restore` del README.
10. **La URL del dueño** sigue visible para `docker exec` y `docker inspect`: es la configuración del contenedor. Se documenta.
11. **Pruebas de contraseñas.** En la imagen oficial de postgres, `127.0.0.1` dentro del contenedor es `trust`. Hay que conectarse por la red de Docker o por el puerto publicado.
12. `POSTGRES_USER` como superusuario dueño está bien: aplica las migraciones y hace los respaldos; la app usa otro rol.

**Veredicto: go con cambios.**

**Recomendación para 1A.** El entrypoint:

```sh
set -eu
if [ -z "${DIRECT_DATABASE_URL:-}" ]; then
  [ -z "${DATABASE_URL:-}" ] && { echo "[arranque] Falta DIRECT_DATABASE_URL (o DATABASE_URL)." >&2; exit 1; }
  DIRECT_DATABASE_URL="$DATABASE_URL"
fi
export DIRECT_DATABASE_URL
DATABASE_URL="${DATABASE_URL:-$DIRECT_DATABASE_URL}" node node_modules/prisma/build/index.js migrate deploy
APP_DATABASE_URL="$(node dist/db-roles.js)"   # la URL por stdout; los logs, por stderr
exec env -u APP_DB_PASSWORD DATABASE_URL="$APP_DATABASE_URL" DIRECT_DATABASE_URL="$APP_DATABASE_URL" node dist/main.js
```

El prototipo comparó `npx prisma` (1,25 s sin migraciones pendientes) con el binario local (0,85 s y sin avisos de npm). Desde la fase 0, la imagen del api ya no trae npx (plan, 10.8), así que el entrypoint llama a Prisma con `node node_modules/prisma/build/index.js`, como el CMD actual.

`db-roles.ts`:
- **El rol.** Si viene `DATABASE_URL`, el rol y la contraseña salen de ella; si su usuario es el dueño, no gestiona ningún rol y avisa que la RLS no protege. Si no, `APP_DB_USER` (default `support_app`) con `APP_DB_PASSWORD`, o HMAC-SHA256 de `APP_SECRET` en hex.
- **Una transacción:** `pg_advisory_xact_lock`; `set_config(…, true)` con el nombre del rol y un verificador SCRAM-SHA-256 calculado en Node; y un bloque `DO` sin parámetros que arma las sentencias con `format(%I, %L)`. Solo usa `$executeRaw` con plantilla (10.6), y la contraseña no aparece en el SQL ni en los logs.
- `CREATE ROLE … LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE` si falta; luego `ALTER ROLE … WITH LOGIN PASSWORD` y los tiempos límite con `IN DATABASE`; los GRANT y REVOKE de 3.6; y `ALTER DEFAULT PRIVILEGES IN SCHEMA public`, sin `FOR ROLE support`.

Además:
- `api/Dockerfile` termina con `CMD ["sh", "docker-entrypoint.sh"]`, no con `ENTRYPOINT`.
- El README cambia el comando de "Pasar a Docker" y agrega `--no-privileges` a su `pg_restore`, `APP_DB_USER` y el aviso de dos instalaciones en un clúster.
- db-specs: primer arranque, reinicio, restauración con `DROP SCHEMA`, solo `DATABASE_URL`, `DATABASE_URL` con un rol propio, un dueño con CREATEROLE que no es superusuario y varios `db-roles` simultáneos. Las de contraseñas, por la red.
- Nota para la CI: después de 1A, un paso de `prisma validate` necesita las dos variables; el `migrate diff --to-schema-datamodel` del job api, ninguna.

**En el plan:** secciones 3.6 y 10.5, Q15, fase 0 y 1A.

**Nota (2026-12-08).** El entrypoint final de 1A no es el de esta recomendación: ver `api/docker-entrypoint.sh` y la sección 3.6 de [`docs/multi-tenant.md`](multi-tenant.md). Además, "Un superusuario reporta `rolbypassrls=false`" no vale para el `POSTGRES_USER` de la imagen oficial `postgres:17`, que tiene `rolbypassrls=true`; sí para un rol creado con `CREATE ROLE … SUPERUSER` a secas.
