import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { ReviewsService, type RatingSummary } from '../reviews/reviews.service';
import type {
  CatalogOrder,
  ListProfessionalsQueryDto,
} from './dto/list-professionals-query.dto';
import { withoutOverdueDebt } from '../professional-debts/debt-rules';
import { withPaymentAccount } from '../payments/split-rules';

/** Especialidad tal como se expone en el catálogo público. */
export type SpecialtyView = {
  id: string;
  name: string;
};

/** Tarjeta del listado (ENG-49): foto, nombre, especialidad principal, precio. */
export type ProfessionalCardView = {
  id: string;
  firstName: string;
  lastName: string;
  photoUrl: string | null;
  /**
   * El modelo no marca una especialidad como principal (N:M sin flag): se
   * toma la primera alfabéticamente, que es también el orden en que se
   * devuelve `specialties`. Es estable entre requests.
   */
  primarySpecialty: SpecialtyView | null;
  specialties: SpecialtyView[];
  /** `null` si el profesional todavía no cargó su precio de consulta. */
  price: number | null;
  currency: string;
  /** Promedio y cantidad de reseñas aprobadas (ENG-82); `null` si no tiene. */
  rating: RatingSummary | null;
};

export type PaginationMeta = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
};

export type ProfessionalListView = {
  data: ProfessionalCardView[];
  meta: PaginationMeta;
};

/**
 * Solo los profesionales con la matrícula validada son públicos. Es el
 * "cuenta verificada" del criterio de aceptación de ENG-49 y el único filtro
 * que NO puede venir del cliente.
 */
const PUBLIC_STATUS = 'VALIDADO' as const;

/** Campos que viajan al catálogo público. Evita traer `license_number`,
 *  `mercadopago_account_id` y demás datos internos por accidente. */
const CARD_SELECT = {
  profile_id: true,
  first_name: true,
  last_name: true,
  photo_url: true,
  consultation_price: true,
  currency: true,
  specialties: {
    select: { specialty: { select: { id: true, name: true } } },
    orderBy: { specialty: { name: 'asc' } },
  },
} satisfies Prisma.ProfessionalSelect;

type ProfessionalRow = Prisma.ProfessionalGetPayload<{
  select: typeof CARD_SELECT;
}>;

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reviews: ReviewsService,
  ) {}

  /**
   * Los profesionales cuyo nombre, apellido o alguna especialidad contienen
   * TODAS las palabras del texto, en cualquier orden, sin tildes ni mayúsculas
   * ("Olivares Martín" encuentra a "Martín Olivares"). Va por SQL porque Prisma
   * no compara sin tildes, y con `translate()` en vez de `unaccent` para no
   * sumar una extensión. El texto viaja como parámetro, nunca concatenado.
   */
  private async idsMatching(search: string): Promise<string[]> {
    const condiciones = normalizeSearch(search)
      .split(/\s+/)
      .filter(Boolean)
      .map(
        (palabra) => Prisma.sql`translate(
          lower(p.first_name || ' ' || p.last_name || ' ' || coalesce(s.name, '')),
          ${CON_TILDE},
          ${SIN_TILDE}
        ) like ${`%${escapeLike(palabra)}%`}`,
      );
    // Un texto de solo diacríticos queda vacío al normalizar: no matchea nada.
    if (condiciones.length === 0) return [];
    const rows = await this.prisma.$queryRaw<{ profile_id: string }[]>(
      Prisma.sql`
      select distinct p.profile_id
      from professionals p
      left join professional_specialties ps on ps.professional_id = p.profile_id
      left join specialties s on s.id = ps.specialty_id
      where ${Prisma.join(condiciones, ' and ')}
    `,
    );
    return rows.map((r) => r.profile_id);
  }

  async listProfessionals(
    query: ListProfessionalsQueryDto,
  ): Promise<ProfessionalListView> {
    const { page, limit } = query;
    const where = buildWhere(query, new Date());

    if (query.search) {
      const ids = await this.idsMatching(query.search);
      // Sin coincidencias, `in: []` deja la página vacía con total 0: es la
      // respuesta correcta, no "sin filtro".
      where.profile_id = { in: ids };
    }

    if (query.orden === 'calificacion') {
      return this.listByRating(where, page, limit);
    }

    // Página, total y calificaciones en paralelo y no en una transacción: desde
    // Render cada ida y vuelta a la base cuesta ~180 ms, y la transacción las
    // encadenaba (BEGIN, página, total, COMMIT y después las reseñas: ~1,5 s).
    // Que `total` y la página salgan de snapshots distintos solo importa si
    // alguien se da de alta justo entre las dos consultas; en un catálogo
    // curado y chico, el costo de eso es mucho menor que la espera.
    const [rows, total, ratings] = await Promise.all([
      this.prisma.professional.findMany({
        where,
        select: CARD_SELECT,
        // El tercer criterio desempata homónimos: sin un orden total, el
        // OFFSET de la página siguiente puede repetir u omitir filas.
        orderBy: orderByFor(query.orden),
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.professional.count({ where }),
      // Una sola consulta agrupada, no una por tarjeta.
      this.reviews.ratingSummariesWhere(where),
    ]);
    return toPage(rows, ratings, total, page, limit);
  }

  /**
   * Orden por calificación (ENG-294). El promedio no es una columna: sale de
   * agrupar las reseñas aprobadas, y Prisma no ordena por el promedio de una
   * relación. El catálogo es curado y chico (decenas de profesionales), así que
   * se ordenan en memoria los ids que pasan los filtros y se trae solo la
   * página pedida. Sin reseñas va al final; el nombre desempata.
   */
  private async listByRating(
    where: Prisma.ProfessionalWhereInput,
    page: number,
    limit: number,
  ): Promise<ProfessionalListView> {
    const [todos, ratings] = await Promise.all([
      this.prisma.professional.findMany({
        where,
        select: { profile_id: true },
        orderBy: orderByFor('nombre'),
      }),
      this.reviews.ratingSummariesWhere(where),
    ]);
    const ordenados = sortByRating(
      todos.map((t) => t.profile_id),
      ratings,
    );
    const pagina = ordenados.slice((page - 1) * limit, page * limit);
    const filas = await this.prisma.professional.findMany({
      where: { profile_id: { in: pagina } },
      select: CARD_SELECT,
    });
    const porId = new Map(filas.map((f) => [f.profile_id, f]));
    const rows = pagina
      .map((id) => porId.get(id))
      .filter((f): f is ProfessionalRow => f !== undefined);
    return toPage(rows, ratings, ordenados.length, page, limit);
  }
}

function toPage(
  rows: ProfessionalRow[],
  ratings: Map<string, RatingSummary>,
  total: number,
  page: number,
  limit: number,
): ProfessionalListView {
  const totalPages = Math.ceil(total / limit);
  return {
    data: rows.map((row) => ({
      ...toCardView(row),
      rating: ratings.get(row.profile_id) ?? null,
    })),
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
    },
  };
}

/** El `orderBy` de cada orden, siempre con un criterio total al final: sin
 *  él, el OFFSET de la página siguiente puede repetir u omitir filas. */
function orderByFor(
  orden: CatalogOrder,
): Prisma.ProfessionalOrderByWithRelationInput[] {
  const porNombre: Prisma.ProfessionalOrderByWithRelationInput[] = [
    { last_name: 'asc' },
    { first_name: 'asc' },
    { profile_id: 'asc' },
  ];
  if (orden === 'precio-asc' || orden === 'precio-desc') {
    return [
      {
        consultation_price: {
          sort: orden === 'precio-asc' ? 'asc' : 'desc',
          nulls: 'last',
        },
      },
      ...porNombre,
    ];
  }
  return porNombre;
}

/**
 * Mejor promedio primero; a igual promedio, más reseñas; sin reseñas al
 * final. `ids` llega ordenado por nombre, y `sort` es estable: el nombre
 * desempata.
 */
export function sortByRating(
  ids: string[],
  ratings: Map<string, RatingSummary>,
): string[] {
  return [...ids].sort((a, b) => {
    const ra = ratings.get(a);
    const rb = ratings.get(b);
    if (!ra || !rb) return ra ? -1 : rb ? 1 : 0;
    return rb.average - ra.average || rb.count - ra.count;
  });
}

/**
 * Caracteres con tilde que `translate()` reemplaza del lado de la base. Las dos
 * constantes tienen que coincidir posición a posición.
 */
const CON_TILDE = 'áéíóúüàèìòùñãâêîôûõçöäëï';
const SIN_TILDE = 'aeiouuaeioun' + 'aaeiouocoaei';

/**
 * Saca tildes y pasa a minúscula, como `translate(lower(...))` del lado de la
 * base: así "martin" encuentra a "Martín" y "pediatria" a "Pediatría".
 */
export function normalizeSearch(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/** Escapa los comodines de LIKE: buscar "50%" no tiene que matchear todo. */
function escapeLike(texto: string): string {
  return texto.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function buildWhere(
  query: ListProfessionalsQueryDto,
  now: Date,
): Prisma.ProfessionalWhereInput {
  const { specialtyId: specialtyIds, minPrice, maxPrice } = query;

  // ENG-210 (ADR-019 §5): fuera los que tienen una deuda vencida.
  const where: Prisma.ProfessionalWhereInput = {
    status: PUBLIC_STATUS,
    ...withoutOverdueDebt(now),
    // ENG-210: con split, solo quien puede cobrar.
    ...withPaymentAccount(),
  };

  // `some` + `in` es un OR: entra el profesional que tenga AL MENOS UNA de las
  // especialidades elegidas. Con una sola, es exactamente la query de antes.
  //
  // El array vacío se trata como "sin filtro" y no como "ninguna especialidad":
  // `in: []` no matchea nada y devolvería el catálogo vacío, que no es lo que
  // significa destildar la última opción.
  if (specialtyIds && specialtyIds.length > 0) {
    where.specialties = { some: { specialty_id: { in: specialtyIds } } };
  }

  // `consultation_price` es nullable: al filtrar por rango, un profesional sin
  // precio cargado queda afuera (no se puede afirmar que entre en el rango),
  // pero sigue apareciendo cuando no hay filtro de precio.
  if (minPrice !== undefined || maxPrice !== undefined) {
    where.consultation_price = {
      ...(minPrice !== undefined && { gte: minPrice }),
      ...(maxPrice !== undefined && { lte: maxPrice }),
    };
  }

  return where;
}

function toCardView(
  row: ProfessionalRow,
): Omit<ProfessionalCardView, 'rating'> {
  const specialties = row.specialties.map((link) => link.specialty);

  return {
    id: row.profile_id,
    firstName: row.first_name,
    lastName: row.last_name,
    photoUrl: row.photo_url,
    primarySpecialty: specialties[0] ?? null,
    specialties,
    // Prisma devuelve Decimal: sin este cast el JSON sale como objeto
    // `{ s, e, d }` en vez de un número.
    price:
      row.consultation_price === null ? null : Number(row.consultation_price),
    currency: row.currency,
  };
}
