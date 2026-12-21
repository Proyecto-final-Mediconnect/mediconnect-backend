import { Controller, Get, Param } from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { PublicProfessionalsService } from './public-professionals.service';
import { SkipLegal } from '../legal/skip-legal.decorator';

/**
 * Perfil público de un profesional (ENG-50). SIN `JwtAuthGuard` a propósito:
 * verlo no requiere autenticación. El service expone solo profesionales
 * VALIDADO y un subconjunto acotado de campos.
 *
 * Comparte prefijo `professionals` con `ProfessionalsController` (rutas `/me`,
 * protegidas). Ese controller se registra primero en el módulo, así que
 * `GET /professionals/me` resuelve a la ruta estática antes que a `:id`; además
 * `ParseUuidPipe` haría 400 si algo no-UUID llegara hasta acá.
 */
// Pública: sin usuario no hay consentimiento que exigir (ENG-140).
@SkipLegal()
@Controller('professionals')
export class PublicProfessionalsController {
  constructor(
    private readonly publicProfessionals: PublicProfessionalsService,
  ) {}

  @Get(':id')
  getPublicProfile(@Param('id', ParseUuidPipe) id: string) {
    return this.publicProfessionals.getPublicProfile(id);
  }
}
