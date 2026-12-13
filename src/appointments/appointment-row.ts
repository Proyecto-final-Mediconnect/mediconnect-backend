import type { Tables } from '../supabase/database.types';

/**
 * Fila de `appointments` que leen el cierre del turno (ENG-189) y la
 * videoconsulta (ENG-56). Un solo lugar para que las dos lecturas no diverjan.
 */
export type AppointmentRow = Pick<
  Tables<'appointments'>,
  | 'id'
  | 'patient_id'
  | 'professional_id'
  | 'scheduled_at'
  | 'duration_minutes'
  | 'status'
  | 'created_at'
>;

export const APPOINTMENT_SELECT =
  'id, patient_id, professional_id, scheduled_at, duration_minutes, status, created_at';
