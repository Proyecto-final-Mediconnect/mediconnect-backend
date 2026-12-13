import { Matches } from 'class-validator';

/**
 * Confirmar el envío al proveedor. Lleva el SHA-256 del texto tapado que vio el
 * profesional (`textSha256` de la vista): si el texto cambió entre que lo vio y
 * que confirmó, no se manda.
 */
export class ConfirmStudyDraftDto {
  @Matches(/^[0-9a-f]{64}$/, {
    message: 'El texto confirmado no es válido. Actualizá la pantalla.',
  })
  textSha256!: string;
}
