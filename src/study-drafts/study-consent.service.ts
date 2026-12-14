import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  STUDY_CONSENT_DECLINED_ACTION,
  STUDY_CONSENT_GRANTED_ACTION,
  STUDY_CONSENT_TEXT,
  STUDY_CONSENT_VERSION,
  readStudyConsent,
  type StudyConsentStatus,
} from './study-consent';
import { StudyDraftsService } from './study-drafts.service';

export interface StudyConsentView {
  /** Si la función está prendida en este entorno. */
  available: boolean;
  version: string;
  text: string[];
  status: StudyConsentStatus;
}

/**
 * ENG-269 — El paciente da o retira su consentimiento para que sus estudios en
 * PDF se procesen con IA. Mismo modelo que el de grabación (ENG-125): una fila
 * nueva en `audit_logs` por decisión, con la versión del texto.
 *
 * Retirarlo se puede siempre (también con la función apagada) y descarta los
 * borradores sin firmar de ese paciente, de todos los profesionales, con su
 * contenido. Darlo, solo con la función prendida.
 */
@Injectable()
export class StudyConsentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly drafts: StudyDraftsService,
  ) {}

  async get(patientId: string): Promise<StudyConsentView> {
    return this.view(patientId);
  }

  async decide(
    patientId: string,
    decision: { accepted: boolean; version: string },
    now: Date = new Date(),
  ): Promise<StudyConsentView> {
    if (decision.version !== STUDY_CONSENT_VERSION) {
      throw new ConflictException(
        'El texto del consentimiento cambió. Recargá la página y volvé a leerlo.',
      );
    }
    if (decision.accepted && !this.drafts.enabled) {
      throw new ConflictException(
        'Armar borradores con IA no está disponible en este momento.',
      );
    }

    const audit = this.prisma.auditLog.create({
      data: {
        actor_id: patientId,
        action: decision.accepted
          ? STUDY_CONSENT_GRANTED_ACTION
          : STUDY_CONSENT_DECLINED_ACTION,
        resource_type: 'patients',
        resource_id: patientId,
        metadata: { version: STUDY_CONSENT_VERSION },
        created_at: now,
      },
    });
    if (decision.accepted) {
      await audit;
    } else {
      // Lo que no se firmó deja de existir: no se manda ni se puede firmar.
      await this.prisma.$transaction([
        audit,
        this.prisma.studyAiDraft.updateMany({
          where: {
            patient_id: patientId,
            status: { notIn: ['FIRMADO', 'DESCARTADO'] },
          },
          data: {
            status: 'DESCARTADO',
            extracted_text: Prisma.DbNull,
            pseudonymized_text: Prisma.DbNull,
            draft_content: Prisma.DbNull,
            locked_until: null,
            discarded_at: now,
            content_deleted_at: now,
            updated_at: now,
          },
        }),
      ]);
    }
    return this.view(patientId);
  }

  private async view(patientId: string): Promise<StudyConsentView> {
    return {
      available: this.drafts.enabled,
      version: STUDY_CONSENT_VERSION,
      text: STUDY_CONSENT_TEXT,
      status: await readStudyConsent(this.prisma, patientId),
    };
  }
}
