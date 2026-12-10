import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Lo mínimo entre dos disparos: con uno en curso, otro no suma nada. */
export const DISPATCH_COOLDOWN_MS = 2 * 60_000;

const DEFAULT_REPO = 'Proyecto-final-Mediconnect/mediconnect-backend';
const DEFAULT_WORKFLOW = 'ai-summaries.yml';

/**
 * ENG-214 — Dispara el workflow del pipeline de IA en GitHub Actions (ADR-020,
 * opción A: el pipeline no corre en Render, que no tiene memoria para el modelo
 * de entidades).
 *
 * Se dispara cuando hay trabajo: una consulta grabada que terminó o un
 * reintento. El workflow tiene además un cron de respaldo, así que si el
 * disparo falla (o falta el token, como en local) el trabajo igual sale, más
 * tarde.
 *
 * **Nunca tira**: el que encola no puede fallar porque GitHub no respondió.
 *
 * Variables:
 * - `AI_PIPELINE_GITHUB_TOKEN`: token fine-grained con permiso "Actions: write"
 *   solo sobre este repo. Sin él, no se dispara (queda el cron).
 * - `AI_PIPELINE_GITHUB_REPO`, `AI_PIPELINE_WORKFLOW`, `AI_PIPELINE_REF`:
 *   opcionales, con los valores de este repo por defecto.
 */
@Injectable()
export class AiPipelineDispatcher {
  private readonly logger = new Logger(AiPipelineDispatcher.name);
  private lastDispatchAt = 0;
  /** Reemplazable en los tests. */
  fetchFn: typeof fetch = (input, init) => fetch(input, init);

  constructor(private readonly config: ConfigService) {}

  get configured(): boolean {
    return Boolean(this.config.get<string>('AI_PIPELINE_GITHUB_TOKEN'));
  }

  /** `true` si GitHub aceptó el disparo. */
  async dispatch(now: Date = new Date()): Promise<boolean> {
    const token = this.config.get<string>('AI_PIPELINE_GITHUB_TOKEN');
    if (!token) return false;
    if (now.getTime() - this.lastDispatchAt < DISPATCH_COOLDOWN_MS) {
      return false;
    }

    const repo =
      this.config.get<string>('AI_PIPELINE_GITHUB_REPO') || DEFAULT_REPO;
    const workflow =
      this.config.get<string>('AI_PIPELINE_WORKFLOW') || DEFAULT_WORKFLOW;
    const ref = this.config.get<string>('AI_PIPELINE_REF') || 'main';

    try {
      const response = await this.fetchFn(
        `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ref }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) {
        this.logger.warn(
          `GitHub no aceptó el disparo del pipeline de IA (${response.status}); queda el cron de respaldo.`,
        );
        return false;
      }
      this.lastDispatchAt = now.getTime();
      return true;
    } catch (err) {
      this.logger.warn(
        `No se pudo disparar el pipeline de IA (${(err as Error).name}); queda el cron de respaldo.`,
      );
      return false;
    }
  }
}
