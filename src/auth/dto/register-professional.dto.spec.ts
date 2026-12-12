import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterProfessionalDto } from './register-professional.dto';
import { LEGAL_VERSION } from '../../legal/legal';

async function invalidProps(obj: Record<string, unknown>): Promise<string[]> {
  const dto = plainToInstance(RegisterProfessionalDto, obj);
  const errors = await validate(dto);
  return errors.map((e) => e.property);
}

describe('RegisterProfessionalDto', () => {
  const valid = {
    email: 'pro@test.com',
    password: 'Password1',
    passwordConfirmation: 'Password1',
    firstName: 'Ana',
    lastName: 'García',
    specialty: 'Cardiología',
    licenseNumber: 'MP-12345',
    dni: '30123456',
    licenseJurisdiction: 'CORDOBA',
    acceptedLegalVersion: LEGAL_VERSION,
  };

  it('acepta datos válidos', async () => {
    expect(await invalidProps(valid)).toHaveLength(0);
  });

  describe('DNI y jurisdicción de la matrícula (ENG-243)', () => {
    it('test_should_reject_professional_registration_given_missing_dni', async () => {
      const { dni, ...sinDni } = valid;
      void dni;
      expect(await invalidProps(sinDni)).toContain('dni');
    });

    it('acepta el DNI con puntos y lo guarda solo con dígitos', async () => {
      const dto = plainToInstance(RegisterProfessionalDto, {
        ...valid,
        dni: '30.123.456',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.dni).toBe('30123456');
    });

    it.each(['123456', '123456789', 'AB123456'])(
      'rechaza el DNI %p',
      async (dni) => {
        expect(await invalidProps({ ...valid, dni })).toContain('dni');
      },
    );

    it('rechaza que falte la jurisdicción', async () => {
      const { licenseJurisdiction, ...sinJurisdiccion } = valid;
      void licenseJurisdiction;
      expect(await invalidProps(sinJurisdiccion)).toContain(
        'licenseJurisdiction',
      );
    });

    it('rechaza una jurisdicción que no está en el catálogo', async () => {
      expect(
        await invalidProps({ ...valid, licenseJurisdiction: 'MONTEVIDEO' }),
      ).toContain('licenseJurisdiction');
    });

    it.each(['NACION', 'CABA', 'TIERRA_DEL_FUEGO'])(
      'acepta la jurisdicción %p',
      async (licenseJurisdiction) => {
        expect(
          await invalidProps({ ...valid, licenseJurisdiction }),
        ).toHaveLength(0);
      },
    );
  });

  it('rechaza email con formato inválido', async () => {
    expect(await invalidProps({ ...valid, email: 'no-es-email' })).toContain(
      'email',
    );
  });

  it('rechaza contraseña débil', async () => {
    expect(
      await invalidProps({
        ...valid,
        password: 'password',
        passwordConfirmation: 'password',
      }),
    ).toContain('password');
  });

  it('rechaza confirmación que no coincide', async () => {
    expect(
      await invalidProps({ ...valid, passwordConfirmation: 'Password2' }),
    ).toContain('passwordConfirmation');
  });

  it('rechaza nombre vacío', async () => {
    expect(await invalidProps({ ...valid, firstName: '' })).toContain(
      'firstName',
    );
  });

  it('rechaza apellido vacío', async () => {
    expect(await invalidProps({ ...valid, lastName: 'A' })).toContain(
      'lastName',
    );
  });

  it('rechaza especialidad vacía', async () => {
    expect(await invalidProps({ ...valid, specialty: '' })).toContain(
      'specialty',
    );
  });

  describe('especialidad del catálogo (ENG-252)', () => {
    const conId = {
      ...valid,
      specialty: undefined,
      specialtyId: '11111111-1111-4111-8111-111111111111',
    };

    it('acepta solo el specialtyId, sin el texto', async () => {
      expect(await invalidProps(conId)).toHaveLength(0);
    });

    it('rechaza un specialtyId que no es un UUID', async () => {
      expect(
        await invalidProps({ ...conId, specialtyId: 'cardiologia' }),
      ).toContain('specialtyId');
    });

    it('pide la especialidad si no viene ni el id ni el texto', async () => {
      const { specialty, ...sinEspecialidad } = valid;
      void specialty;
      expect(await invalidProps(sinEspecialidad)).toContain('specialty');
    });
  });

  it('rechaza matrícula con formato inválido', async () => {
    expect(await invalidProps({ ...valid, licenseNumber: 'ab' })).toContain(
      'licenseNumber',
    );
  });

  // Igual que en `RegisterPatientDto`: la ausencia la exige `AuthService` con
  // `LEGAL_ENFORCEMENT`; el DTO sigue rechazando una versión equivocada.
  it('acepta que falte la versión: la exige el service según el flag (ENG-140)', async () => {
    const sinAceptar: Record<string, unknown> = { ...valid };
    delete sinAceptar.acceptedLegalVersion;
    expect(await invalidProps(sinAceptar)).not.toContain(
      'acceptedLegalVersion',
    );
  });

  it('rechaza una versión de los textos que no es la vigente', async () => {
    expect(
      await invalidProps({ ...valid, acceptedLegalVersion: '2020-01-01' }),
    ).toContain('acceptedLegalVersion');
  });
});
