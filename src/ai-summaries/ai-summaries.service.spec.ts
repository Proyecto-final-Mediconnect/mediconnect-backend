import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ClinicalRecordsService } from '../clinical-records/clinical-records.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { PrismaService } from '../prisma/prisma.service';
import type { AiPipelineDispatcher } from './ai-pipeline.dispatcher';
import { AiSummariesService, fullName } from './ai-summaries.service';
import type { AcceptSummaryDto } from './dto/accept-summary.dto';

const PRO = '22222222-2222-4222-8222-222222222222';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const CONSULTATION = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-10T15:00:00.000Z');

const DRAFT = {
  reason: 'Odinofagia de tres días.',
  findings: 'Buen estado general.',
  diagnosis: 'Faringitis aguda.',
  plan: 'Sintomático.',
};

function summaryRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'summary-1',
    status: 'PENDIENTE_VALIDACION',
    pipeline_status: 'LISTO',
    last_error: null,
    // Sin cifrar: el cipher del test está apagado y lo lee tal cual.
    summary_content: DRAFT,
    transcript: {
      version: 1,
      segments: [{ speaker: 'PACIENTE', startSec: 0, text: 'Me duele.' }],
    },
    generated_at: new Date('2026-12-10T14:00:00.000Z'),
    validated_at: null,
    incorporated_entry_id: null,
    ...overrides,
  };
}

function setup(
  summary: Record<string, unknown> | null = summaryRow(),
  audioChunks = 0,
) {
  const consultation = {
    findFirst: jest.fn().mockResolvedValue({
      appointment: {
        patient_id: PATIENT,
        patient: { first_name: 'Julián', last_name: 'Sosa' },
      },
      summary,
      _count: { audio_chunks: audioChunks },
    }),
  };
  const clinicalRecordEntry = {
    findFirst: jest.fn().mockResolvedValue(null),
  };
  const consultationSummary = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    update: jest.fn().mockResolvedValue({}),
  };
  const auditLog = { create: jest.fn().mockResolvedValue({}) };
  const prisma = {
    consultation,
    clinicalRecordEntry,
    consultationSummary,
    auditLog,
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  } as unknown as PrismaService;
  const addEntryAsProfessional = jest.fn().mockResolvedValue({ id: 'entry-1' });
  const records = {
    addEntryAsProfessional,
  } as unknown as ClinicalRecordsService;
  const dispatch = jest.fn().mockResolvedValue(true);
  const dispatcher = { dispatch } as unknown as AiPipelineDispatcher;
  const cipher = new ClinicalDataCipher(
    {} as Pick<PrismaService, 'patientDataKey'>,
    null,
  );

  const service = new AiSummariesService(prisma, cipher, records, dispatcher);
  return {
    service,
    consultation,
    consultationSummary,
    clinicalRecordEntry,
    auditLog,
    addEntryAsProfessional,
    dispatch,
  };
}

const accepted: AcceptSummaryDto = {
  ...DRAFT,
  plan: 'Sintomático. Control en 7 días.',
};

describe('AiSummariesService (ENG-79, ENG-153)', () => {
  describe('get', () => {
    it('test_should_return_draft_and_audit_read_given_ready_summary', async () => {
      const t = setup();

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view.state).toBe('LISTO');
      // Guardado antes de las correcciones: la lista queda vacía.
      expect(view.draft).toEqual({ ...DRAFT, corrections: [] });
      expect(view.transcript).toHaveLength(1);
      expect(view.patientName).toBe('Julián Sosa');
      expect(t.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_id: PRO,
          action: 'AI_SUMMARY_READ',
        }) as unknown,
      });
    });

    it('test_should_only_look_up_own_consultations_given_professional', async () => {
      const t = setup();

      await t.service.get(PRO, CONSULTATION);

      expect(t.consultation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: CONSULTATION,
            appointment: { professional_id: PRO },
          },
        }),
      );
    });

    it('test_should_return_404_given_consultation_of_another_professional', async () => {
      const t = setup();
      t.consultation.findFirst.mockResolvedValue(null);

      await expect(t.service.get(PRO, CONSULTATION)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('test_should_report_not_recorded_given_consultation_without_summary', async () => {
      const t = setup(null);

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view.state).toBe('SIN_GRABACION');
      expect(view.patientName).toBeNull();
      expect(t.auditLog.create).not.toHaveBeenCalled();
    });

    it('test_should_report_in_progress_given_recorded_consultation_not_queued_yet', async () => {
      const t = setup(null);
      t.consultation.findFirst.mockResolvedValue({
        appointment: {
          patient_id: PATIENT,
          patient: { first_name: 'Julián', last_name: 'Sosa' },
        },
        summary: null,
        _count: { audio_chunks: 3 },
      });

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view.state).toBe('EN_CURSO');
    });

    it('test_should_report_in_progress_without_content_given_queued_summary', async () => {
      const t = setup(
        summaryRow({ pipeline_status: 'EN_COLA', summary_content: null }),
      );

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view).toMatchObject({ state: 'EN_CURSO', draft: null });
    });

    it('test_should_not_offer_retry_given_transcription_failed_and_audio_purged', async () => {
      const t = setup(
        summaryRow({
          pipeline_status: 'ERROR',
          last_error: 'TRANSCRIPCION_FALLO',
          transcript: null,
        }),
        0,
      );

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view).toMatchObject({ state: 'ERROR', canRetry: false });
    });

    it('test_should_offer_retry_given_transcription_failed_and_audio_kept', async () => {
      const t = setup(
        summaryRow({
          pipeline_status: 'ERROR',
          last_error: 'TRANSCRIPCION_FALLO',
          transcript: null,
        }),
        3,
      );

      const view = await t.service.get(PRO, CONSULTATION);

      expect(view).toMatchObject({ state: 'ERROR', canRetry: true });
    });

    it.each([
      ['RESUMEN_FALLO', true],
      ['SIN_AUDIO', false],
      ['SEUDONIMIZACION_FALLO', false],
    ])(
      'test_should_say_whether_retry_makes_sense_given_error_%s',
      async (code, canRetry) => {
        const t = setup(
          summaryRow({ pipeline_status: 'ERROR', last_error: code }),
        );

        const view = await t.service.get(PRO, CONSULTATION);

        expect(view).toMatchObject({
          state: 'ERROR',
          errorCode: code,
          canRetry,
        });
      },
    );
  });

  describe('accept', () => {
    it('test_should_create_ai_assisted_entry_with_edited_text_given_ready_summary', async () => {
      const t = setup();

      const view = await t.service.accept(PRO, CONSULTATION, accepted, NOW);

      expect(t.addEntryAsProfessional).toHaveBeenCalledWith(
        PRO,
        PATIENT,
        {
          entryType: 'CONSULTA',
          consultationId: CONSULTATION,
          ...accepted,
        },
        NOW,
        { aiAssisted: true },
      );
      expect(view).toMatchObject({ state: 'VALIDADO', entryId: 'entry-1' });
      expect(t.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'AI_SUMMARY_VALIDATED',
          metadata: {
            consultationId: CONSULTATION,
            entryId: 'entry-1',
            edited: true,
          },
        }) as unknown,
      });
    });

    it('test_should_claim_summary_before_writing_entry_given_concurrent_accepts', async () => {
      const t = setup();
      t.consultationSummary.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        t.service.accept(PRO, CONSULTATION, accepted, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(t.addEntryAsProfessional).not.toHaveBeenCalled();
    });

    it('test_should_put_summary_back_to_pending_given_entry_write_failed', async () => {
      const t = setup();
      t.addEntryAsProfessional.mockRejectedValue(new Error('HC caída'));

      await expect(
        t.service.accept(PRO, CONSULTATION, accepted, NOW),
      ).rejects.toThrow('HC caída');

      expect(t.consultationSummary.updateMany).toHaveBeenLastCalledWith({
        where: {
          id: 'summary-1',
          status: 'VALIDADO',
          incorporated_entry_id: null,
        },
        data: expect.objectContaining({
          status: 'PENDIENTE_VALIDACION',
        }) as unknown,
      });
    });

    it('test_should_drop_draft_copy_given_entry_created', async () => {
      const t = setup();

      await t.service.accept(PRO, CONSULTATION, accepted, NOW);

      expect(t.consultationSummary.update).toHaveBeenCalledWith({
        where: { id: 'summary-1' },
        data: expect.objectContaining({
          incorporated_entry_id: 'entry-1',
        }) as unknown,
      });
    });

    it('test_should_return_409_given_consultation_already_has_entry', async () => {
      const t = setup();
      t.clinicalRecordEntry.findFirst.mockResolvedValue({ id: 'manual-1' });

      await expect(
        t.service.accept(PRO, CONSULTATION, accepted, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(t.clinicalRecordEntry.findFirst).toHaveBeenCalledWith({
        where: { consultation_id: CONSULTATION },
        select: { id: true },
      });
      expect(t.consultationSummary.updateMany).not.toHaveBeenCalled();
      expect(t.addEntryAsProfessional).not.toHaveBeenCalled();
    });

    it('test_should_reject_accept_given_already_discarded_summary', async () => {
      const t = setup(summaryRow({ status: 'DESCARTADO' }));

      await expect(
        t.service.accept(PRO, CONSULTATION, accepted, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('discard', () => {
    it('test_should_delete_draft_and_audit_given_pending_summary', async () => {
      const t = setup();

      const view = await t.service.discard(PRO, CONSULTATION, NOW);

      expect(view.state).toBe('DESCARTADO');
      expect(t.consultationSummary.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'summary-1',
          status: 'PENDIENTE_VALIDACION',
          pipeline_status: { in: ['LISTO', 'ERROR'] },
        },
        data: expect.objectContaining({ status: 'DESCARTADO' }) as unknown,
      });
      expect(t.addEntryAsProfessional).not.toHaveBeenCalled();
      expect(t.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'AI_SUMMARY_DISCARDED',
        }) as unknown,
      });
    });

    it('test_should_reject_discard_given_already_validated_summary', async () => {
      const t = setup();
      t.consultationSummary.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        t.service.discard(PRO, CONSULTATION, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('retry', () => {
    it('test_should_requeue_and_dispatch_given_retryable_error', async () => {
      const t = setup(
        summaryRow({ pipeline_status: 'ERROR', last_error: 'RESUMEN_FALLO' }),
      );

      const view = await t.service.retry(PRO, CONSULTATION, NOW);

      expect(view.state).toBe('EN_CURSO');
      expect(t.consultationSummary.updateMany).toHaveBeenCalledWith({
        where: { id: 'summary-1', pipeline_status: 'ERROR' },
        data: expect.objectContaining({
          pipeline_status: 'EN_COLA',
          attempts: 0,
        }) as unknown,
      });
      expect(t.dispatch).toHaveBeenCalledWith(NOW);
    });

    it('test_should_refuse_retry_given_consultation_without_audio', async () => {
      const t = setup(
        summaryRow({ pipeline_status: 'ERROR', last_error: 'SIN_AUDIO' }),
      );

      await expect(
        t.service.retry(PRO, CONSULTATION, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(t.dispatch).not.toHaveBeenCalled();
    });

    it('test_should_refuse_retry_given_transcription_failed_and_audio_purged', async () => {
      const t = setup(
        summaryRow({
          pipeline_status: 'ERROR',
          last_error: 'TRANSCRIPCION_FALLO',
          transcript: null,
        }),
        0,
      );

      await expect(
        t.service.retry(PRO, CONSULTATION, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(t.consultationSummary.updateMany).not.toHaveBeenCalled();
      expect(t.dispatch).not.toHaveBeenCalled();
    });

    it('test_should_requeue_given_transcription_failed_and_audio_kept', async () => {
      const t = setup(
        summaryRow({
          pipeline_status: 'ERROR',
          last_error: 'TRANSCRIPCION_FALLO',
          transcript: null,
        }),
        3,
      );

      const view = await t.service.retry(PRO, CONSULTATION, NOW);

      expect(view.state).toBe('EN_CURSO');
      expect(t.dispatch).toHaveBeenCalledWith(NOW);
    });

    it('test_should_refuse_retry_given_summary_not_in_error', async () => {
      const t = setup();

      await expect(
        t.service.retry(PRO, CONSULTATION, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });
});

describe('fullName (ENG-270)', () => {
  it('test_should_join_first_and_last_name', () => {
    expect(fullName({ first_name: 'Julián', last_name: 'Sosa' })).toBe(
      'Julián Sosa',
    );
  });

  it('test_should_trim_extra_spaces_given_padded_parts', () => {
    expect(fullName({ first_name: ' Ana  María ', last_name: '' })).toBe(
      'Ana María',
    );
  });
});
