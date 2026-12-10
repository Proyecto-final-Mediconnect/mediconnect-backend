import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LicenseCheckService } from './license-check.service';
import { LicenseRecheckService } from './license-recheck.service';
import {
  LicenseRegistry,
  UnavailableLicenseRegistry,
} from './license-registry';
import { RefepsLicenseRegistry } from './refeps-license-registry';

/**
 * Consulta de matrículas (ENG-244). Módulo aparte para que lo usen el registro
 * (`AuthModule`) y la cola del administrador (`AdminModule`) sin un ciclo.
 *
 * Con `SISA_USER` y `SISA_PASSWORD`, el REFEPS; sin ellas, "no disponible" y
 * todo sigue como antes.
 */
@Module({
  providers: [
    {
      provide: LicenseRegistry,
      inject: [ConfigService],
      useFactory: (config: ConfigService): LicenseRegistry => {
        const user = config.get<string>('SISA_USER');
        const password = config.get<string>('SISA_PASSWORD');
        return user && password
          ? new RefepsLicenseRegistry(user, password)
          : new UnavailableLicenseRegistry();
      },
    },
    LicenseCheckService,
    LicenseRecheckService,
  ],
  exports: [LicenseCheckService, LicenseRecheckService],
})
export class LicenseRegistryModule {}
