/**
 * ENG-283 — Datos de la presentación técnica.
 *
 * Carga turnos, cobros, comisiones, reembolsos, reseñas e historia clínica
 * sintéticos para mostrar la app. El plan (qué se carga) está en
 * `src/demo-seed/presentation-plan.ts`, con sus tests; acá solo se escribe.
 *
 * ---------------------------------------------------------------------------
 * Cómo correrlo
 * ---------------------------------------------------------------------------
 *   1. Dry run: no escribe nada. Muestra a qué base apunta y qué haría.
 *        node --env-file=.env --import tsx prisma/seed-presentacion.ts
 *   2. Aplicar, confirmando el host que mostró el dry run:
 *        DEMO_SEED_HOST=<host> node --env-file=.env --import tsx prisma/seed-presentacion.ts --apply
 *
 * Necesita DATABASE_URL y DATA_ENCRYPTION_KEYS (las mismas del backend). Si la
 * cuenta del paciente de la demo todavía no existe, también SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY y DEMO_SEED_PASSWORD para crearla. La contraseña
 * no se versiona (Sprint 0 §3.4.11): va por el grupo.
 *
 * ---------------------------------------------------------------------------
 * Qué toca y qué no
 * ---------------------------------------------------------------------------
 * - Escribe solo filas con id del plan (`planId`). Nunca borra un pago con id
 *   de MercadoPago ni nada que no haya creado este script: los cobros reales
 *   de Ana ($1, $10, $100) quedan donde están.
 * - No cambia el precio de nadie: Ana cobra barato para pagar en vivo.
 * - Rehace la agenda de Ana (los siete días, 09–13 y 14–22) y borra sus
 *   bloqueos futuros: los que tiene son de pruebas (domingo hasta 23:45, un
 *   bloqueo "personal" de 20 a 23).
 * - La historia clínica se sella y se cifra como en la app (ENG-45, ENG-216)
 *   y no se puede borrar: se escribe una sola vez. Los turnos que tienen HC no
 *   se mueven en corridas siguientes.
 * - Un horario ocupado por un turno ajeno se saltea, y se avisa.
 *
 * Se puede correr las veces que haga falta: rehace lo suyo con fechas de hoy.
 */

import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Prisma } from '../generated/prisma/client';
import {
  CLINICAL_ENTRY_RESOURCE_TYPE,
  toClinicalImpression,
} from '../src/clinical-records/clinical-entry.fhir';
import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import { clinicalContentAt } from '../src/common/crypto/data-encryption';
import { appendEntry, GENESIS_HASH } from '../src/common/hash-chain/hash-chain';
import {
  buildPresentationPlan,
  checkPlan,
  DEMO_PATIENT,
  isSyntheticEmail,
  OTHER_PATIENTS,
  planId,
  PROFESSIONALS,
  type PatientKey,
  type PlannedAppointment,
  type ProfessionalKey,
} from '../src/demo-seed/presentation-plan';
import { PrismaService } from '../src/prisma/prisma.service';

const APPLY = process.argv.includes('--apply');
const prisma = new PrismaService();

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Falta la variable de entorno ${name}.`);
  return value;
}

/** El host de la base, sin usuario ni contraseña. */
function databaseHost(): string {
  const url = new URL(requireEnv('DATABASE_URL'));
  return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
}

const horaSql = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);

function supabaseAdmin() {
  return createClient(
    requireEnv('SUPABASE_URL'),
    requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    {
      auth: { autoRefreshToken: false, persistSession: false },
    },
  );
}

/**
 * Las cuentas se buscan en `profiles` (las crea el trigger `handle_new_user`
 * al dar de alta en Supabase Auth): leer la base no toca Auth, y el dry run
 * no hace ninguna llamada afuera.
 */
async function accountIndex(emails: string[]): Promise<Map<string, string>> {
  const rows = await prisma.profile.findMany({
    where: { email: { in: emails }, deleted_at: null },
    select: { id: true, email: true },
  });
  return new Map(rows.map((r) => [r.email.toLowerCase(), r.id]));
}

async function main(): Promise<number> {
  const host = databaseHost();
  console.log(`Base: ${host}`);
  console.log(APPLY ? 'Modo: APLICAR' : 'Modo: dry run (no escribe nada)');
  if (APPLY && process.env.DEMO_SEED_HOST !== host) {
    console.error(
      `MAL Para escribir, confirmá la base con DEMO_SEED_HOST=${host}. Es la protección para no cargar datos de demo en la base equivocada.`,
    );
    return 1;
  }

  const cipher = ClinicalDataCipher.fromEnv(prisma);
  if (!cipher.enabled && process.env.DEMO_SEED_ALLOW_PLAINTEXT !== '1') {
    console.error(
      'MAL Falta DATA_ENCRYPTION_KEYS: la HC quedaría en claro y la app no la leería cifrada. Solo para una base local sin cifrado: DEMO_SEED_ALLOW_PLAINTEXT=1.',
    );
    return 1;
  }

  // --- Cuentas -------------------------------------------------------------
  const index = await accountIndex([
    DEMO_PATIENT.email,
    ...Object.values(PROFESSIONALS),
    ...Object.values(OTHER_PATIENTS),
  ]);
  const profileOf = new Map<string, string>();

  for (const [key, email] of Object.entries(PROFESSIONALS)) {
    const id = index.get(email);
    if (!id) throw new Error(`No existe la cuenta de ${key} (${email}).`);
    profileOf.set(key, id);
  }
  for (const [key, email] of Object.entries(OTHER_PATIENTS)) {
    const id = index.get(email);
    if (!id) throw new Error(`No existe la cuenta de ${key} (${email}).`);
    profileOf.set(key, id);
  }

  let found = index.get(DEMO_PATIENT.email);
  if (!found) {
    console.log(`→ Hay que crear la cuenta ${DEMO_PATIENT.email}.`);
    if (APPLY) {
      if (!isSyntheticEmail(DEMO_PATIENT.email))
        throw new Error('Cuenta no permitida.');
      const { data, error } = await supabaseAdmin().auth.admin.createUser({
        email: DEMO_PATIENT.email,
        password: requireEnv('DEMO_SEED_PASSWORD'),
        email_confirm: true,
        user_metadata: {
          role: 'PACIENTE',
          first_name: DEMO_PATIENT.firstName,
          last_name: DEMO_PATIENT.lastName,
        },
      });
      if (error)
        throw new Error(`No se pudo crear la cuenta: ${error.message}`);
      found = data.user.id;
    } else {
      found = planId('cuenta-pendiente');
    }
  }
  const tomas: string = found;
  profileOf.set(DEMO_PATIENT.key, tomas);

  // --- Plan ------------------------------------------------------------------
  const pros = await prisma.professional.findMany({
    where: {
      profile_id: {
        in: Object.keys(PROFESSIONALS).map((k) => profileOf.get(k)!),
      },
    },
    select: { profile_id: true, consultation_price: true },
  });
  const prices = {} as Record<ProfessionalKey, number>;
  for (const key of Object.keys(PROFESSIONALS) as ProfessionalKey[]) {
    const row = pros.find((p) => p.profile_id === profileOf.get(key));
    if (!row?.consultation_price)
      throw new Error(`${key} no tiene precio de consulta.`);
    prices[key] = row.consultation_price.toNumber();
  }
  const settings = await prisma.platformSettings.findUnique({
    where: { id: 1 },
  });
  const now = new Date();
  const plan = buildPresentationPlan({
    now,
    prices,
    commission: {
      firstPercent: settings?.commission_first_percent.toNumber() ?? 10,
      followUpPercent: settings?.commission_followup_percent.toNumber() ?? 5,
    },
  });
  const problems = checkPlan(plan, now);
  if (problems.length > 0) {
    for (const p of problems) console.error(`MAL ${p}`);
    return 1;
  }

  const pid = (k: PatientKey | ProfessionalKey) => profileOf.get(k)!;
  const planIds = plan.appointments.map((a) => a.id);

  // Turnos de otros en el mismo horario: se saltean en vez de pisar nada.
  const taken = await prisma.appointment.findMany({
    where: {
      id: { notIn: planIds },
      OR: plan.appointments.map((a) => ({
        professional_id: pid(a.professional),
        scheduled_at: a.scheduledAt,
      })),
    },
    select: { professional_id: true, scheduled_at: true },
  });
  const isTaken = (a: PlannedAppointment) =>
    taken.some(
      (t) =>
        t.professional_id === pid(a.professional) &&
        t.scheduled_at.getTime() === a.scheduledAt.getTime(),
    );
  const appointments = plan.appointments.filter((a) => {
    if (!isTaken(a)) return true;
    console.warn(`AVISO ${a.key}: el horario ya está ocupado, se saltea.`);
    return false;
  });
  const kept = new Set(appointments.map((a) => a.id));

  // Los turnos del plan que ya tienen HC no se mueven ni se borran.
  const existing = await prisma.appointment.findMany({
    where: { id: { in: planIds } },
    select: {
      id: true,
      payment: { select: { id: true } },
      consultation: {
        select: {
          id: true,
          clinical_record_entries: { select: { id: true }, take: 1 },
        },
      },
    },
  });
  const sealed = new Set(
    existing
      .filter((a) => (a.consultation?.clinical_record_entries.length ?? 0) > 0)
      .map((a) => a.id),
  );
  const removable = existing.filter((a) => !sealed.has(a.id));
  const tomasEntries =
    APPLY || index.has(DEMO_PATIENT.email)
      ? await prisma.clinicalRecordEntry.count({ where: { patient_id: tomas } })
      : 0;

  console.log(
    `→ Turnos: ${appointments.length} (${appointments.filter((a) => a.professional === 'ana' && a.scheduledAt > now).length} próximos de Ana)`,
  );
  console.log(
    `→ Cobros: ${plan.payments.filter((p) => kept.has(p.appointmentId)).length}, reembolsos: ${plan.refunds.length}, reseñas: ${plan.reviews.length}`,
  );
  console.log(
    `→ De corridas anteriores: ${removable.length} turnos se rehacen, ${sealed.size} con HC quedan.`,
  );
  console.log(
    tomasEntries > 0
      ? `→ HC de ${DEMO_PATIENT.firstName}: ya tiene ${tomasEntries} entradas, no se agregan.`
      : `→ HC de ${DEMO_PATIENT.firstName}: ${plan.entries.length} entradas nuevas.`,
  );
  console.log(
    '→ Agenda de Ana: siete días, 09–13 y 14–22, sin bloqueos futuros.',
  );

  if (!APPLY) {
    console.log(
      '\nDry run: no se escribió nada. Para aplicar, agregá --apply y DEMO_SEED_HOST.',
    );
    return 0;
  }

  // --- Limpieza de lo propio ---------------------------------------------------
  const removableIds = removable.map((a) => a.id);
  const removablePayments = removable.flatMap((a) =>
    a.payment ? [a.payment.id] : [],
  );
  const removableConsultations = removable.flatMap((a) =>
    a.consultation ? [a.consultation.id] : [],
  );
  await prisma.$transaction([
    prisma.review.deleteMany({ where: { appointment_id: { in: planIds } } }),
    prisma.refund.deleteMany({
      where: { payment_id: { in: plan.payments.map((p) => p.id) } },
    }),
    prisma.paymentReconciliationIssue.deleteMany({
      where: { payment_id: { in: removablePayments } },
    }),
    prisma.payment.deleteMany({
      where: { id: { in: removablePayments }, mercadopago_payment_id: null },
    }),
    prisma.notification.deleteMany({
      where: { appointment_id: { in: removableIds } },
    }),
    prisma.consultation.deleteMany({
      where: { id: { in: removableConsultations } },
    }),
    prisma.appointment.deleteMany({ where: { id: { in: removableIds } } }),
  ]);

  // --- Paciente de la demo -----------------------------------------------------
  const ficha = {
    first_name: DEMO_PATIENT.firstName,
    last_name: DEMO_PATIENT.lastName,
    birth_date: new Date(DEMO_PATIENT.birthDate),
    dni: DEMO_PATIENT.dni,
    phone: DEMO_PATIENT.phone,
    address: DEMO_PATIENT.address,
  };
  await prisma.patient.upsert({
    where: { profile_id: tomas },
    update: ficha,
    create: { profile_id: tomas, ...ficha },
  });

  // --- Agenda de Ana ---------------------------------------------------------
  const ana = pid('ana');
  await prisma.$transaction([
    prisma.scheduleRule.deleteMany({ where: { professional_id: ana } }),
    prisma.scheduleBlock.deleteMany({
      where: {
        professional_id: ana,
        block_date: { gte: new Date(now.toISOString().slice(0, 10)) },
      },
    }),
    prisma.scheduleRule.createMany({
      data: Array.from({ length: 7 }, (_, weekday) =>
        [
          ['09:00', '13:00'],
          ['14:00', '22:00'],
        ].map(([start, end]) => ({
          id: randomUUID(),
          professional_id: ana,
          weekday,
          start_time: horaSql(start),
          end_time: horaSql(end),
          slot_duration_minutes: 30,
        })),
      ).flat(),
    }),
  ]);

  // --- Turnos, consultas, cobros, reembolsos y reseñas -----------------------
  const policy = {
    policy_hours_full_refund: 24,
    policy_hours_partial_refund: 6,
    policy_partial_refund_percent: 50,
  };
  for (const a of appointments) {
    if (sealed.has(a.id)) continue;
    await prisma.appointment.create({
      data: {
        id: a.id,
        patient_id: pid(a.patient),
        professional_id: pid(a.professional),
        scheduled_at: a.scheduledAt,
        duration_minutes: 30,
        price: a.price,
        status: a.status,
        commission_percent: a.commissionPercent,
        is_first_consultation: a.isFirstConsultation,
        cancelled_by: a.cancelledBy ?? null,
        cancelled_at: a.cancelledAt ?? null,
        cancellation_reason: a.cancellationReason ?? null,
        created_at: new Date(
          Math.min(a.scheduledAt.getTime() - 7 * 86_400_000, now.getTime()),
        ),
        ...policy,
      },
    });
    if (a.status === 'COMPLETADO') {
      await prisma.consultation.create({
        data: {
          id: planId(`consulta:${a.key}`),
          appointment_id: a.id,
          started_at: a.scheduledAt,
          ended_at: new Date(a.scheduledAt.getTime() + 27 * 60_000),
          patient_joined_at: a.scheduledAt,
          professional_joined_at: a.scheduledAt,
        },
      });
    }
  }

  for (const p of plan.payments.filter((x) => kept.has(x.appointmentId))) {
    const data = {
      appointment_id: p.appointmentId,
      amount: p.amount,
      currency: 'ARS',
      method: 'account_money',
      status: p.status,
      confirmed_at: p.confirmedAt,
      created_at: p.confirmedAt,
      model: 'SPLIT' as const,
      commission_percent: p.commissionPercent,
      commission_amount: p.commission,
      marketplace_fee: p.commission,
      mercadopago_fee: p.mercadopagoFee,
      net_amount: p.net,
      money_release_date: p.releaseAt,
      // Sin id de MercadoPago a propósito: ver el plan.
      mercadopago_payment_id: null,
      mercadopago_preference_id: null,
    };
    await prisma.payment.upsert({
      where: { id: p.id },
      update: data,
      create: { id: p.id, ...data },
    });
  }

  for (const r of plan.refunds) {
    if (
      !plan.payments.some(
        (p) => p.id === r.paymentId && kept.has(p.appointmentId),
      )
    )
      continue;
    await prisma.refund.create({
      data: {
        id: r.id,
        payment_id: r.paymentId,
        amount: r.amount,
        status: 'PROCESADO',
        reason: r.reason,
        processed_at: r.processedAt,
        created_at: r.processedAt,
        attempts: 1,
        last_attempt_at: r.processedAt,
      },
    });
  }

  for (const r of plan.reviews.filter((x) => kept.has(x.appointmentId))) {
    await prisma.review.create({
      data: {
        id: r.id,
        appointment_id: r.appointmentId,
        patient_id: pid(r.patient),
        professional_id: pid(r.professional),
        rating: r.rating,
        comment: r.comment,
        status: 'APROBADA',
        created_at: r.createdAt,
      },
    });
  }

  // --- Historia clínica (una sola vez) ---------------------------------------
  if (tomasEntries === 0) {
    let previous = GENESIS_HASH;
    let sequence = 0;
    for (const e of plan.entries) {
      const a = appointments.find((x) => x.key === e.appointmentKey);
      if (!a) continue;
      const createdAt = new Date(a.scheduledAt.getTime() + 28 * 60_000);
      const professionalId = pid(e.professional);
      const content = toClinicalImpression(
        {
          entryType: e.entryType,
          reason: e.reason,
          findings: e.findings,
          diagnosis: e.diagnosis,
          plan: e.plan,
        } as never,
        { patientId: tomas, professionalId },
        createdAt,
      );
      const id = randomUUID();
      sequence += 1;
      const consultationId = planId(`consulta:${a.key}`);
      const seal = appendEntry(
        {
          patientId: tomas,
          professionalId,
          sequenceNumber: sequence,
          entryType: e.entryType,
          fhirResourceType: CLINICAL_ENTRY_RESOURCE_TYPE,
          content,
          consultationId,
          correctsEntryId: null,
          createdAt,
        },
        previous,
      );
      const stored = await cipher.sealJson(
        tomas,
        clinicalContentAt(id),
        content,
      );
      await prisma.clinicalRecordEntry.create({
        data: {
          id,
          patient_id: tomas,
          professional_id: professionalId,
          consultation_id: consultationId,
          corrects_entry_id: null,
          entry_type: e.entryType,
          fhir_resource_type: CLINICAL_ENTRY_RESOURCE_TYPE,
          content: stored as Prisma.InputJsonValue,
          sequence_number: BigInt(sequence),
          content_hash: seal.contentHash,
          previous_hash: seal.previousHash,
          created_at: seal.createdAt,
        },
      });
      previous = seal.contentHash;
    }
    if (sequence > 0) {
      await prisma.chainHeadSnapshot.upsert({
        where: { patient_id: tomas },
        update: {
          head_hash: previous,
          sequence_number: BigInt(sequence),
          updated_at: new Date(),
        },
        create: {
          patient_id: tomas,
          head_hash: previous,
          sequence_number: BigInt(sequence),
        },
      });
    }
  }

  // --- Verificación ------------------------------------------------------------
  const upcoming = await prisma.appointment.count({
    where: {
      professional_id: ana,
      status: 'CONFIRMADO',
      scheduled_at: { gt: now },
    },
  });
  const written = await prisma.appointment.count({
    where: { id: { in: planIds } },
  });
  console.log(
    `\nOK ${written} turnos del plan en la base; Ana tiene ${upcoming} turnos próximos.`,
  );
  if (upcoming <= 5) {
    console.error('MAL Ana quedó con cinco turnos próximos o menos.');
    return 1;
  }
  console.log('Después: `pnpm verify:integrity` tiene que dar OK.');
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
