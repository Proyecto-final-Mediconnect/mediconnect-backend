import { ServiceUnavailableException } from '@nestjs/common';
import {
  type Keyring,
  DecryptionError,
  deriveKey,
  open,
  parseKeyring,
  seal,
} from '../common/crypto/data-encryption';

/**
 * ENG-209 — Cifra los tokens OAuth de MercadoPago de cada profesional
 * (ADR-019, punto 3; esquema de claves de ADR-020).
 *
 * Usa la misma clave maestra que el contenido clínico (`DATA_ENCRYPTION_KEYS`),
 * pero nunca directo: deriva una subclave con HKDF para este uso. Cada valor
 * lleva como AAD el profesional y el campo, así que un token copiado a otra fila
 * o a otro campo no se descifra. El formato es `<kid>.<nonce>.<etiqueta>.<texto>`:
 * con el `kid` se puede rotar la clave maestra sin perder los tokens viejos.
 *
 * Sin `DATA_ENCRYPTION_KEYS` no se guarda nada: un token de cobro en claro en
 * la base no es aceptable, así que la vinculación contesta 503.
 */
export type TokenField = 'access_token' | 'refresh_token' | 'oauth_verifier';

const PURPOSE = 'mercadopago-oauth';

export class MercadoPagoTokenCipher {
  constructor(private readonly keyring: Keyring | null) {}

  static fromEnv(env = process.env): MercadoPagoTokenCipher {
    return new MercadoPagoTokenCipher(parseKeyring(env.DATA_ENCRYPTION_KEYS));
  }

  get enabled(): boolean {
    return this.keyring !== null;
  }

  encrypt(professionalId: string, field: TokenField, value: string): string {
    if (!this.keyring) {
      throw new ServiceUnavailableException(
        'La vinculación con MercadoPago no está disponible en este entorno (falta la clave de cifrado).',
      );
    }
    const kid = this.keyring.activeKid;
    const key = deriveKey(this.keyring.keys.get(kid)!, PURPOSE);
    return `${kid}.${seal(key, Buffer.from(value, 'utf8'), aad(professionalId, field, kid))}`;
  }

  decrypt(professionalId: string, field: TokenField, stored: string): string {
    const separator = stored.indexOf('.');
    const kid = stored.slice(0, separator);
    const kek = separator > 0 ? this.keyring?.keys.get(kid) : undefined;
    if (!kek) {
      throw new DecryptionError(
        'El token está cifrado con una clave que este proceso no tiene.',
      );
    }
    return open(
      deriveKey(kek, PURPOSE),
      stored.slice(separator + 1),
      aad(professionalId, field, kid),
    ).toString('utf8');
  }
}

function aad(professionalId: string, field: TokenField, kid: string): string {
  return `mediconnect:mp-oauth:${professionalId.toLowerCase()}:${field}:${kid}`;
}
