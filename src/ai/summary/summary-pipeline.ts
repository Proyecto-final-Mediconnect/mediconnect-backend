/**
 * ENG-214 — El pipeline de IA de punta a punta (ADR-020, puntos 3 a 6 y 10).
 *
 *   audio → transcribir cada pista → unir → guardar cifrado → borrar el audio
 *         → seudonimizar → resumir → reidentificar → guardar cifrado (LISTO)
 *
 * Corre en GitHub Actions (ADR-020, opción A): `ai-pipeline/run-summaries.ts`
 * arma las piezas de verdad y llama a `runOnce`. Acá solo está la orquestación,
 * sin dependencias, para poder probarla con piezas de mentira.
 *
 * Reglas:
 * - **Cada paso guarda antes del siguiente.** Si el resumen falla, el reintento
 *   no vuelve a transcribir (ni a pagar la transcripción): la transcripción ya
 *   está guardada y el audio ya se borró.
 * - **Al modelo de lenguaje solo le llega el texto seudonimizado.** La tabla de
 *   equivalencias vive en memoria durante este trabajo y se descarta.
 * - **Ningún log lleva contenido**: ids de trabajo y códigos de error.
 * - **La IA nunca escribe la historia clínica.** El resultado queda
 *   `PENDIENTE_VALIDACION` hasta que el profesional lo acepte.
 */
import type {
  KnownIdentities,
  PseudonymizedText,
} from '../pseudonymization/pseudonymizer';
import {
  MAX_PIPELINE_ATTEMPTS,
  PipelineError,
  retryDelayMs,
  type PipelineErrorCode,
} from './pipeline-error';
import {
  mapSummaryDraft,
  parseSummaryDraft,
  type SummaryDraft,
} from './summary-draft';
import {
  mergeTracks,
  renderTranscript,
  type Speaker,
  type TrackSegment,
  type Transcript,
} from './transcript';

/** Un trabajo tomado de la cola. */
export interface PipelineJob {
  /** `consultation_summaries.id`. */
  id: string;
  consultationId: string;
  patientId: string;
  /** Número de este intento (1 = el primero). Se cuenta al tomarlo. */
  attempts: number;
  /** Si la transcripción ya quedó guardada en un intento anterior. */
  hasTranscript: boolean;
}

/** Lo que el pipeline lee y escribe en la base. */
export interface PipelineStore {
  /** Toma hasta `limit` trabajos vencidos con `FOR UPDATE SKIP LOCKED`. */
  claim(limit: number, now: Date): Promise<PipelineJob[]>;
  loadTranscript(job: PipelineJob): Promise<Transcript>;
  saveTranscript(
    job: PipelineJob,
    transcript: Transcript,
    now: Date,
  ): Promise<void>;
  knownIdentities(job: PipelineJob): Promise<KnownIdentities>;
  /** Guarda el borrador (LISTO) y le avisa al profesional. */
  saveSummary(job: PipelineJob, draft: SummaryDraft, now: Date): Promise<void>;
  /** `retryAt` null: queda en ERROR hasta que el profesional reintente. */
  fail(
    job: PipelineJob,
    code: PipelineErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<void>;
  /** Una llamada a un proveedor, en `audit_logs`. Metadatos, nunca contenido. */
  audit(
    job: PipelineJob,
    action: 'AI_TRANSCRIPTION_CALL' | 'AI_SUMMARY_CALL',
    metadata: Record<string, string | number | boolean>,
  ): Promise<void>;
}

/** Una grabación entera, ya descifrada y con los fragmentos unidos en orden. */
export interface AudioTrack {
  speaker: Speaker;
  audio: Buffer;
  /** Para el nombre del archivo que espera el proveedor (`webm`, `ogg`). */
  extension: string;
  /** Cuántos segundos después de la primera grabación de la consulta empezó. */
  offsetSec?: number;
}

export interface AudioSource {
  tracks(job: PipelineJob): Promise<AudioTrack[]>;
  /** Borra los fragmentos del bucket y sus filas (ADR-020, punto 7). */
  deleteAll(job: PipelineJob, now: Date): Promise<void>;
}

export interface Transcriber {
  /** Para la auditoría: proveedor y modelo. */
  readonly name: string;
  /** Tira `PipelineError` (TRANSCRIPCION_FALLO) si el proveedor falla. */
  transcribe(track: AudioTrack): Promise<TrackSegment[]>;
}

export interface Summarizer {
  readonly name: string;
  /**
   * Recibe SOLO texto seudonimizado y devuelve lo que contestó el modelo, sin
   * validar. Tira `PipelineError` (RESUMEN_FALLO, RESUMEN_RECHAZADO).
   */
  summarize(pseudonymizedTranscript: string): Promise<unknown>;
}

export interface Pseudonymize {
  pseudonymize(
    text: string,
    known: KnownIdentities,
  ): Promise<PseudonymizedText>;
}

export interface PipelineLogger {
  log(message: string): void;
  error(message: string): void;
}

export interface PipelineRunResult {
  claimed: number;
  ready: number;
  /** Fallaron y se van a reintentar solos. */
  retrying: number;
  /** Quedaron en ERROR para el profesional. */
  failed: number;
}

export class SummaryPipeline {
  constructor(
    private readonly store: PipelineStore,
    private readonly audio: AudioSource,
    private readonly transcriber: Transcriber,
    private readonly pseudonymizer: Pseudonymize,
    private readonly summarizer: Summarizer,
    private readonly logger: PipelineLogger = console,
  ) {}

  /** Procesa los trabajos vencidos, de a uno. */
  async runOnce(
    limit: number,
    clock: () => Date = () => new Date(),
  ): Promise<PipelineRunResult> {
    const jobs = await this.store.claim(limit, clock());
    const result: PipelineRunResult = {
      claimed: jobs.length,
      ready: 0,
      retrying: 0,
      failed: 0,
    };

    for (const job of jobs) {
      try {
        await this.process(job, clock);
        result.ready++;
        this.logger.log(`Resumen ${job.id}: listo.`);
      } catch (err) {
        const outcome = await this.recordFailure(job, err, clock());
        result[outcome]++;
      }
    }
    return result;
  }

  private async process(job: PipelineJob, clock: () => Date): Promise<void> {
    const transcript = job.hasTranscript
      ? await this.store.loadTranscript(job)
      : await this.transcribe(job, clock);

    const known = await this.store.knownIdentities(job);
    let pseudonymized: PseudonymizedText;
    try {
      pseudonymized = await this.pseudonymizer.pseudonymize(
        renderTranscript(transcript),
        known,
      );
    } catch (err) {
      // Un identificador a la vista (PseudonymizationLeakError) o el modelo de
      // entidades caído: no se manda nada. Reintentar no cambia el texto.
      throw new PipelineError(
        'SEUDONIMIZACION_FALLO',
        false,
        (err as Error).name,
      );
    }

    const started = Date.now();
    const raw = await this.summarizer.summarize(pseudonymized.text);
    await this.store.audit(job, 'AI_SUMMARY_CALL', {
      provider: this.summarizer.name,
      durationMs: Date.now() - started,
      // Cuántos valores de cada tipo se taparon: prueba que salió seudonimizado.
      ...prefixed('masked_', pseudonymized.table.summary()),
    });

    const draft = parseSummaryDraft(raw);
    if (!draft) {
      throw new PipelineError(
        'RESUMEN_INVALIDO',
        true,
        'no respeta el esquema',
      );
    }
    // Reidentificar de nuestro lado. Después la tabla se descarta con el scope.
    const summary = mapSummaryDraft(draft, (text) =>
      pseudonymized.table.reidentify(text),
    );
    await this.store.saveSummary(job, summary, clock());
  }

  private async transcribe(
    job: PipelineJob,
    clock: () => Date,
  ): Promise<Transcript> {
    const tracks = await this.audio.tracks(job);
    if (tracks.length === 0) {
      throw new PipelineError('SIN_AUDIO', false);
    }

    const bySpeaker: Partial<Record<Speaker, TrackSegment[]>> = {};
    let skipped: PipelineError | null = null;
    for (const track of tracks) {
      const started = Date.now();
      let segments: TrackSegment[];
      try {
        segments = await this.transcriber.transcribe(track);
      } catch (err) {
        // Una grabación que el proveedor rechaza (un fragmento corrupto, una
        // de menos de 0,1 s tras recargar) no tira las demás: se omite. Una
        // caída sí corta, para reintentar todo antes de borrar el audio.
        if (!(err instanceof PipelineError) || err.retryable) throw err;
        skipped = err;
        this.logger.error(
          `Resumen ${job.id}: se omite una grabación de ${track.speaker} (${err.code}).`,
        );
        await this.store.audit(job, 'AI_TRANSCRIPTION_CALL', {
          provider: this.transcriber.name,
          track: track.speaker,
          bytes: track.audio.length,
          durationMs: Date.now() - started,
          skipped: true,
        });
        continue;
      }
      bySpeaker[track.speaker] = [
        ...(bySpeaker[track.speaker] ?? []),
        ...segments.map((segment) => ({
          ...segment,
          startSec: segment.startSec + (track.offsetSec ?? 0),
        })),
      ];
      await this.store.audit(job, 'AI_TRANSCRIPTION_CALL', {
        provider: this.transcriber.name,
        track: track.speaker,
        bytes: track.audio.length,
        durationMs: Date.now() - started,
      });
    }

    const transcript = mergeTracks(bySpeaker);
    if (transcript.segments.length === 0) {
      // Si no se pudo transcribir ninguna, el error es ese y no "audio vacío".
      if (skipped && !Object.keys(bySpeaker).length) throw skipped;
      throw new PipelineError('AUDIO_VACIO', false);
    }

    await this.store.saveTranscript(job, transcript, clock());
    // El audio se borra apenas la transcripción quedó guardada (ADR-020, punto
    // 7). Si el borrado falla, la purga de 72 h lo levanta: no frena el resumen.
    try {
      await this.audio.deleteAll(job, clock());
    } catch (err) {
      this.logger.error(
        `Resumen ${job.id}: no se pudo borrar el audio (${(err as Error).name}); lo levanta la purga.`,
      );
    }
    return transcript;
  }

  private async recordFailure(
    job: PipelineJob,
    err: unknown,
    now: Date,
  ): Promise<'retrying' | 'failed'> {
    const error =
      err instanceof PipelineError
        ? err
        : new PipelineError('INTERNO', true, (err as Error)?.name ?? 'Error');
    const attempt = job.attempts;
    const retryAt =
      error.retryable && attempt < MAX_PIPELINE_ATTEMPTS
        ? new Date(now.getTime() + retryDelayMs(attempt))
        : null;

    this.logger.error(
      `Resumen ${job.id}: ${error.code} (intento ${attempt}/${MAX_PIPELINE_ATTEMPTS})${retryAt ? `, se reintenta ${retryAt.toISOString()}` : ', queda en ERROR'}.`,
    );
    try {
      await this.store.fail(job, error.code, retryAt, now);
    } catch (storeErr) {
      // Si no se pudo ni registrar, el lock vence y la próxima corrida lo retoma.
      this.logger.error(
        `Resumen ${job.id}: tampoco se pudo registrar el error (${(storeErr as Error).name}).`,
      );
    }
    return retryAt ? 'retrying' : 'failed';
  }
}

function prefixed(
  prefix: string,
  counts: Partial<Record<string, number>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).map(([key, value]) => [
      `${prefix}${key}`,
      value ?? 0,
    ]),
  );
}
