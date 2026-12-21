import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { YYYY_MM_DD } from '../../appointments/dto/availability-query.dto';

export const PROFESSIONAL_STATUSES = [
  'PENDIENTE_VALIDACION_MATRICULA',
  'VALIDADO',
  'RECHAZADO',
  'SUSPENDIDO',
] as const;
export type ProfessionalStatus = (typeof PROFESSIONAL_STATUSES)[number];

/** Profesionales por página en el listado del administrador. */
export const ADMIN_PROFESSIONALS_PAGE_SIZE = 20;

/**
 * Orden del listado (ENG-271): por apellido, o por fecha de alta para ver
 * primero las solicitudes nuevas o las que esperan hace más tiempo.
 */
export const ADMIN_PROFESSIONALS_ORDERS = [
  'apellido',
  'alta-reciente',
  'alta-antigua',
] as const;
export type AdminProfessionalsOrder =
  (typeof ADMIN_PROFESSIONALS_ORDERS)[number];

/**
 * `GET /admin/professionals?status=&q=&page=&desde=&hasta=&orden=` (ENG-241,
 * ENG-271). `desde` y `hasta` son días de Argentina, los dos incluidos.
 */
export class ListProfessionalsAdminQueryDto {
  @IsOptional()
  @IsIn(PROFESSIONAL_STATUSES, { message: 'Ese estado no existe.' })
  status?: ProfessionalStatus;

  /** Busca por nombre, apellido o matrícula. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(100, { message: 'La búsqueda es demasiado larga.' })
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página tiene que ser un número.' })
  @Min(1, { message: 'La página empieza en 1.' })
  page?: number;

  @IsOptional()
  @Matches(YYYY_MM_DD, { message: 'La fecha desde tiene que ser AAAA-MM-DD.' })
  desde?: string;

  @IsOptional()
  @Matches(YYYY_MM_DD, { message: 'La fecha hasta tiene que ser AAAA-MM-DD.' })
  hasta?: string;

  @IsOptional()
  @IsIn(ADMIN_PROFESSIONALS_ORDERS, { message: 'Ese orden no existe.' })
  orden?: AdminProfessionalsOrder;
}
