import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';

/**
 * Si este entorno graba consultas. Hacen falta las dos cosas: el interruptor y
 * el cifrado, porque el audio nunca se guarda en claro (ADR-020, punto 2). Ante
 * cualquier otro valor, no se graba.
 */
@Injectable()
export class RecordingAvailability {
  constructor(
    private readonly config: ConfigService,
    private readonly cipher: ClinicalDataCipher,
  ) {}

  get available(): boolean {
    return (
      this.config.get<string>('CONSULTATION_RECORDING_ENABLED') === 'true' &&
      this.cipher.enabled
    );
  }
}
