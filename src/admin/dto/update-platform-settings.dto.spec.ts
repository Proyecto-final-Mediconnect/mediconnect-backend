import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdatePlatformSettingsDto } from './update-platform-settings.dto';

function validate(body: unknown) {
  const dto = plainToInstance(UpdatePlatformSettingsDto, body);
  return validateSync(dto);
}

function messages(body: unknown): string[] {
  return validate(body).flatMap((e) => Object.values(e.constraints ?? {}));
}

describe('UpdatePlatformSettingsDto (ENG-258)', () => {
  it('acepta los cuatro valores dentro de rango, y los bordes', () => {
    expect(
      validate({
        commissionFirstPercent: 10,
        commissionFollowupPercent: 5.25,
        debtRecoveryCapPercent: 50,
        debtDelistDays: 30,
      }),
    ).toHaveLength(0);
    expect(
      validate({ commissionFirstPercent: 0, debtDelistDays: 1 }),
    ).toHaveLength(0);
    expect(validate({ debtDelistDays: 365 })).toHaveLength(0);
  });

  it('test_should_accept_minimum_debt_recovery_cap_given_0_01', () => {
    expect(validate({ debtRecoveryCapPercent: 0.01 })).toHaveLength(0);
  });

  it('acepta un cambio parcial', () => {
    expect(validate({ commissionFollowupPercent: 7 })).toHaveLength(0);
  });

  it.each([
    [
      'comisión por encima de 50',
      { commissionFirstPercent: 50.01 },
      'La comisión de la primera consulta no puede ser mayor a 50 %.',
    ],
    [
      'comisión negativa',
      { commissionFollowupPercent: -1 },
      'La comisión de las consultas siguientes no puede ser menor a 0 %.',
    ],
    [
      'tope de recupero por encima de 50',
      { debtRecoveryCapPercent: 80 },
      'El tope de recupero de deuda no puede ser mayor a 50 %.',
    ],
    [
      'tope de recupero en 0 (la base exige > 0)',
      { debtRecoveryCapPercent: 0 },
      'El tope de recupero de deuda tiene que ser mayor a 0 % (mínimo 0,01 %).',
    ],
    [
      'más de dos decimales',
      { commissionFirstPercent: 10.125 },
      'La comisión de la primera consulta tiene que ser un número con hasta 2 decimales.',
    ],
    [
      'porcentaje como texto',
      { commissionFirstPercent: '10' },
      'La comisión de la primera consulta tiene que ser un número con hasta 2 decimales.',
    ],
    [
      'cero días',
      { debtDelistDays: 0 },
      'Los días hasta la baja no pueden ser menos de 1.',
    ],
    [
      'más de un año',
      { debtDelistDays: 366 },
      'Los días hasta la baja no pueden ser más de 365.',
    ],
    [
      'días con decimales',
      { debtDelistDays: 1.5 },
      'Los días hasta la baja tienen que ser un número entero.',
    ],
  ])(
    'test_should_return_400_given_percent_out_of_range (%s)',
    (_caso, body, message) => {
      expect(messages(body)).toContain(message);
    },
  );
});
