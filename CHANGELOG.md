# Registro de cambios

Aquí se anotan los cambios de Soporte que notan quienes la instalan, la usan o la modifican. El
formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones siguen
[Versionado Semántico](https://semver.org/lang/es/).

Lo que entra a `develop` se anota arriba, en una sección **Sin publicar**. Al publicar, esa sección se
convierte en la versión nueva, con su fecha y su etiqueta; los pasos están en
[CONTRIBUTING.md](CONTRIBUTING.md#publicar-una-versión).

## [2.0.0] - 2026-12-17

Una instalación puede tener ahora varios equipos, cada uno en su espacio y sin ver nada de los demás. Es
opcional: después de actualizar hay uno solo, con todos los datos, y las direcciones, las pantallas y los
códigos de los casos siguen iguales.

Los pasos para pasar de la 1.0.0 están en el README, en
[Actualizar a la versión 2.0](README.md#actualizar-a-la-versión-20).

### Antes de actualizar

- Haz un respaldo y una copia suya con otro nombre, y detén el servicio de respaldos mientras actualizas. La
  única forma de volver a la 1.0.0 es ese respaldo.
- Revisa que `ADMIN_USERNAME`, en `.env`, nombre a un administrador que pueda ingresar: el primer arranque lo
  hace superadministrador. Si ese usuario no existe, lo crea.
- Si la IA del equipo es un servidor de tu red que no es un Ollama en la misma máquina, agrégalo a
  `AI_ALLOWED_HOSTS`. Sin eso deja de funcionar.
- Si tienes un proxy delante, tiene que pasar el `Host` que usó el navegador, o decirlo en
  `X-Forwarded-Host`. Sin eso nadie puede guardar cambios.
- Si usas un `docker-compose.yml` propio con un `command:` en el servicio `api`, cámbialo por
  `sh docker-entrypoint.sh`.

### Después de actualizar

- Mira `docker compose logs api`: dice si hay superadministrador y qué hizo el arranque.
- Si otro usuario de PostgreSQL lee las tablas, por ejemplo para informes, dale BYPASSRLS:
  `ALTER ROLE informes BYPASSRLS;`. Hasta entonces recibe un error.
- Actualiza el servidor MCP de cada persona antes de crear un segundo espacio. Con uno solo, el de la 1.0.0
  sigue funcionando.

### Agregado

- **Espacios.** Cada equipo tiene los suyos: casos, catálogos, configuración, logo, IA, roles y usuarios. Quien
  está en varios elige uno al ingresar y pasa a otro con «Cambiar de espacio». Desde el segundo, las direcciones
  llevan el espacio (`/o/equipo-norte/casos`), y las de antes siguen sirviendo.
- **Superadministrador y consola.** La cuenta de quien administra la instalación, que los demás administradores no
  pueden cambiar. En `/consola` crea, renombra, suspende y elimina espacios, maneja a los usuarios de toda la
  instalación y prepara el asistente MCP de cada espacio. Puede nombrar a otros superadministradores.
- **Roles propios.** Además de Administrador y Agente, cada equipo puede tener los que necesite, hasta 50, cada uno
  con los permisos que se elijan entre 11. Cada pantalla muestra solo lo que el rol deja hacer.
- **Auditoría.** Quién hizo qué, cuándo y desde dónde, en **Configuración > Auditoría** y, para toda la
  instalación, en **Consola > Auditoría**. Nadie puede cambiar ni borrar sus filas.
- **Alertas.** Muchos ingresos fallidos, un superadministrador en un espacio que no es suyo, un cambio de
  superadministradores, o un espacio suspendido, eliminado o exportado. Se ven en la campana y en la consola, y se
  pueden enviar a otro sistema con `ALERT_WEBHOOK_URL`.
- **Exportar un espacio** entero a un archivo, que se puede cifrar, **e importarlo** en otra instalación.
  También se importa el respaldo de una 1.0.0: varias instalaciones, una por equipo, pueden quedar en una. Se
  hace en la consola o desde la terminal (`space:list`, `space:export` y `space:import`).
- **Respaldos cifrados**, si se quiere, con una clave pública de age en `BACKUP_AGE_RECIPIENT`.
  `backup.sh encrypt` cifra los que ya había, y `backup.sh decrypt` los abre para restaurar.
- **Varios servidores MCP a la vez**, uno por espacio. La consola descarga el archivo con el usuario y el espacio de
  cada uno (`SUPPORT_ENV_FILE`). El espacio también se puede poner a mano, con `SUPPORT_SPACE` en el servidor MCP o
  `MCP_SPACE` en ese archivo.
- **Mis casos.** Un responsable puede ser un usuario del espacio: en **Configuración > Responsables**, se activa
  **Usuario del sistema** en su fila y se elige el usuario. Esa persona tiene el botón **Mis casos** en la lista, y
  la campana le avisa, en **Asignados a ti**, cuando otra persona le asigna un caso. El aviso sin leer se va si la
  quitan del caso o si deja de ser el usuario del responsable, y no se ve mientras el caso está archivado. El
  usuario de cada responsable viaja al exportar el espacio; al importarlo, el que se elige como asistente no queda
  como usuario de ningún responsable. Tampoco la cuenta de alguien del equipo que el arranque convierte en el
  asistente (`MCP_USERNAME`): deja de ser el usuario de su responsable y pierde sus avisos sin leer.
- En el servidor MCP, `buscar_casos` con `mios` da los casos de la persona que habla con el asistente: los del
  responsable de su usuario, si el servidor ingresa con su cuenta, o los del que nombra `SUPPORT_RESPONSIBLE` en
  la configuración de su servidor MCP.
- El enlace a un caso puede llevar su código: `/casos?caso=SOP-00012`. Los guardados con el id siguen sirviendo.
- Cada campo de contraseña, de frase de paso o de API key tiene un ojo que muestra lo escrito y lo vuelve a
  ocultar. Al enviar el formulario se oculta otra vez.
- Variables nuevas, todas opcionales: `APP_DB_USER`, `APP_DB_PASSWORD`, `DB_CONNECTION_LIMIT`, `DB_POOL_TIMEOUT`,
  `EVENTS_MAX_STREAMS`, `NGINX_API_RATE_LIMIT`, `NGINX_LOGIN_RATE_LIMIT`, `NGINX_MAX_CONNECTIONS`,
  `AI_ALLOWED_HOSTS`, `ALERT_USER_FAILURES`, `ALERT_ADDRESS_FAILURES`, `ALERT_WINDOW_MINUTES`,
  `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_ALLOWED_HOSTS`, `BACKUP_AGE_RECIPIENT`, `IMPORT_DIR` y `MCP_SPACE`.

### Cambiado

Para quien usa la aplicación:

- Una contraseña nueva tiene al menos 10 caracteres (antes, 6), no es de las más usadas ni igual al nombre de
  usuario. Las de antes siguen sirviendo para ingresar.
- Otro rol, o desactivar a alguien, ya no cierra su sesión: vale desde su siguiente acción. Una contraseña nueva las
  sigue cerrando todas.
- Cinco ingresos fallidos seguidos bloquean al usuario un minuto solo para quien llega desde esa dirección, no ya
  para todos.
- Al volver a ingresar, cada uno sigue en la pantalla donde estaba.
- **Salir** cierra la sesión en el API: si no responde, la sesión sigue abierta y un aviso lo dice.
- En **Configuración > Usuarios**, el rol de cada persona se elige en una lista, en lugar de los botones «Hacer
  administrador» y «Hacer agente». Quien intenta crear 10 usuarios con un nombre que ya existe espera hasta que
  pasen 15 minutos.
- Cada persona puede tener 10 pestañas con la actualización en vivo. Las de más muestran lo que hacen los demás solo
  al volver a cargar.
- Un Excel o un PDF con demasiado texto no se genera y pide acotar los filtros: 40 millones de caracteres en un
  Excel, y unos 3 millones de texto corriente en un PDF, donde también cuentan los espacios, los signos y los saltos
  de línea. Tampoco se genera un PDF que necesita demasiada memoria o más de 30 segundos para escribirse. Los archivos
  se generan de uno en uno, y un equipo puede tener hasta 5 en proceso. El que espera su turno más de dos minutos no
  se genera, y un aviso pide intentarlo más tarde.
- Un equipo puede tener hasta 10 solicitudes a la IA en curso, con 32 MB de imágenes entre todas. Las de toda la
  instalación suman hasta 64 MB. A la siguiente se le pide esperar.
- Un `.xlsx` que necesita demasiada memoria o más de 30 segundos para abrirse no se importa, y el mensaje dice qué
  hacer. Una importación agrega como máximo 20.000 nombres a cada catálogo.
- El dashboard y los reportes de una instalación con muchos casos son más rápidos y usan mucha menos memoria. El
  dashboard de un equipo se calcula como máximo dos veces a la vez, para no detener a los demás equipos. La
  lista y la búsqueda tardan algo más que en la 1.0.0, hasta una décima de segundo, y el cambio que hace otra
  persona puede tardar hasta un segundo más en aparecer si la pantalla estaba leyendo otro.
- Guardar un caso sin cambiar nada ya no cuenta como movimiento.
- Al usuario asistente no se le puede dar otro rol, y los nombres de `ADMIN_USERNAME` y `MCP_USERNAME` no se pueden
  crear desde la aplicación.

Para quien administra la instalación:

- Quien ingresa con una contraseña que le pusieron en la consola la cambia antes de seguir. La que pone un
  administrador en **Configuración > Usuarios** sirve como siempre.
- El API se conecta a PostgreSQL con un usuario propio, `support_app`, que el arranque crea y que solo lee y escribe
  filas. Su contraseña sale de `APP_SECRET`: no hay que cambiar nada en `.env`. Usa como máximo 10 conexiones, y una
  consulta de más de 30 segundos se corta.
- Cada actualización construye las imágenes de cero y baja también la de PostgreSQL, con los arreglos de seguridad
  publicados hasta ese día. Se pasa de una versión a otra por su etiqueta (`git checkout v2.0.0`), no con `git pull`.
- Los adjuntos se guardan en una carpeta por espacio, en el volumen y en `backups/adjuntos/`. El arranque y el
  servicio de respaldos los pasan solos, sin ocupar el doble.
- Un respaldo ya no guarda permisos, y **Restaurar** usa `pg_restore --no-privileges`, detiene también el servicio de
  respaldos y termina con `ANALYZE`. El servicio espera al API antes de su primer respaldo, y cada uno que va sin
  cifrar deja un aviso en el log.
- El servicio de respaldos ya no deja un volumen vacío de Docker con cada `docker compose down`.
- En Windows, instalar el servidor MCP ya no marca `mcp/package-lock.json` como cambiado, lo que impedía pasar a
  otra versión con `git checkout`. La primera vez todavía pasa: `git restore mcp/package-lock.json`.
- La guía de estilo propia (`api/assets/estilo-respuestas.local.md`) vale solo en el espacio predeterminado.
- El API no arranca si la carpeta de adjuntos tiene archivos de un espacio que no está en la base de datos, lo que
  pasa al restaurar un respaldo de antes de crearlo.

Para quien usa el API o modifica el código:

- `GET /api/tickets/by-code/SOP-00012` responde un caso por su código, que desde el segundo espacio ya no es su id.
- Quien está en varios espacios dice en cuál trabaja con la cabecera `X-Space`; sin ella recibe 409
  `SPACE_REQUIRED`. Las rutas de la consola están en `/api/admin`.
- `POST` y `PATCH /api/users` reciben el rol en `roleId`, uno de los de `GET /api/roles`, y ya no en `role`.
- `GET /api/assignees` dice el usuario de cada responsable (`userId` y `userName`), y `POST` y `PATCH` lo reciben
  en `userId`, con `null` para quitarlo. `GET /api/notices` da los avisos de asignación de quien pregunta, sin los
  de casos archivados, y `GET /api/events` le manda un evento `notices`, sin datos, cada vez que cambian, también
  cuando marca alguno como leído.
  `GET /api/users/creators` da a quienes registraron algún caso del espacio.
- Si la base de datos está ocupada, el API responde 503 y no 500.
- El desarrollo en local necesita Node.js 22.9 o posterior, y `api/.env`, las dos URLs de `api/.env.example`. Las
  convenciones y las suites de pruebas nuevas están en [CONTRIBUTING.md](CONTRIBUTING.md).

### Corregido

- En una tableta, el menú de **Exportar** podía quedar en parte detrás de la barra lateral, cuando su botón pasaba a
  otra línea.
- El filtro **Registrado por** ofrece a todos los que registraron un caso del espacio, también a un
  superadministrador que no es miembro y a quien ya salió del espacio. Con ese filtro, el encabezado del PDF de los
  casos nombra al superadministrador, en lugar de decir que no existe.

### Seguridad

- PostgreSQL separa por sí mismo los datos de cada espacio (seguridad por filas), aunque una consulta del API se
  equivoque.
- El navegador guarda la sesión en una cookie que ningún script puede leer, y el API acepta con ella un cambio solo
  si viene de la propia web. Quien tenía la sesión abierta no nota el paso.
- El proveedor de IA compatible no puede ser una dirección de la red interna, salvo las de `AI_ALLOWED_HOSTS`.
- El nginx de la web limita las solicitudes, los ingresos y las conexiones de cada dirección, y acepta hasta 1 MB por
  solicitud salvo en las rutas que reciben archivos.
- Las contraseñas se guardan con bcrypt de costo 12, y cada API key de IA queda ligada a su espacio y a su proveedor.
- Muchos ingresos a la vez ya no detienen a quien está trabajando: las contraseñas se comprueban de una en una.
- Las imágenes ya no traen npm, y la integración continua busca vulnerabilidades conocidas en ellas y en los
  paquetes.

### Límites conocidos

- No trae HTTPS: fuera de una red interna necesita un proxy que lo ponga.
- No hay segundo factor para el superadministrador.
- Un respaldo, y su restauración, son de la instalación entera. Para un solo espacio está **Exportar**.

Los demás están en el README, en [Límites conocidos](README.md#límites-conocidos).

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

[2.0.0]: https://github.com/Nmv1968/tickets-support-application/releases/tag/v2.0.0
[1.0.0]: https://github.com/Nmv1968/tickets-support-application/releases/tag/v1.0.0
