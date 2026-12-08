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

### Cambiado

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

### Seguridad

- Revisión de dependencias: Dependabot propone cada semana las actualizaciones de npm, de las
  imágenes de Docker y de las acciones de GitHub, y la CI corre `npm audit` y escanea las imágenes
  construidas. Las versiones de Node, PostgreSQL y nginx se cambian a mano: Dependabot no propone
  la siguiente rama estable de nginx, que sale cada abril, como tampoco la versión mayor de Node.
- Una regla de ESLint en `api/` rechaza `$queryRawUnsafe`, `$executeRawUnsafe` y `Prisma.raw`: el
  SQL escrito a mano pasa siempre sus valores como parámetros.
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
- `docker-compose.yml` baja las imágenes base en cada construcción (`pull: true`), y **Actualizar**
  del README baja también la de PostgreSQL (`docker compose pull db`) y construye las imágenes de
  cero (`docker compose build --pull --no-cache`, luego `docker compose up -d`): una actualización
  recibe los mismos arreglos que revisa la integración continua. La reversión del README también
  construye de cero.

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
