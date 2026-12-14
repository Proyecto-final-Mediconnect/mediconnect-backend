// ENG-214 — Punto de entrada del pipeline de IA (ADR-020, opción A).
//
// Lo corre `.github/workflows/ai-summaries.yml`, que dispara el backend cuando
// hay trabajo (`AiPipelineDispatcher`) y un cron de respaldo. Toma los trabajos
// vencidos de `consultation_summaries` y los procesa de a uno:
//
//   audio → transcribir → guardar cifrado → borrar audio → seudonimizar
//         → resumir → reidentificar → guardar cifrado (LISTO)
//
// Corre fuera de Nest, como `verify-integrity.ts`: arma las piezas a mano.
//
// Procesa también la cola de borradores de HC a partir de estudios en PDF
// (`study_ai_drafts`): sacar el texto, seudonimizar y, después de que el
// profesional confirma, extraer el borrador con Claude (`StudyPipeline`).
//
// Variables: DATABASE_URL, DATA_ENCRYPTION_KEYS, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY. Opcionales:
// AI_SUMMARY_MODEL, AI_STUDY_MODEL, HF_CACHE_DIR y AI_STUDY_DRAFTS_ENABLED.
//
// Los estudios en PDF se procesan solo con `AI_STUDY_DRAFTS_ENABLED=true`
// (variable del repo, la misma que la del backend): apagar la función corta
// también lo que haya quedado en la cola, no solo los pedidos nuevos.
//
// Si faltan las claves de los proveedores, no toma ningún trabajo: quedan en la
// cola hasta que estén. Ningún log lleva contenido de una consulta.
//
// Códigos de salida: 0 si corrió (aunque algún trabajo haya fallado: queda
// registrado en su fila y lo ve el profesional); 1 si no pudo correr.

import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { appendFileSync } from 'node:fs';
import { Pseudonymizer } from '../src/ai/pseudonymization/pseudonymizer';
import {
  SummaryPipeline,
  type PipelineRunResult,
} from '../src/ai/summary/summary-pipeline';
import {
  serviceAudioBucket,
  SupabaseAudioStore,
} from '../src/ai-summaries/audio-store';
import { PrismaPipelineStore } from '../src/ai-summaries/pipeline-store';
import {
  StudyPipeline,
  type StudyRunResult,
} from '../src/ai/study/study-pipeline';
import {
  PrismaStudyStore,
  serviceDocumentsBucket,
} from '../src/study-drafts/study-draft-store';
import {
  ClaudeStudyExtractor,
  DEFAULT_STUDY_MODEL,
} from './claude-study-extractor';
import { PdfJsTextExtractor } from './pdf-text';
import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import { PrismaService } from '../src/prisma/prisma.service';
import { ClaudeSummarizer, DEFAULT_SUMMARY_MODEL } from './claude-summarizer';
import { OpenAITranscriber } from './openai-transcriber';
import { TransformersRecognizer } from './transformers-recognizer';

/** Trabajos por vuelta. Se procesan de a uno; esto es cuántos se reservan. */
const BATCH = 3;
/** Tope de la corrida: el workflow corta a los 30 minutos. */
const MAX_RUN_MS = 20 * 60_000;
/**
 * Cada llamada a un proveedor, con sus reintentos, termina antes de que venza
 * el lock del trabajo (`PIPELINE_LOCK_MINUTES`): 2 × 6 min. Sin esto el SDK
 * espera hasta 10 min con 2 reintentos (~30 min) y la corrida muere por el
 * timeout del workflow. Los reintentos largos los hace la cola.
 */
const PROVIDER_LIMITS = { timeout: 6 * 60_000, maxRetries: 1 };

const REQUIRED = [
  'DATABASE_URL',
  'DATA_ENCRYPTION_KEYS',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
] as const;

function summary(markdown: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, `${markdown}\n`);
  console.log(markdown);
}

/** Apagado por defecto, como en el backend (`StudyDraftsService.enabled`). */
const STUDIES_ENABLED = process.env.AI_STUDY_DRAFTS_ENABLED === 'true';

async function main(): Promise<number> {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    // No es un error del pipeline: los trabajos esperan en la cola.
    summary(
      `## ENG-214 · Pipeline de IA\n\n⏸️ No corrió: faltan ${missing.join(', ')}. Los trabajos siguen en la cola.`,
    );
    return 0;
  }

  const prisma = new PrismaService();
  try {
    const pending = await prisma.consultationSummary.count({
      where: {
        pipeline_status: { in: ['EN_COLA', 'PROCESANDO'] },
        next_attempt_at: { lte: new Date() },
      },
    });
    const pendingStudies = STUDIES_ENABLED
      ? await prisma.studyAiDraft.count({
          where: {
            status: { in: ['EXTRAYENDO', 'GENERANDO'] },
            next_attempt_at: { lte: new Date() },
          },
        })
      : 0;
    if (pending + pendingStudies === 0) {
      summary('## ENG-214 · Pipeline de IA\n\nNada pendiente.');
      return 0;
    }

    const cipher = ClinicalDataCipher.fromEnv(prisma);
    const store = new PrismaPipelineStore(prisma, cipher);
    const audio = new SupabaseAudioStore(
      prisma,
      cipher,
      serviceAudioBucket(
        process.env.SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
      ),
    );
    const transcriber = new OpenAITranscriber(
      new OpenAI({ apiKey: process.env.OPENAI_API_KEY, ...PROVIDER_LIMITS }),
    );
    const summarizer = new ClaudeSummarizer(
      new Anthropic({
        apiKey: process.env.ANTHROPIC_API_KEY,
        ...PROVIDER_LIMITS,
      }),
      process.env.AI_SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL,
    );
    // El modelo de entidades se carga una sola vez por proceso (ENG-239).
    const pseudonymizer = new Pseudonymizer(
      await TransformersRecognizer.load(),
    );

    const pipeline = new SummaryPipeline(
      store,
      audio,
      transcriber,
      pseudonymizer,
      summarizer,
    );

    const studies = new StudyPipeline(
      new PrismaStudyStore(
        prisma,
        cipher,
        serviceDocumentsBucket(
          process.env.SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!,
        ),
      ),
      new PdfJsTextExtractor(),
      pseudonymizer,
      new ClaudeStudyExtractor(
        new Anthropic({
          apiKey: process.env.ANTHROPIC_API_KEY,
          ...PROVIDER_LIMITS,
        }),
        process.env.AI_STUDY_MODEL || DEFAULT_STUDY_MODEL,
      ),
    );
    const studyTotal: StudyRunResult = {
      claimed: 0,
      toConfirm: 0,
      ready: 0,
      retrying: 0,
      failed: 0,
    };

    const total: PipelineRunResult = {
      claimed: 0,
      ready: 0,
      retrying: 0,
      failed: 0,
    };
    const started = Date.now();
    while (Date.now() - started < MAX_RUN_MS) {
      const result = await pipeline.runOnce(BATCH);
      const studyResult: StudyRunResult = STUDIES_ENABLED
        ? await studies.runOnce(BATCH)
        : { claimed: 0, toConfirm: 0, ready: 0, retrying: 0, failed: 0 };
      if (result.claimed === 0 && studyResult.claimed === 0) break;
      for (const key of Object.keys(total) as (keyof PipelineRunResult)[]) {
        total[key] += result[key];
      }
      for (const key of Object.keys(studyTotal) as (keyof StudyRunResult)[]) {
        studyTotal[key] += studyResult[key];
      }
    }

    summary(
      [
        '## ENG-214 · Pipeline de IA',
        '',
        '| | |',
        '|---|---|',
        `| Procesados | ${total.claimed} |`,
        `| Listos para revisar | ${total.ready} |`,
        `| Se reintentan solos | ${total.retrying} |`,
        `| En error (los ve el profesional) | ${total.failed} |`,
        `| Transcripción | ${transcriber.name} |`,
        `| Resumen | ${summarizer.name} |`,
        '',
        '### Estudios en PDF',
        '',
        '| | |',
        '|---|---|',
        `| Procesados | ${studyTotal.claimed} |`,
        `| Texto para confirmar | ${studyTotal.toConfirm} |`,
        `| Borradores listos | ${studyTotal.ready} |`,
        `| Se reintentan solos | ${studyTotal.retrying} |`,
        `| En error (los ve el profesional) | ${studyTotal.failed} |`,
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    // Sin el mensaje: podría traer datos. El tipo alcanza para empezar a mirar.
    console.error(`❌ El pipeline no pudo correr: ${(error as Error)?.name}`);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`❌ ${(error as Error)?.name}`);
    process.exit(1);
  });
