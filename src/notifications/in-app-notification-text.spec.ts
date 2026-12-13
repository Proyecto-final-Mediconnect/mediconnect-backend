import { renderInAppNotification } from './in-app-notification-text';

/** ENG-69 — el texto de cada aviso, en hora de Argentina y sin "undefined". */
describe('renderInAppNotification', () => {
  const SCHEDULED = '2026-10-23T13:30:00.000Z'; // viernes 10:30 en AR

  it('acceso al MediPass: dice quién entró y qué hacer si no lo reconoce (ENG-177)', () => {
    expect(
      renderInAppNotification('MEDIPASS_ACCESO', {
        consultante: 'Dra. Paula Ferrer',
        matricula: 'MP 12345',
      }),
    ).toEqual({
      title: 'Abrieron tu MediPass',
      body: 'Alguien que dijo ser Dra. Paula Ferrer (matrícula MP 12345) abrió tu MediPass con tu código. Si no lo reconocés, cortale el acceso.',
    });
    expect(renderInAppNotification('MEDIPASS_ACCESO', {}).body).toMatch(
      /^Alguien abrió/,
    );
  });

  it('test_should_name_professional_given_verified_access', () => {
    // ENG-139: con cuenta validada, nombre y matrícula salen de la base.
    expect(
      renderInAppNotification('MEDIPASS_ACCESO', {
        consultante: 'Ana Gómez',
        matricula: 'MN 5555',
        verificada: true,
      }).body,
    ).toBe(
      'Ana Gómez (matrícula MN 5555, verificada) abrió tu MediPass con tu código. Si no lo reconocés, cortale el acceso.',
    );
  });

  it('MediPass abierto con la tarjeta de emergencia: lo dice (ENG-176)', () => {
    expect(
      renderInAppNotification('MEDIPASS_ACCESO', {
        consultante: 'Dr. Pablo Rivas',
        origen: 'TARJETA',
      }).body,
    ).toBe(
      'Alguien que dijo ser Dr. Pablo Rivas abrió tu MediPass con tu tarjeta de emergencia. Si no lo reconocés, cortale el acceso.',
    );
  });

  it('turno pagado: nombra al paciente y la fecha en hora de Argentina', () => {
    expect(
      renderInAppNotification('PAGO_CONFIRMADO', {
        patient: 'Julián Pérez',
        scheduledAt: SCHEDULED,
      }),
    ).toEqual({
      title: 'Turno nuevo con Julián Pérez',
      body: 'Reservó y pagó una videoconsulta para el viernes, 23 de octubre a las 10:30. El pago ya está acreditado.',
    });
  });

  it('pago acreditado al paciente: monto, profesional y fecha (ENG-199)', () => {
    expect(
      renderInAppNotification('PAGO_ACREDITADO', {
        professional: 'Ana García',
        scheduledAt: SCHEDULED,
        amount: 9500,
        currency: 'ARS',
      }),
    ).toEqual({
      title: 'Pago acreditado',
      body: 'Se acreditó tu pago de $ 9.500. Tu turno con Ana García del viernes, 23 de octubre a las 10:30 está confirmado.',
    });
    expect(renderInAppNotification('PAGO_ACREDITADO', {}).body).toBe(
      'Se acreditó tu pago. Tu turno está confirmado.',
    );
  });

  it('turno cancelado: dice que el horario quedó libre', () => {
    expect(
      renderInAppNotification('TURNO_CANCELADO', {
        patient: 'Julián Pérez',
        scheduledAt: SCHEDULED,
      }).body,
    ).toBe(
      'Julián Pérez canceló su turno del viernes, 23 de octubre a las 10:30. El horario quedó libre.',
    );
  });

  it('turno reprogramado: dice de qué horario a qué horario (ENG-66)', () => {
    expect(
      renderInAppNotification('TURNO_REPROGRAMADO', {
        patient: 'Julián Pérez',
        previousScheduledAt: SCHEDULED,
        scheduledAt: '2026-10-26T13:30:00.000Z',
      }),
    ).toEqual({
      title: 'Turno reprogramado',
      body: 'Julián Pérez movió su turno del viernes, 23 de octubre a las 10:30 al lunes, 26 de octubre a las 10:30.',
    });
  });

  it('el pago confirmado del lado del paciente (seed de demo) no inventa un nombre', () => {
    expect(
      renderInAppNotification('PAGO_CONFIRMADO', { amount: 16000 }),
    ).toEqual({
      title: 'Pago confirmado',
      body: 'Se acreditó el pago y tu turno quedó confirmado.',
    });
  });

  it('un payload vacío o roto da un texto genérico, nunca "undefined"', () => {
    for (const payload of [
      null,
      undefined,
      'x',
      [],
      { scheduledAt: 'no-es-fecha' },
    ]) {
      const { body } = renderInAppNotification('TURNO_CANCELADO', payload);
      expect(body).toBe(
        'Un paciente canceló su turno. El horario quedó libre.',
      );
    }
  });

  it('mensaje nuevo (ENG-70): nombra a quien escribió, o queda genérico', () => {
    expect(
      renderInAppNotification('NUEVO_MENSAJE', { from: 'Dra. Laura Gómez' }),
    ).toEqual({
      title: 'Mensaje nuevo',
      body: 'Dra. Laura Gómez te escribió.',
    });
    expect(renderInAppNotification('NUEVO_MENSAJE', { from: '  ' }).body).toBe(
      'Tenés un mensaje sin leer.',
    );
  });

  it('mensaje con archivo (ENG-102): texto por defecto, sin contenido', () => {
    expect(
      renderInAppNotification('NUEVO_MENSAJE', {
        from: 'Julián',
        adjunto: true,
      }).body,
    ).toBe('Julián: 📎 Archivo adjunto');
    expect(
      renderInAppNotification('NUEVO_MENSAJE', { adjunto: true }).body,
    ).toBe('📎 Archivo adjunto');
  });

  it('un tipo desconocido sale con un texto neutro', () => {
    expect(renderInAppNotification('OTRO', {})).toEqual({
      title: 'Aviso',
      body: 'Tenés un aviso nuevo.',
    });
  });
});

describe('avisos al profesional del ciclo del turno (ENG-208)', () => {
  const payload = {
    patient: 'Julián Pérez',
    scheduledAt: '2026-10-23T13:30:00.000Z',
  };

  it('el turno asignado dice quién, cuándo, la modalidad, la duración y el pago', () => {
    expect(
      renderInAppNotification('PAGO_CONFIRMADO', {
        ...payload,
        durationMinutes: 45,
      }),
    ).toEqual({
      title: 'Turno nuevo con Julián Pérez',
      body: 'Reservó y pagó una videoconsulta de 45 minutos para el viernes, 23 de octubre a las 10:30. El pago ya está acreditado.',
    });
  });

  it('el paciente eligió el reembolso de un turno que el profesional canceló', () => {
    expect(
      renderInAppNotification('TURNO_REEMBOLSADO', {
        ...payload,
        cause: 'ELEGIDO',
      }),
    ).toMatchObject({ title: 'Julián Pérez pidió el reembolso' });
  });

  it('venció el plazo del paciente para elegir', () => {
    const { title, body } = renderInAppNotification('TURNO_REEMBOLSADO', {
      ...payload,
      cause: 'VENCIDO',
    });
    expect(title).toBe('Se reembolsó un turno que cancelaste');
    expect(body).toContain('no eligió un horario nuevo a tiempo');
  });

  it('cuenta de MercadoPago revocada o con error (ENG-257)', () => {
    expect(
      renderInAppNotification('CUENTA_MERCADOPAGO', { status: 'REVOCADA' }),
    ).toMatchObject({ title: 'Tu cuenta de MercadoPago se desvinculó' });
    expect(
      renderInAppNotification('CUENTA_MERCADOPAGO', { status: 'ERROR' }).body,
    ).toMatch(/No pudimos renovar/);
  });

  it('test_should_tell_admin_amount_patient_and_reason_given_manual_refund', () => {
    const { title, body } = renderInAppNotification('REEMBOLSO_MANUAL', {
      patient: 'Julián Sosa',
      professional: 'Ana García',
      scheduledAt: '2026-12-09T12:00:00.000Z',
      amount: 30,
      currency: 'ARS',
      motivo: 'El profesional no tiene la cuenta de MercadoPago vinculada.',
    });
    expect(title).toBe('Reembolso para devolver a mano');
    expect(body).toMatch(
      /devolverle \$ 30.* a Julián Sosa \(turno con Ana García del /,
    );
    expect(body).toContain('no tiene la cuenta');
  });

  it('test_should_render_admin_payment_account_notice', () => {
    const revoked = renderInAppNotification('CUENTA_MERCADOPAGO_ADMIN', {
      status: 'REVOCADA',
      professionalId: 'pro-1',
      professional: 'Ana García',
    });
    expect(revoked.title).toBe(
      'La cuenta de MercadoPago de Ana García se desvinculó',
    );
    expect(revoked.body).toContain('no puede cobrar');
    expect(revoked.body).toContain('a mano');
    expect(
      renderInAppNotification('CUENTA_MERCADOPAGO_ADMIN', { status: 'ERROR' })
        .title,
    ).toBe('La cuenta de MercadoPago de un profesional tiene un error');
  });

  it('test_should_not_say_delisted_given_admin_error_notice', () => {
    const { body } = renderInAppNotification('CUENTA_MERCADOPAGO_ADMIN', {
      status: 'ERROR',
      professional: 'Ana García',
    });
    expect(body).not.toMatch(/sale del catálogo/);
    expect(body).toContain('sigue en el catálogo');
    expect(
      renderInAppNotification('CUENTA_MERCADOPAGO_ADMIN', {
        status: 'REVOCADA',
      }).body,
    ).toContain('sale del catálogo');
  });

  it('test_should_render_summary_given_several_accounts_in_admin_notice', () => {
    const { title, body } = renderInAppNotification(
      'CUENTA_MERCADOPAGO_ADMIN',
      {
        accounts: [
          {
            status: 'REVOCADA',
            professionalId: 'p1',
            professional: 'Ana García',
          },
          { status: 'ERROR', professionalId: 'p2', professional: 'Juan Pérez' },
          { status: 'ERROR', professionalId: 'p3', professional: 'Eva Díaz' },
          { status: 'ERROR', professionalId: 'p4', professional: 'Leo Sosa' },
        ],
      },
    );
    expect(title).toBe(
      '4 cuentas de MercadoPago de profesionales dejaron de funcionar',
    );
    expect(body).toContain('Ana García, Juan Pérez, Eva Díaz y 1 más.');
    expect(body).toContain('1 se desvinculó');
    expect(body).toContain('3 tienen un error');
  });

  it('los recordatorios dicen la hora', () => {
    expect(
      renderInAppNotification('RECORDATORIO_1H', {
        professional: 'Ana Pérez',
        scheduledAt: '2026-10-23T13:30:00.000Z',
      }).body,
    ).toBe(
      'En una hora, a las 10:30, tenés videoconsulta con Ana Pérez. Podés entrar unos minutos antes.',
    );
  });
});

describe('aviso al profesional que no se conectó (ENG-237)', () => {
  it('dice qué pasó, qué puede hacer el paciente y que queda registrado', () => {
    const { title, body } = renderInAppNotification('TURNO_NO_REALIZADO', {
      patient: 'Julián Pérez',
      scheduledAt: '2026-10-23T13:30:00.000Z',
      cause: 'AUSENCIA_PROFESIONAL',
    });
    expect(title).toBe('No te conectaste a una consulta');
    expect(body).toContain('No entraste a la consulta con Julián Pérez');
    expect(body).toContain('Queda registrado en tu actividad');
  });
});

describe('aviso de activación del cobro con split (ENG-255)', () => {
  it('test_should_render_split_activation_with_date_in_argentina', () => {
    const { title, body } = renderInAppNotification('ACTIVACION_COBRO_SPLIT', {
      // Medianoche del 15 en Argentina: en UTC ya es el 15 a las 3.
      startsAt: '2027-01-15T03:00:00.000Z',
    });
    expect(title).toBe('Vinculá tu cuenta de MercadoPago');
    expect(body).toMatch(/^Desde el 15 de enero /);
    expect(body).toContain('tu perfil deja de aparecer en el catálogo');
  });

  it('test_should_render_split_activation_without_date_given_missing_payload', () => {
    expect(renderInAppNotification('ACTIVACION_COBRO_SPLIT', {}).body).toMatch(
      /^Pronto /,
    );
  });
});

describe('aviso de resumen con IA listo (ENG-214)', () => {
  it('test_should_render_ready_summary_with_patient_and_date', () => {
    const { title, body } = renderInAppNotification('RESUMEN_IA_LISTO', {
      patient: 'Rosa Paz',
      scheduledAt: '2026-12-10T13:30:00.000Z',
    });
    expect(title).toBe('Resumen listo para revisar');
    expect(body).toMatch(
      /^El resumen de la consulta con Rosa Paz del jueves, 10 de diciembre a las 10:30 está listo\./,
    );
    expect(body).toContain('antes de guardarlo en la historia clínica');
  });

  it('test_should_render_ready_summary_given_missing_payload', () => {
    expect(renderInAppNotification('RESUMEN_IA_LISTO', {}).body).toMatch(
      /^El resumen de la consulta está listo\./,
    );
  });
});

describe('avisos de contracargo (ENG-260)', () => {
  const base = {
    patient: 'Rosa Paz',
    scheduledAt: '2026-12-10T13:30:00.000Z',
    amount: '15000',
    currency: 'ARS',
  };

  it('test_should_say_mp_retains_from_account_given_split_chargeback', () => {
    expect(
      renderInAppNotification('CONTRACARGO', { ...base, model: 'SPLIT' }).body,
    ).toContain('MercadoPago retiene ese monto de tu cuenta');
  });

  it('test_should_not_say_mp_retains_from_account_given_centralized_chargeback', () => {
    const { body } = renderInAppNotification('CONTRACARGO', {
      ...base,
      model: 'CENTRALIZADO',
    });
    expect(body).not.toContain('retiene');
    expect(body).toContain('MercadoPago no toca tu cuenta');
  });

  it('test_should_tell_admin_about_closed_refunds_given_open_refunds', () => {
    const { body } = renderInAppNotification('CONTRACARGO_ADMIN', {
      ...base,
      amount: 15000,
      openRefunds: 1,
      openRefundsAmount: 9000,
      refundInMercadoPago: true,
    });
    expect(body).toContain('Tenía un reembolso abierto ($ 9.000): se cerró');
    expect(body).toContain('no hay que devolverlo a mano');
    expect(body).toContain('revisá que no se acredite');
  });

  it('test_should_tell_admin_to_reclaim_given_refund_returned_manually', () => {
    const { body } = renderInAppNotification('CONTRACARGO_ADMIN', {
      ...base,
      amount: 15000,
      openRefunds: 0,
      openRefundsAmount: 0,
      refundInMercadoPago: false,
      returnedManually: 1,
      returnedManuallyAmount: 9000,
    });
    expect(body).toContain('ya le habíamos devuelto $ 9.000 a mano');
    expect(body).toContain('Reclamale esa devolución al paciente');
    expect(body).not.toContain('reembolso abierto');
  });

  it('test_should_not_mention_refunds_given_no_open_refunds', () => {
    expect(
      renderInAppNotification('CONTRACARGO_ADMIN', { ...base, amount: 15000 })
        .body,
    ).not.toContain('reembolso');
  });
});
