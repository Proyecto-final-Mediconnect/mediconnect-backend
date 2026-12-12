import type { PrismaService } from '../prisma/prisma.service';
import type { SupabaseService } from '../supabase/supabase.service';
import type { AiPipelineDispatcher } from './ai-pipeline.dispatcher';
import { AiSummaryQueueService } from './ai-summary-queue.service';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 24 * 3_600_000;

function setup() {
  const consultationSummary = {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    count: jest.fn().mockResolvedValue(0),
  };
  const consultationAudioChunk = {
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const prisma = {
    consultationSummary,
    consultationAudioChunk,
    $executeRaw: jest.fn().mockResolvedValue(0),
  } as unknown as PrismaService;
  const remove = jest.fn().mockResolvedValue({ error: null });
  const supabase = {
    getServiceClient: () => ({
      storage: { from: () => ({ remove, download: jest.fn() }) },
    }),
  } as unknown as SupabaseService;
  const dispatcher = {
    dispatch: jest.fn().mockResolvedValue(false),
  } as unknown as AiPipelineDispatcher;

  const service = new AiSummaryQueueService(prisma, dispatcher, supabase);
  return { service, consultationSummary, consultationAudioChunk, remove };
}

describe('AiSummaryQueueService.purge (ENG-214, ADR-020 §7)', () => {
  it('test_should_expire_unreviewed_draft_with_transcript_given_30_days_ready', async () => {
    const t = setup();
    t.consultationSummary.updateMany.mockResolvedValueOnce({ count: 2 });

    const summary = await t.service.purge(NOW);

    const cutoff = new Date(NOW.getTime() - 30 * DAY);
    expect(t.consultationSummary.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        status: 'PENDIENTE_VALIDACION',
        pipeline_status: 'LISTO',
        OR: [
          { generated_at: { lt: cutoff } },
          { generated_at: null, updated_at: { lt: cutoff } },
        ],
      },
      data: expect.objectContaining({
        status: 'DESCARTADO',
        transcript_deleted_at: NOW,
      }) as unknown,
    });
    expect(summary.expiredDrafts).toBe(2);
  });

  it('test_should_not_mark_reviewer_given_expired_draft', async () => {
    const t = setup();

    await t.service.purge(NOW);

    const [{ data }] = t.consultationSummary.updateMany.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).not.toHaveProperty('validated_by');
    expect(data).not.toHaveProperty('validated_at');
  });

  it('test_should_delete_transcript_given_30_days_after_review_or_error', async () => {
    const t = setup();
    t.consultationSummary.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 3 });

    const summary = await t.service.purge(NOW);

    const cutoff = new Date(NOW.getTime() - 30 * DAY);
    expect(t.consultationSummary.updateMany).toHaveBeenNthCalledWith(2, {
      where: expect.objectContaining({
        OR: [
          { validated_at: { lt: cutoff } },
          { pipeline_status: 'ERROR', updated_at: { lt: cutoff } },
        ],
      }) as unknown,
      data: expect.objectContaining({ transcript_deleted_at: NOW }) as unknown,
    });
    expect(summary.transcripts).toBe(3);
  });

  it('test_should_remove_audio_older_than_72h_given_purge', async () => {
    const t = setup();
    t.consultationAudioChunk.findMany.mockResolvedValue([
      { id: 'a-1', object_path: 'c-1/PROFESIONAL/x.webm.enc' },
    ]);

    const summary = await t.service.purge(NOW);

    expect(t.consultationAudioChunk.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { created_at: { lt: new Date(NOW.getTime() - 72 * 3_600_000) } },
      }),
    );
    expect(t.remove).toHaveBeenCalledWith(['c-1/PROFESIONAL/x.webm.enc']);
    expect(summary.audioChunks).toBe(1);
  });
});
