import { IsIn, IsOptional } from 'class-validator';
import { CHECKOUT_ORIGINS, type CheckoutOrigin } from './create-checkout.dto';

/**
 * Cuerpo de `POST /professionals/me/payment-account/link` (ENG-209). Define
 * adónde vuelve el navegador después de autorizar en MercadoPago.
 */
export class StartPaymentAccountLinkDto {
  @IsOptional()
  @IsIn(CHECKOUT_ORIGINS, { message: "El origen tiene que ser 'web' o 'app'." })
  origen?: CheckoutOrigin;
}
