/** Cabecera de un contenedor WebM (EBML). Solo la trae el primer fragmento de cada grabación. */
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

export function startsWebmRecording(bytes: Buffer): boolean {
  return bytes.subarray(0, WEBM_MAGIC.length).equals(WEBM_MAGIC);
}
