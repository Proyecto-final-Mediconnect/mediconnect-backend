import { Module } from '@nestjs/common';
import { CommissionService } from './commission.service';

/** ENG-210 — Comisión de la plataforma (ADR-019). */
@Module({ providers: [CommissionService], exports: [CommissionService] })
export class CommissionModule {}
