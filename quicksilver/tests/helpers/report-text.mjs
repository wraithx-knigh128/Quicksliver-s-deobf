// The recovery report in two places: a four-line comment header in front of the code (the result and the four kinds of output), and the full
// analysis in `report.details` (the results page and the Markdown report). Tests read each where it now lives.

const END = '-- (end of report)';

/** The comment header in front of an output ('' when there is none). */
export function headerOf(output) {
  const text = String(output || '');
  if (!text.startsWith('-- QuickSilver recovery report')) return '';
  const end = text.indexOf(`\n${END}`);
  return end < 0 ? '' : text.slice(0, end + END.length + 1);
}

/** The report's full analysis as plain text, one section title then its items, one per line. */
export function detailsText(report) {
  return ((report && report.details) || []).map((d) => `${d.title}\n${d.items.join('\n')}`).join('\n');
}
