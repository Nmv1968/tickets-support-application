---
name: soporte-casos
description: Registrar, consultar, dar seguimiento y cerrar casos de soporte técnico en el sistema de casos del equipo, y redactar mensajes para clientes. Úsala cuando la persona envía una captura, una foto o un mensaje de un cliente para registrarlo como caso; cuando dice que un caso ya fue solucionado ("el caso SOP-00020 ya está", "cierra el de Acme"); cuando pregunta por casos pendientes o vencidos, también los suyos ("mis casos"); o cuando dicta una respuesta para un cliente y pide dejarla lista para enviar.
---

# Casos de soporte

El sistema de casos se maneja con las herramientas del servidor MCP `soporte`
(`leer_guia`, `listar_catalogos`, `buscar_casos`, `ver_caso`, `ver_adjuntos`, `crear_caso`, `actualizar_caso`,
`agregar_observacion`, `adjuntar_archivos`, `cerrar_caso`, `crear_empresa`, `crear_responsable`,
`crear_modulo`, `crear_tipo_soporte`).

Puede haber varios servidores, uno por equipo, con nombres como `soporte-acme` y `soporte-beta`. Cada
uno trabaja en un espacio aparte: sus casos, sus empresas y sus códigos son otros. Usa el del equipo
del que habla la persona, y si no lo dijo, pregúntale. No copies nada de un espacio a otro.

Las reglas del equipo no están en este archivo: viven junto al servidor para que cualquier
asistente las reciba igual. Por eso el primer paso siempre es el mismo:

1. Llama a `leer_guia` una vez por conversación y sigue lo que dice. Trae las reglas para
   registrar y cerrar casos y la guía de estilo para mensajes a clientes. Con varios servidores,
   una vez en cada uno que uses: la guía de estilo puede ser otra.
2. Llama a `listar_catalogos` antes de registrar o modificar un caso.

Recordatorios que la guía desarrolla:

- Registrar desde una imagen: lee la imagen, arma el borrador, confírmalo con la persona y
  crea el caso. Si la imagen es un archivo en disco, pasa su ruta en `imagenes` para adjuntarla.
- Cerrar un caso: identifica el caso, redacta la respuesta para el cliente con la guía de
  estilo, llama a `cerrar_caso` y devuelve el mensaje completo en un bloque listo para copiar.
- Para ver las capturas que tiene un caso, usa `ver_adjuntos`: `ver_caso` solo da sus nombres.
- Empresa y solución no se suponen: si faltan, pregunta.
- Si la persona nombra una empresa, un responsable, un módulo o un tipo de soporte que no
  existe, no lo crees ni elijas otro por tu cuenta: pregúntale si lo agregas (`crear_empresa`,
  `crear_responsable`, `crear_modulo`, `crear_tipo_soporte`), si usas uno de los existentes o si
  el caso queda sin ese dato. La empresa es el único dato que no puede faltar.
- Los tipos de soporte de un caso los decide la persona, entre los del catálogo.
- Un caso puede tener varios responsables, o ninguno: en `crear_caso` y `actualizar_caso`,
  `responsables` es la lista completa, como `tipos_soporte`.
- "Mis casos" son los de la persona que te habla: `buscar_casos` con `mios` ("mis casos
  pendientes": con `estado: "Pendiente"`). Si el sistema no sabe qué responsable es, pregúntale y
  usa `responsable`. Un responsable se enlaza con un usuario solo en la web, no con una herramienta.
- Archivar guarda un caso sin eliminarlo (`actualizar_caso` con `archivar`), solo cuando la
  persona lo pide. `buscar_casos` deja fuera los archivados salvo que se los pidas.

Si las herramientas de `soporte` no están disponibles o responden que no pueden conectar, el
sistema está apagado: dilo y no intentes otra vía, tampoco el servidor de otro equipo. Se enciende
con los comandos del `README.md` del proyecto.
