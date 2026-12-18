/** The control characters: U+0000 to U+001F, U+007F, and U+0080 to U+009F. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/g;
const SHORT_ESCAPE: Record<string, string> = { '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r' };

/**
 * A finding line with every control character written as an escape. A finding's
 * path, message and detail can hold text taken from a file or a file name, and a
 * terminal obeys a control character it is sent, so one printed as it is could
 * hide or rewrite the lines around it. Each is written as JSON.stringify writes
 * it: the five short forms, and \u00xx for every other, U+007F and U+0080 to
 * U+009F included, which JSON leaves as they are. Nothing else changes: a
 * backslash already in the text stays one backslash, so the line is for a person
 * to read, and the --json document carries the exact string. It runs on the whole
 * composed line, so a field added to the line later is escaped too.
 */
export function escapeControls(line: string): string {
   return line.replace(
      CONTROL_CHARACTER,
      (c) => SHORT_ESCAPE[c] ?? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
   );
}
