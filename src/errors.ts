import type { CqlErrorJSON } from './types.js';

/**
 * Error thrown by the parser (first error only). The validator returns the
 * same data as plain objects (toJSON()).
 * Positions are 1-based, counted in characters (Unicode code points), and
 * `end` is inclusive. End of input is reported as start = end = length + 1,
 * except an unterminated string: opening quote to the last character.
 */
export class CqlError extends Error {
  code: string;
  start: number;
  end: number;
  /** Only present when there is a suggestion (`declare` keeps it off instances otherwise). */
  declare suggestion?: string;

  constructor(code: string, start: number, end: number, message: string, suggestion?: string) {
    super(message);
    this.name = 'CqlError';
    this.code = code;
    this.start = start;
    this.end = end;
    if (suggestion !== undefined) this.suggestion = suggestion;
  }

  toJSON(): CqlErrorJSON {
    const out: CqlErrorJSON = { code: this.code, start: this.start, end: this.end, message: this.message };
    if (this.suggestion !== undefined) out.suggestion = this.suggestion;
    return out;
  }
}
