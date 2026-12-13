# Pipeline de IA

Lo que corre en GitHub Actions y no en el backend de Render (ADR-020, opción A,
decidida el 22/11/2026): con el modelo de reconocimiento de entidades, el backend
llegaría a ~480 MB de los 512 MB de Render free.

Es un proyecto aparte, con su `package.json` (npm) y su `tsconfig.json`: sus
dependencias pesan ~1,4 GB y no se instalan con el backend. Importa el núcleo de
`../src/ai/`, que no tiene dependencias.

Hoy tiene la capa 3 de la seudonimización (ENG-215). El pipeline completo
(transcribir, seudonimizar, resumir y reidentificar) llega con ENG-214.

```bash
cd ai-pipeline
npm ci
npm run typecheck
npm run eval:pseudonymization   # SHOW_TEXT=1 para ver el texto seudonimizado
```

`overrides` fuerza `sharp` 0.35.5: lo trae `@huggingface/transformers` para
procesar imágenes (acá no se usa) y la versión que pide tiene vulnerabilidades
altas. El workflow corre `npm audit` y falla si aparece otra.

La primera corrida baja el modelo de Hugging Face (~130 MB). `HF_CACHE_DIR` dice
dónde guardarlo; el workflow lo cachea entre corridas.

Ver `src/ai/pseudonymization/README.md` para qué se tapa, cómo se mide y sus
límites.

## Resúmenes de consultas (ENG-214)

`run-summaries.ts` procesa la cola de `consultation_summaries`. Lo corre
`.github/workflows/ai-summaries.yml`: lo dispara el backend cuando encola
trabajo y, de respaldo, un cron cada 15 minutos.

```
audio (bucket consultation-audio, por pista) → OpenAI (transcripción)
  → transcripción cifrada en la base → se borra el audio
  → seudonimización (3 capas) → Claude (salida estructurada)
  → reidentificación de nuestro lado → borrador cifrado, LISTO
```

- **Al proveedor no va ningún identificador**: ni ids ni nombres. Al modelo de
  resumen va solo el texto seudonimizado; si queda un dato a la vista, la
  consulta queda en `ERROR` (`SEUDONIMIZACION_FALLO`) y no se llama al modelo.
- **Logs sin contenido**: solo códigos de error y conteos.
- **Reintentos**: hasta 5, con espera exponencial desde 5 minutos. Los errores
  que no se arreglan reintentando (sin audio, audio vacío, fuga en la
  seudonimización, rechazo del modelo) van directo a `ERROR`.
- **Retención** (job `purge-ai-data` del backend): audio a las 72 h como
  máximo; transcripción a los 30 días de validar o del error.

Secrets del repo: `DATABASE_URL`, `DATA_ENCRYPTION_KEYS`, `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`. Sin las
claves de los proveedores el workflow termina sin tomar trabajos.

Variables del repo (opcionales):

| Variable | Por defecto | |
|---|---|---|
| `AI_SUMMARY_MODEL` | `claude-opus-5-5` | Pasar a `claude-haiku-5-5` si pasa la evaluación (ENG-239). |
| `OPENAI_TRANSCRIPTION_MODEL` | `gpt-4o-transcribe-diarize` | Transcribe mejor que `whisper-1` y da los segundos de cada tramo para intercalar las pistas. `whisper-1` queda de respaldo. |

El resumen pide `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`):
si el modelo declina por sus filtros de seguridad, la API reintenta en otro
modelo en la misma llamada. Si declina también, queda `RESUMEN_RECHAZADO`.

## Borradores de HC a partir de un estudio en PDF

`run-summaries.ts` procesa también la cola de `study_ai_drafts` (ver el README
del backend):

```
PDF (bucket patient-documents) → texto con pdf.js (sin OCR) → ¿es del paciente?
  → recorte de encabezado y pie → seudonimización (+ STUDY_PATTERNS)
  → [el profesional confirma el texto tapado]
  → Claude (salida estructurada) → reidentificación → marcas de verificación
```

| Variable | Por defecto | |
|---|---|---|
| `AI_STUDY_MODEL` | `claude-haiku-5-5` | Modelo de la extracción. |

`npm run eval:study-pdf` arma PDF FICTICIOS (`src/ai/study/study-fixtures.ts`),
les saca el texto y los seudonimiza con el modelo de entidades real; falla si
queda un identificador a la vista o se tapa un dato clínico. Lo corre el
workflow `ai-pseudonymization.yml`. Con `NER=off` no baja el modelo.
