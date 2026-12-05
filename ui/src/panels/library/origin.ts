// Where a catalog entry's model file comes from, as the library shows it (list row and part details).
/** `src` is the catalog `source`, `file` its file path. */
export function originOf(src: string, file: string): string | undefined {
  if (src === 'raw') return file.split('/')[0];
  if (src === 'rawfix') return /^(audit|dsfix)\//.test(file) ? 'corrected from datasheet' : `${file.split('/')[1] ?? ''} vendor download`;
  if (src === 'kicad') return 'KiCad library';
  if (src === 'ltspice') return 'LTspice library';
  return src || undefined;
}
