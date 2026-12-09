# Reglas de negocio del backend

Índice de los valores fijos que definen cómo funciona la plataforma (ENG-230). Cada
uno es **una sola constante exportada**, con su justificación en el comentario de
al lado: cambiar una regla es cambiar esa constante, y los tests que la usan la
importan en lugar de repetir el número.

Los valores que la web y la app necesitan mostrar ("tenés 15 minutos para pagar")
los expone `GET /config` desde `src/public-config/public-config.ts` (ENG-229),
leyendo estas mismas constantes. Los clientes no los copian.

No se pasaron a variables de entorno a propósito: son reglas del producto, no de
la infraestructura. Una regla que cambia por entorno sería una regla distinta en
producción que en los tests.

## Turnos y reservas

| Regla                                                  | Valor  | Constante                  | Archivo                                             |
| ------------------------------------------------------ | ------ | -------------------------- | --------------------------------------------------- |
| Días de agenda publicados                              | 60     | `BOOKING_HORIZON_DAYS`     | `appointments/appointments.service.ts`              |
| Tiempo para pagar antes de liberar el horario          | 15 min | `UNPAID_HOLD_MS`           | `appointments/unpaid-hold.ts`                       |
| Anticipación mínima para reservar                      | 15 min | `MIN_BOOKING_LEAD_MS`      | `appointments/unpaid-hold.ts`                       |
| Horas para cerrar a mano un turno ya terminado         | 24     | `MANUAL_CLOSE_HOURS_AFTER` | `appointments/manual-close.ts`                      |
| Ventana para reprogramar cuando cancela el profesional | 48 h   | `REPROGRAM_WINDOW_HOURS`   | `appointments/professional-cancellation.service.ts` |
| Recordatorio de reprogramar                            | 12 h   | `REPROGRAM_REMINDER_HOURS` | `appointments/professional-cancellation.service.ts` |

## Cancelación y reembolsos

| Regla                                        | Valor                                        | Constante                     | Archivo                                   |
| -------------------------------------------- | -------------------------------------------- | ----------------------------- | ----------------------------------------- |
| Política por defecto                         | 100 % hasta 24 h antes, 50 % hasta 6 h antes | `DEFAULT_CANCELLATION_POLICY` | `professionals/cancellation-policy.ts`    |
| Tope de horas configurables                  | 720                                          | `MAX_POLICY_HOURS`            | `professionals/cancellation-policy.ts`    |
| La devolución total aplica al menos desde    | 24 h                                         | `MAX_FULL_REFUND_HOURS`       | `professionals/cancellation-policy.ts`    |
| Devolución parcial mínima                    | 30 %                                         | `MIN_PARTIAL_REFUND_PERCENT`  | `professionals/cancellation-policy.ts`    |
| Ventana de reintento de un reembolso fallido | 48 h                                         | `REFUND_RETRY_WINDOW_HOURS`   | `payments/cancellation-refund.service.ts` |

## Videoconsulta

| Regla                             | Valor  | Constante                   | Archivo                        |
| --------------------------------- | ------ | --------------------------- | ------------------------------ |
| La sala abre antes del turno      | 10 min | `JOIN_OPENS_MINUTES_BEFORE` | `video/consultation.config.ts` |
| Se puede entrar después del final | 15 min | `JOIN_GRACE_MINUTES_AFTER`  | `video/consultation.config.ts` |

## Avisos y reseñas

| Regla                                                 | Valor            | Constante                                                 | Archivo                                              |
| ----------------------------------------------------- | ---------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| Recordatorios de turno                                | 24 h y 1 h antes | atados a los tipos `RECORDATORIO_24H` / `RECORDATORIO_1H` | `notifications/appointment-notifications.service.ts` |
| Pedido de reseña después del cierre                   | 3 h              | `REVIEW_REQUEST_DELAY_MS`                                 | `notifications/appointment-notifications.service.ts` |
| Hasta cuándo se pide la reseña                        | 3 días           | `REVIEW_REQUEST_MAX_AGE_MS`                               | `notifications/appointment-notifications.service.ts` |
| Hasta cuántos días después del turno se puede reseñar | 30               | `PENDING_REVIEW_DAYS`                                     | `reviews/review-prompts.service.ts`                  |

## Archivos

| Regla                                 | Valor                        | Constante                     | Archivo                                         |
| ------------------------------------- | ---------------------------- | ----------------------------- | ----------------------------------------------- |
| Tamaño máximo por archivo             | 10 MB                        | `MAX_FILE_BYTES`              | `common/files/file-signature.ts`                |
| Tipos permitidos                      | PDF, PNG, JPEG (ver archivo) | `ALLOWED_MIME_TYPES`          | `common/files/file-signature.ts`                |
| Total de documentos por paciente      | 200 MB                       | `MAX_TOTAL_BYTES_PER_PATIENT` | `clinical-records/patient-documents.service.ts` |
| Resumen IPS                           | 1 MB                         | `MAX_IPS_BYTES`               | `clinical-records/patient-documents.service.ts` |
| Total de adjuntos de chat por usuario | 200 MB                       | `MAX_CHAT_BYTES_PER_USER`     | `conversations/chat-attachments.service.ts`     |
| Foto de perfil                        | 2 MB                         | `MAX_PHOTO_BYTES`             | `professionals/professionals.service.ts`        |

## MediPass

| Regla                             | Valor  | Constante        | Archivo                       |
| --------------------------------- | ------ | ---------------- | ----------------------------- |
| Vigencia del código del pase      | 5 min  | `CODE_TTL_MS`    | `medipass/medipass.config.ts` |
| Duración del acceso de emergencia | 30 min | `SESSION_TTL_MS` | `medipass/medipass.config.ts` |
