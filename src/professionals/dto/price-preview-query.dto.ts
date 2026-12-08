import { Type } from 'class-transformer';
import { IsNumber, Max, Min } from 'class-validator';

/** `GET /professionals/me/price-preview?price=18000` (ENG-212). Mismos límites que el perfil. */
export class PricePreviewQueryDto {
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El precio debe ser un número con hasta 2 decimales' },
  )
  @Min(0, { message: 'El precio no puede ser negativo' })
  @Max(99_999_999, { message: 'El precio supera el máximo permitido' })
  price!: number;
}
