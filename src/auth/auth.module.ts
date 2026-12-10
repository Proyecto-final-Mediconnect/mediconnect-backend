import { Module } from '@nestjs/common';
import { LicenseRegistryModule } from '../admin/license-registry/license-registry.module';
import { AuthMobileController } from './auth-mobile.controller';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { MfaController } from './mfa.controller';
import { MfaService } from './mfa.service';

@Module({
  // ENG-244: al registrarse un profesional se consulta su matrícula.
  imports: [LicenseRegistryModule],
  controllers: [AuthController, AuthMobileController, MfaController],
  providers: [AuthService, JwtAuthGuard, RolesGuard, MfaService],
  exports: [JwtAuthGuard, RolesGuard],
})
export class AuthModule {}
