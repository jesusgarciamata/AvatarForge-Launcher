# AvatarForge-Launcher

Panel para enviar videos de **Monje German**, **Abroad** y **sisterSofia** a AvatarForge usando colas independientes en NocoDB. Requiere Node.js 22 o superior y no tiene dependencias de npm.

## Configuración

Las tres tablas de NocoDB usan la base `pfw1h1m0216m00u`. Monje German usa `m2d7o5vf0vwgkb5`, Abroad usa `mg6w62rrlz76jww` y sisterSofia usa `m1015gsicadsmgy`. El token de NocoDB debe tener acceso de lectura y escritura a las tres tablas.

| Columna | Uso |
| --- | --- |
| `Id` | Identificador y orden ascendente de la cola |
| `Title` | Título del video |
| `Script` | Guion completo |
| `Thumb Reference URL` | Referencia opcional para la miniatura |
| `Status` | `Ready`, `Processing`, `Done DD/MM` o `Failed`. Debe aceptar texto libre. |
| `AvatarForgeJobId` | ID del job en AvatarForge. Crea la columna de texto si hace falta, o configura `NOCODB_JOB_ID_FIELD` con el nombre de una columna equivalente. |

```bash
cp .env.example .env
openssl rand -hex 32
```

En `.env` define `DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD` y pega el secreto generado en `SESSION_SECRET`. Define `AVATARFORGE_API_KEY` con permisos `jobs:read` y `jobs:write`, y `NOCODB_API_TOKEN` con acceso de lectura y escritura a la tabla. El ejemplo contiene ambos dominios HTTPS y los identificadores de NocoDB. Usa `NOCODB_API_VERSION=v2` o `v3` según tu instalación.

## Despliegue

```bash
docker compose up -d --build
```

Compose publica el panel en `127.0.0.1:8068` del host. Puedes cambiar el puerto mediante `APP_PORT` y la IP de escucha mediante `APP_BIND_ADDRESS`. Para producción, accede a través de tu proxy HTTPS con `COOKIE_SECURE=true`. Para una prueba en HTTP local, configura `COOKIE_SECURE=false`. El endpoint de salud es `GET /health`.

El servicio corre como usuario sin privilegios y conserva el estado en el volumen `avatarforge-launcher-data`. Mantén una sola instancia de la app por tabla y conserva ese volumen al actualizar el servicio.

Los errores del launcher aparecen en **Logs** del servicio en Coolify o con `docker compose logs -f avatarforge-launcher`. Cada entrada incluye el evento y, cuando está disponible, el perfil, la fila, el ID del job y el detalle de la API.

Al recuperar el estado, el launcher vuelve a consultar NocoDB automáticamente cada 15 segundos si hay un error de red, HTTP 429 o HTTP 5xx. Si recupera un job en `Processing`, retoma su monitoreo. Si la cola estaba inactiva, vuelve a habilitar **Iniciar**. Los errores guardados también se registran al reiniciar.

En Coolify, `NOCODB_BASE_URL` usa `http://nocodb:8080` por defecto y se puede sobrescribir. Si aparece `ENOTFOUND` o `EAI_AGAIN`, comprueba el nombre y alias de NocoDB en la red Docker compartida. Si aparece `ECONNREFUSED`, comprueba el puerto interno. Puedes probar la conexión desde la terminal del launcher con `node -e 'fetch(process.env.NOCODB_BASE_URL).then(r => console.log("HTTP", r.status)).catch(e => console.error(e.cause?.code || e.message))'`.

## Uso

Selecciona uno o varios proyectos y pulsa **Iniciar**. Cada proyecto toma una fila `Ready` de su propia tabla, consulta el perfil y el catálogo de AvatarForge y envía el job con su guion. Monje German usa la voz guardada en AvatarForge. Abroad usa Fish Audio `s3-pro-free` con ID `48b83695ea7f4b2d8ebcd63a0775a3bd` y el perfil Green. Siempre pide generar una miniatura. Si la fila contiene una referencia, la agrega al job.

Abroad usa la misma base y la tabla `mg6w62rrlz76jww` por defecto. Puedes cambiarla con `NOCODB_ABROAD_TABLE_ID`. El perfil Green usa el ID `5d8a4623-2f2b-49d7-b97a-98558774196d` (configurable con `AVATARFORGE_ABROAD_PROFILE_ID`). Envía el look joven (`3ac4cb8c43ee4f458df8501d3cea9916`) con `keepLook: true` para conservarlo aunque la rotación esté activada. Usa inglés por defecto (`AVATARFORGE_ABROAD_LANGUAGE`) y hereda los ajustes de generación del perfil Green, con música, efectos, CTA, promoción y captions desactivados como en el job manual. El volumen existente conserva el estado de Monje German y guarda el estado de Abroad en un archivo independiente.

sisterSofia usa la tabla `m1015gsicadsmgy` (`NOCODB_SISTERSOFIA_TABLE_ID`), el perfil `8fc41ce1-ce52-4069-86e1-91800f20495c` y la voz Fish Audio `s3-pro-free` con ID `5b95220ea21a455ca0e27541c22ecf2e`. Utiliza el look Irina in her habit (`e6b3a3ab049240cd8dacd89d1e860ad3`) con `keepLook: true`, idioma inglés, y los ajustes de generación de su perfil. Su estado se guarda en un archivo independiente dentro del mismo volumen Docker.

Al recibir `job_id` guarda el ID y marca la fila `Processing`. Consulta el job cada cinco minutos. Al recibir `completed`, guarda `Done DD/MM` usando la fecha de AvatarForge en la zona horaria configurada y toma la siguiente fila. Si el job falla o se cancela, marca `Failed` y detiene la cola.

Después de completar manualmente el mismo job en AvatarForge, pulsa **Verificar en AvatarForge**. El panel actualiza NocoDB y vuelve a habilitar **Iniciar**. **Reintentar** consulta el estado antes de volver a encolar un job existente. Si la creación quedó sin confirmar, comprueba la cola de AvatarForge antes de solicitar otro envío.

## Perfiles y pruebas

El perfil inicial está en `src/profiles.js`, separado de la cola y el cliente HTTP. El preset fija los ajustes de video documentados del ejemplo. AvatarForge resuelve los demás parámetros con los valores guardados del perfil y de la instancia. El launcher obtiene la URL de imagen del catálogo al preparar el job y refresca el catálogo cuando hace falta.

```bash
npm run check
```

Las pruebas usan respuestas simuladas. La primera ejecución con credenciales válidas permite comprobar el perfil y el envío contra tu instancia.
