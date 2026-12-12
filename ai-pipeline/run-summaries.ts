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
// Variables: DATABASE_URL, DATA_ENCRYPTION_KEYS, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY. Opcionales:
// AI_SUMMARY_MODEL, OPENAI_TRANSCRIPTION_MODEL, HF_CACHE_DIR.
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
import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import { PrismaService } from '../src/prisma/prisma.service';
import { ClaudeSummarizer, DEFAULT_SUMMARY_MODEL } from './claude-summarizer';
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  OpenAITranscriber,
} from './openai-transcriber';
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
    if (pending === 0) {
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
      process.env.OPENAI_TRANSCRIPTION_MODEL || DEFAULT_TRANSCRIPTION_MODEL,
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

    const total: PipelineRunResult = {
      claimed: 0,
      ready: 0,
      retrying: 0,
      failed: 0,
    };
    const started = Date.now();
    while (Date.now() - started < MAX_RUN_MS) {
      const result = await pipeline.runOnce(BATCH);
      if (result.claimed === 0) break;
      for (const key of Object.keys(total) as (keyof PipelineRunResult)[]) {
        total[key] += result[key];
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
