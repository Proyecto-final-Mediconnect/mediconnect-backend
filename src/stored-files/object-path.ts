/**
 * Los nombres de los objetos de Storage (ENG-216). Sin dependencias: los usa
 * también el pipeline de IA, que corre fuera de Nest (ENG-214).
 */

/** Sufijo de un objeto cifrado en Storage: `<carpeta>/<uuid>.<ext>.enc`. */
export const ENCRYPTED_OBJECT_SUFFIX = '.enc';

export function isEncryptedObject(path: string): boolean {
  return path.endsWith(ENCRYPTED_OBJECT_SUFFIX);
}

/** El UUID del nombre del objeto: `<carpeta>/<uuid>.<ext>[.enc]` → `<uuid>`. */
export function objectIdOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.indexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}
