import { Module } from '@nestjs/common';
import { CommissionModule } from '../commission/commission.module';
import { PublicConfigController } from './public-config.controller';

/** ENG-229 — `GET /config`. */
@Module({
  imports: [CommissionModule],
  controllers: [PublicConfigController],
})
export class PublicConfigModule {}
