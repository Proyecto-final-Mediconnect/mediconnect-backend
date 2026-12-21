import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class ReviewPageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;
}

const FECHA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const RECEIVED_REVIEW_ORDERS = [
  'recientes',
  'antiguas',
  'mejor',
  'peor',
] as const;
export type ReceivedReviewOrder = (typeof RECEIVED_REVIEW_ORDERS)[number];

/**
 * Filtros de "Mis reseñas" del profesional (ENG-294): rango de fechas en días
 * de Argentina, calificación exacta, solo las que no respondió y el orden.
 */
export class ReceivedReviewsQueryDto extends ReviewPageQueryDto {
  @IsOptional()
  @Matches(FECHA, { message: 'from debe tener el formato YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(FECHA, { message: 'to debe tener el formato YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'rating debe ser un entero' })
  @Min(1, { message: 'rating va de 1 a 5' })
  @Max(5, { message: 'rating va de 1 a 5' })
  rating?: number;

  /** `?sinResponder=true`: solo las reseñas que todavía no respondió. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean({ message: 'sinResponder debe ser true o false' })
  sinResponder?: boolean;

  @IsOptional()
  @IsIn(RECEIVED_REVIEW_ORDERS, {
    message: `orden debe ser uno de: ${RECEIVED_REVIEW_ORDERS.join(', ')}`,
  })
  orden: ReceivedReviewOrder = 'recientes';
}
