/**
 * Jurisdicción que otorgó la matrícula (ENG-243, ADR-021).
 *
 * El mismo número de matrícula existe en varias provincias y en el registro
 * nacional: sin la jurisdicción no se sabe qué matrícula es, y el REFEPS busca
 * por DNI o por matrícula más provincia. Son Nación y las 24 jurisdicciones.
 *
 * El código se guarda en `professionals.license_jurisdiction`; la migración
 * `20261202120000_eng243_dni_jurisdiccion_profesional` tiene la misma lista en un
 * CHECK. Si se cambia acá, se cambia allá.
 */
export const LICENSE_JURISDICTIONS = {
  NACION: 'Nación',
  CABA: 'Ciudad Autónoma de Buenos Aires',
  BUENOS_AIRES: 'Buenos Aires',
  CATAMARCA: 'Catamarca',
  CHACO: 'Chaco',
  CHUBUT: 'Chubut',
  CORDOBA: 'Córdoba',
  CORRIENTES: 'Corrientes',
  ENTRE_RIOS: 'Entre Ríos',
  FORMOSA: 'Formosa',
  JUJUY: 'Jujuy',
  LA_PAMPA: 'La Pampa',
  LA_RIOJA: 'La Rioja',
  MENDOZA: 'Mendoza',
  MISIONES: 'Misiones',
  NEUQUEN: 'Neuquén',
  RIO_NEGRO: 'Río Negro',
  SALTA: 'Salta',
  SAN_JUAN: 'San Juan',
  SAN_LUIS: 'San Luis',
  SANTA_CRUZ: 'Santa Cruz',
  SANTA_FE: 'Santa Fe',
  SANTIAGO_DEL_ESTERO: 'Santiago del Estero',
  TIERRA_DEL_FUEGO: 'Tierra del Fuego',
  TUCUMAN: 'Tucumán',
} as const;

export type LicenseJurisdiction = keyof typeof LICENSE_JURISDICTIONS;

export const LICENSE_JURISDICTION_CODES = Object.keys(
  LICENSE_JURISDICTIONS,
) as LicenseJurisdiction[];
