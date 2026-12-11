# Variables de entorno del backend en Render

Checklist para el servicio `mediconnect-backend` en Render (ENG-230). La fuente de
verdad es `src/config/env.validation.ts`: si una variable obligatoria falta o está
mal formada, el backend **no arranca** y el log de Render dice cuál es.

Al arrancar, el log muestra un resumen bajo `[Configuración]`: la URL de la web, el
modo de MercadoPago, si se exige el consentimiento legal y desde dónde salen los
mails. Después de cada cambio de variables, revisar esas cuatro líneas.

> **Antes de mergear un PR que vuelva obligatoria una variable nueva**, cargarla en
> Render. Si no, el deploy siguiente no arranca. Render mantiene la versión
> anterior en línea, pero el cambio no sale hasta corregirlo.

## Obligatorias siempre

| Variable            | Qué es                                 |
| ------------------- | -------------------------------------- |
| `DATABASE_URL`      | Conexión a Postgres (Supabase, pooler) |
| `SUPABASE_URL`      | URL del proyecto de Supabase           |
| `SUPABASE_ANON_KEY` | Clave pública de Supabase              |

## Obligatorias en producción (`NODE_ENV=production`)

| Variable              | Valor esperado                                                                            | Si falta                                                                                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`            | `production`                                                                              | Sin esto nada de lo de abajo se exige, y las cookies de sesión no salen `Secure`/`SameSite=None`                                                                                      |
| `WEB_ORIGIN`          | URL de la web, una sola, con `https://` (ej. `https://mediconnect-web-bigz.onrender.com`) | No arranca. Antes: CORS y los links de los mails apuntaban a `localhost` sin ningún error                                                                                             |
| `LEGAL_ENFORCEMENT`   | `true` o `false`                                                                          | No arranca. Ver la decisión abajo                                                                                                                                                     |
| `MERCADOPAGO_SANDBOX` | `true` (sandbox) o `false` (cobros reales)                                                | Si hay `MERCADOPAGO_ACCESS_TOKEN`, no arranca. Las credenciales de usuarios de prueba empiezan con `APP_USR-`, igual que las reales, así que el prefijo no alcanza para saber el modo |

### `LEGAL_ENFORCEMENT`: qué valor poner

`true` exige que cada usuario haya aceptado la versión vigente de los términos y la
política de privacidad: sin eso, las rutas autenticadas responden 403
`LEGAL_NOT_ACCEPTED` y la web muestra el pedido de aceptación.

Va en `true` una vez que la web y el build mobile que piden la aceptación están
publicados. `false` solo tiene sentido en la ventana entre el deploy del backend y
el de los clientes. El procedimiento y cómo verificarlo están en
[`docs/security/legal-enforcement.md`](../security/legal-enforcement.md).

**Decisión pendiente del equipo:** confirmar que los dos clientes publicados ya
piden la aceptación y cargar `true`. Mientras tanto, cargar el valor que tenga hoy
el servicio (si la variable no existe, hoy se comporta como `false`).

## Opcionales: sin ellas la función correspondiente queda apagada

| Variable                                             | Función                                                    | Sin ella                       |
| ---------------------------------------------------- | ---------------------------------------------------------- | ------------------------------ |
| `SUPABASE_SERVICE_ROLE_KEY`                          | Subida de documentos clínicos                              | Subir da 500                   |
| `DATA_ENCRYPTION_KEYS`                               | Cifrado del contenido clínico (ADR-020)                    | Lo nuevo se guarda sin cifrar  |
| `MERCADOPAGO_ACCESS_TOKEN`                           | Cobro de turnos                                            | Pagos responden 503            |
| `MERCADOPAGO_WEBHOOK_SECRET`                         | Verificar los webhooks de pago                             | Se rechazan todos los webhooks |
| `MERCADOPAGO_NOTIFICATION_URL`                       | URL pública **https** del webhook                          | MercadoPago no notifica        |
| `DAILY_API_KEY`                                      | Videoconsulta                                              | La sala responde 503           |
| `CONSULTATION_RECORDING_ENABLED`                     | `true` habilita la grabación (ENG-125)                     | Grabación apagada              |
| `RESEND_API_KEY` + `EMAIL_FROM`                      | Emails de turnos y avisos                                  | Emails apagados                |
| `EXPO_ACCESS_TOKEN`                                  | Push a la app (solo con "Enhanced Security")               | —                              |
| `JOBS_SECRET`                                        | Jobs periódicos (`/internal/jobs/*`), mínimo 32 caracteres | Los jobs responden 503         |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | Monitoreo de errores                                       | Sentry inactivo                |

`DAILY_API_URL`, `RESEND_API_URL`, `EXPO_PUSH_URL` y `MERCADOPAGO_API_URL` son solo
para apuntar a mocks en pruebas manuales: **no se cargan en Render**. `PORT` lo
define Render.

## Emails: remitente

Con `EMAIL_FROM` en `onboarding@resend.dev` (remitente de prueba de Resend), los
mails **solo llegan a la casilla dueña de la cuenta de Resend**. Para que les
lleguen a los pacientes hace falta un dominio propio verificado en Resend. El log
de arranque avisa cuál de los dos casos es.

Hoy el proyecto no tiene dominio propio: es una limitación conocida del entorno
académico, no un error de configuración.
