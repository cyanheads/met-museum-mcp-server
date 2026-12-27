/**
 * @fileoverview Streaming RFC 4180 CSV parser for the Met Open Access export.
 *
 * Single-pass character-code state machine with no regex backtracking and no
 * whole-file string buffering: strips a leading UTF-8 BOM, handles CRLF/LF/CR
 * row endings, quoted fields with embedded line breaks and doubled `""` quotes,
 * and arbitrary byte-chunk splits across multi-byte UTF-8 sequences and token
 * boundaries.
 *
 * @module services/met/csv-stream
 */

const STATE_START_OF_ROW = 0;
const STATE_START_OF_FIELD = 1;
const STATE_UNQUOTED = 2;
const STATE_QUOTED = 3;
const STATE_AFTER_QUOTE = 4;
const STATE_AFTER_CR = 5;

const CODE_LF = 10; // \n
const CODE_CR = 13; // \r
const CODE_QUOTE = 34; // "
const CODE_COMMA = 44; // ,
const CODE_BOM = 0xfeff;

/** Error raised when a CSV stream violates RFC 4180 structure (e.g. unclosed quote). */
export class CsvParseError extends Error {
  /** One-based record number where parsing failed. */
  readonly recordNumber: number;

  constructor(message: string, recordNumber: number) {
    super(message);
    this.name = 'CsvParseError';
    this.recordNumber = recordNumber;
  }
}

/**
 * Incremental RFC 4180 CSV parser over decoded UTF-8 string chunks.
 *
 * Keeps memory proportional to the largest single row rather than the whole
 * stream. Empty lines (bare `\r`, `\n`, or `\r\n` at row start) are skipped;
 * an explicit quoted empty field (`""`) or comma-separated empty fields (`,`)
 * emit rows as written.
 */
export class CsvRowParser {
  private state = STATE_START_OF_ROW;
  private atStart = true;
  private fieldParts: string[] = [];
  private row: string[] = [];
  private recordsEmitted = 0;

  /** Feed the next text chunk and return every complete record it closes. */
  push(chunk: string): string[][] {
    const len = chunk.length;
    if (len === 0) return [];

    let i = 0;
    if (this.atStart) {
      this.atStart = false;
      if (chunk.charCodeAt(0) === CODE_BOM) i = 1;
    }

    const completed: string[][] = [];

    while (i < len) {
      switch (this.state) {
        case STATE_AFTER_CR: {
          if (chunk.charCodeAt(i) === CODE_LF) i++;
          this.state = STATE_START_OF_ROW;
          break;
        }
        case STATE_START_OF_ROW: {
          const code = chunk.charCodeAt(i);
          if (code === CODE_CR) {
            this.state = STATE_AFTER_CR;
            i++;
          } else if (code === CODE_LF) {
            i++;
          } else if (code === CODE_QUOTE) {
            this.state = STATE_QUOTED;
            i++;
          } else if (code === CODE_COMMA) {
            this.row.push('');
            this.state = STATE_START_OF_FIELD;
            i++;
          } else {
            this.state = STATE_UNQUOTED;
          }
          break;
        }
        case STATE_START_OF_FIELD: {
          const code = chunk.charCodeAt(i);
          if (code === CODE_QUOTE) {
            this.state = STATE_QUOTED;
            i++;
          } else if (code === CODE_COMMA) {
            this.row.push('');
            i++;
          } else if (code === CODE_CR) {
            this.row.push('');
            completed.push(this.takeRow());
            this.state = STATE_AFTER_CR;
            i++;
          } else if (code === CODE_LF) {
            this.row.push('');
            completed.push(this.takeRow());
            this.state = STATE_START_OF_ROW;
            i++;
          } else {
            this.state = STATE_UNQUOTED;
          }
          break;
        }
        case STATE_UNQUOTED: {
          const segStart = i;
          while (i < len) {
            const code = chunk.charCodeAt(i);
            if (code === CODE_COMMA || code === CODE_CR || code === CODE_LF) break;
            i++;
          }
          if (i > segStart) this.fieldParts.push(chunk.slice(segStart, i));
          if (i < len) {
            const code = chunk.charCodeAt(i);
            this.row.push(this.takeField());
            if (code === CODE_COMMA) {
              this.state = STATE_START_OF_FIELD;
            } else if (code === CODE_CR) {
              completed.push(this.takeRow());
              this.state = STATE_AFTER_CR;
            } else {
              completed.push(this.takeRow());
              this.state = STATE_START_OF_ROW;
            }
            i++;
          }
          break;
        }
        case STATE_QUOTED: {
          const segStart = i;
          while (i < len && chunk.charCodeAt(i) !== CODE_QUOTE) i++;
          if (i > segStart) this.fieldParts.push(chunk.slice(segStart, i));
          if (i < len) {
            this.state = STATE_AFTER_QUOTE;
            i++;
          }
          break;
        }
        case STATE_AFTER_QUOTE: {
          const code = chunk.charCodeAt(i);
          if (code === CODE_QUOTE) {
            this.fieldParts.push('"');
            this.state = STATE_QUOTED;
            i++;
          } else if (code === CODE_COMMA) {
            this.row.push(this.takeField());
            this.state = STATE_START_OF_FIELD;
            i++;
          } else if (code === CODE_CR) {
            this.row.push(this.takeField());
            completed.push(this.takeRow());
            this.state = STATE_AFTER_CR;
            i++;
          } else if (code === CODE_LF) {
            this.row.push(this.takeField());
            completed.push(this.takeRow());
            this.state = STATE_START_OF_ROW;
            i++;
          } else {
            const recordNumber = this.recordsEmitted + 1;
            throw new CsvParseError(
              `Unexpected character after closing quote in CSV record ${recordNumber}.`,
              recordNumber,
            );
          }
          break;
        }
      }
    }

    return completed;
  }

  /**
   * Flush the final record at end-of-stream. Throws {@link CsvParseError} if
   * the stream ended inside an unterminated quoted field.
   */
  finish(): string[][] {
    switch (this.state) {
      case STATE_START_OF_ROW:
      case STATE_AFTER_CR:
        this.state = STATE_START_OF_ROW;
        return [];
      case STATE_START_OF_FIELD:
        this.row.push('');
        this.state = STATE_START_OF_ROW;
        return [this.takeRow()];
      case STATE_UNQUOTED:
      case STATE_AFTER_QUOTE:
        this.row.push(this.takeField());
        this.state = STATE_START_OF_ROW;
        return [this.takeRow()];
      case STATE_QUOTED: {
        const recordNumber = this.recordsEmitted + 1;
        throw new CsvParseError(
          `Unterminated quoted field in CSV record ${recordNumber}.`,
          recordNumber,
        );
      }
      default:
        return [];
    }
  }

  private takeField(): string {
    if (this.fieldParts.length === 0) return '';
    if (this.fieldParts.length === 1) {
      const only = this.fieldParts[0] as string;
      this.fieldParts.length = 0;
      return only;
    }
    const joined = this.fieldParts.join('');
    this.fieldParts.length = 0;
    return joined;
  }

  private takeRow(): string[] {
    const completed = this.row;
    this.row = [];
    this.recordsEmitted += 1;
    return completed;
  }
}

/**
 * Synchronously parse an iterable of UTF-8 byte chunks into CSV records.
 * Useful when the bytes are already in memory or under deterministic timing.
 */
export function parseCsvBytes(chunks: Iterable<Uint8Array>): string[][] {
  const decoder = new TextDecoder('utf-8');
  const parser = new CsvRowParser();
  const rows: string[][] = [];
  for (const chunk of chunks) {
    const decoded = decoder.decode(chunk, { stream: true });
    if (decoded.length > 0) {
      for (const row of parser.push(decoded)) rows.push(row);
    }
  }
  const trailing = decoder.decode();
  if (trailing.length > 0) {
    for (const row of parser.push(trailing)) rows.push(row);
  }
  for (const row of parser.finish()) rows.push(row);
  return rows;
}

/** Yield raw byte chunks from either a Web `ReadableStream` or an `AsyncIterable`. */
async function* iterateByteChunks(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader();
    let completed = false;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value) yield value;
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
    return;
  }

  for await (const chunk of source) {
    signal?.throwIfAborted();
    yield chunk;
  }
}

/**
 * Stream RFC 4180 CSV records from an async byte stream (`Response.body` or
 * any `AsyncIterable<Uint8Array>`), stripping a leading UTF-8 BOM and honoring
 * `signal` cancellation.
 */
export async function* parseCsvStream(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string[]> {
  signal?.throwIfAborted();
  const decoder = new TextDecoder('utf-8');
  const parser = new CsvRowParser();

  for await (const chunk of iterateByteChunks(source, signal)) {
    const decoded = decoder.decode(chunk, { stream: true });
    if (decoded.length > 0) {
      for (const row of parser.push(decoded)) {
        yield row;
      }
    }
  }

  signal?.throwIfAborted();
  const trailing = decoder.decode();
  if (trailing.length > 0) {
    for (const row of parser.push(trailing)) {
      yield row;
    }
  }

  for (const row of parser.finish()) {
    yield row;
  }
}
