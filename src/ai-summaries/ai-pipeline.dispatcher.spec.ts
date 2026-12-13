import type { ConfigService } from '@nestjs/config';
import {
  AiPipelineDispatcher,
  DISPATCH_COOLDOWN_MS,
} from './ai-pipeline.dispatcher';

const NOW = new Date('2026-12-10T15:00:00.000Z');

function setup(env: Record<string, string | undefined>, status = 204) {
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;
  const dispatcher = new AiPipelineDispatcher(config);
  const fetchFn = jest.fn().mockResolvedValue({ ok: status < 300, status });
  dispatcher.fetchFn = fetchFn;
  return { dispatcher, fetchFn };
}

describe('AiPipelineDispatcher (ENG-214)', () => {
  it('test_should_dispatch_workflow_on_main_given_token', async () => {
    const { dispatcher, fetchFn } = setup({ AI_PIPELINE_GITHUB_TOKEN: 'tok' });

    await expect(dispatcher.dispatch(NOW)).resolves.toBe(true);

    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.github.com/repos/Proyecto-final-Mediconnect/mediconnect-backend/actions/workflows/ai-summaries.yml/dispatches',
    );
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ ref: 'main' }));
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer tok',
    );
  });

  it('test_should_skip_given_no_token', async () => {
    const { dispatcher, fetchFn } = setup({});

    await expect(dispatcher.dispatch(NOW)).resolves.toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('test_should_not_dispatch_twice_given_cooldown', async () => {
    const { dispatcher, fetchFn } = setup({ AI_PIPELINE_GITHUB_TOKEN: 'tok' });

    await dispatcher.dispatch(NOW);
    await dispatcher.dispatch(new Date(NOW.getTime() + 1_000));
    await dispatcher.dispatch(new Date(NOW.getTime() + DISPATCH_COOLDOWN_MS));

    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('test_should_not_throw_given_github_error', async () => {
    const { dispatcher } = setup({ AI_PIPELINE_GITHUB_TOKEN: 'tok' }, 401);

    await expect(dispatcher.dispatch(NOW)).resolves.toBe(false);
  });

  it('test_should_not_throw_given_network_failure', async () => {
    const { dispatcher, fetchFn } = setup({ AI_PIPELINE_GITHUB_TOKEN: 'tok' });
    fetchFn.mockRejectedValue(new TypeError('fetch failed'));

    await expect(dispatcher.dispatch(NOW)).resolves.toBe(false);
  });
});
