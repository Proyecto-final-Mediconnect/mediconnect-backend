import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListProfessionalsAdminQueryDto } from './list-professionals-query.dto';

async function errorsOf(query: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(
    plainToInstance(ListProfessionalsAdminQueryDto, query),
  );
  return errors.flatMap((e) => Object.values(e.constraints ?? {}));
}

describe('ListProfessionalsAdminQueryDto (ENG-271)', () => {
  it('test_should_accept_given_dates_and_order', async () => {
    expect(
      await errorsOf({
        desde: '2026-12-01',
        hasta: '2026-12-15',
        orden: 'alta-reciente',
      }),
    ).toEqual([]);
  });

  it('test_should_reject_in_spanish_given_malformed_date_or_order', async () => {
    expect(await errorsOf({ desde: '01/12/2026' })).toEqual([
      'La fecha desde tiene que ser AAAA-MM-DD.',
    ]);
    expect(await errorsOf({ hasta: '2026-13-01' })).toEqual([
      'La fecha hasta tiene que ser AAAA-MM-DD.',
    ]);
    expect(await errorsOf({ orden: 'precio' })).toEqual([
      'Ese orden no existe.',
    ]);
  });
});
