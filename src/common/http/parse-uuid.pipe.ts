import {
  BadRequestException,
  Injectable,
  Optional,
  ParseUUIDPipe,
  type ParseUUIDPipeOptions,
} from '@nestjs/common';

/** Lo que ve el usuario cuando el id de la URL no es un UUID (ENG-296). */
export const INVALID_ID_MESSAGE =
  'El enlace no es válido: revisá la dirección.';

/**
 * `ParseUUIDPipe` con el error en español (ENG-296).
 *
 * El de NestJS responde «Validation failed (uuid v4 is expected)», y la web lo
 * muestra tal cual. Este hace la misma validación (acepta mayúsculas, como el
 * original) y solo cambia el mensaje. Se usa igual: como clase o con `new`.
 */
@Injectable()
export class ParseUuidPipe extends ParseUUIDPipe {
  constructor(@Optional() options: ParseUUIDPipeOptions = {}) {
    super({
      exceptionFactory: () => new BadRequestException(INVALID_ID_MESSAGE),
      ...options,
    });
  }
}
