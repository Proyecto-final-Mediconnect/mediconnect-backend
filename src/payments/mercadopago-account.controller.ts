import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import { StartPaymentAccountLinkDto } from './dto/start-payment-account-link.dto';
import { MercadoPagoAccountService } from './mercadopago-account.service';

/**
 * ENG-209 — Cuenta de cobro del profesional (ADR-019, punto 3). Solo la propia:
 * el id sale del JWT, y un paciente recibe 403.
 */
@Controller('professionals/me/payment-account')
@UseGuards(JwtAuthGuard)
export class PaymentAccountController {
  constructor(private readonly accounts: MercadoPagoAccountService) {}

  @Get()
  get(@Req() req: Request) {
    return this.accounts.getStatus(requireAuth(req).userId);
  }

  /** Devuelve la URL de MercadoPago donde el profesional autoriza a la plataforma. */
  @Post('link')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  startLink(@Req() req: Request, @Body() dto: StartPaymentAccountLinkDto) {
    return this.accounts.startLink(requireAuth(req).userId, dto.origen);
  }

  @Delete()
  unlink(@Req() req: Request) {
    return this.accounts.unlink(requireAuth(req).userId);
  }
}

/**
 * La vuelta de MercadoPago después de autorizar. Pública: la registra la app de
 * la plataforma como Redirect URL (`MERCADOPAGO_OAUTH_REDIRECT_URI`) y quien
 * llega es el navegador del profesional, sin el JWT. Lo que lo identifica es el
 * `state` de un solo uso.
 */
@Controller('payments/mercadopago/oauth')
export class MercadoPagoOAuthCallbackController {
  constructor(private readonly accounts: MercadoPagoAccountService) {}

  @Get('callback')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.accounts.completeLink({ code, state, error });
    res.redirect(HttpStatus.FOUND, target);
  }
}
