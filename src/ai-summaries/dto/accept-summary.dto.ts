import { ClinicalEntryContentDto } from '../../clinical-records/dto/clinical-entry-content.dto';

/**
 * El borrador tal como lo deja el profesional después de revisarlo (ENG-79).
 *
 * Son los mismos cuatro campos, con las mismas validaciones, que el alta de una
 * evolución: lo que se guarda es una entrada de la HC como cualquier otra, solo
 * marcada como asistida por IA.
 */
export class AcceptSummaryDto extends ClinicalEntryContentDto {}
