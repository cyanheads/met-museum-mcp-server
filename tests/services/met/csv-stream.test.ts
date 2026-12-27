/**
 * @fileoverview Tests for the streaming RFC 4180 CSV parser (`csv-stream.ts`):
 * UTF-8 BOM stripping, CRLF/LF/CR endings, quoted newlines and doubled quotes,
 * 1-byte and 7-byte chunk splits across multi-byte UTF-8 and CRLF pairs, empty
 * fields, trailing blank lines, malformed input errors, `ReadableStream` +
 * `AbortSignal` handling, and thread-CPU linear-time bounds.
 * @module tests/services/met/csv-stream.test
 */

import { describe, expect, it } from 'vitest';
import {
  CsvParseError,
  CsvRowParser,
  parseCsvBytes,
  parseCsvStream,
} from '@/services/met/csv-stream.js';

const encoder = new TextEncoder();

function sliceBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    chunks.push(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return chunks;
}

async function* asyncChunks(chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

function readableStreamFrom(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index] as Uint8Array);
        index += 1;
      } else {
        controller.close();
      }
    },
  });
}

async function collectStream(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string[][]> {
  const rows: string[][] = [];
  for await (const row of parseCsvStream(source, signal)) {
    rows.push(row);
  }
  return rows;
}

describe('RFC 4180 streaming CSV parser', () => {
  it('strips a leading UTF-8 BOM from both single-chunk and 1-byte streams', async () => {
    const csv = '\uFEFFObject Number,Object ID,Title\r\n1979.486.1,1,Coin\r\n';
    const bytes = encoder.encode(csv);
    expect(bytes[0]).toBe(0xef);
    expect(bytes[1]).toBe(0xbb);
    expect(bytes[2]).toBe(0xbf);

    const expected = [
      ['Object Number', 'Object ID', 'Title'],
      ['1979.486.1', '1', 'Coin'],
    ];

    expect(parseCsvBytes([bytes])).toEqual(expected);
    expect(parseCsvBytes(sliceBytes(bytes, 1))).toEqual(expected);
    expect(await collectStream(asyncChunks(sliceBytes(bytes, 1)))).toEqual(expected);

    const rowParser = new CsvRowParser();
    expect([...rowParser.push('\uFEFF'), ...rowParser.push('Object Number,Title\n1,Coin')]).toEqual(
      [['Object Number', 'Title']],
    );
    expect(rowParser.finish()).toEqual([['1', 'Coin']]);
  });

  it('handles CRLF, LF, bare CR, quoted embedded CRLF, and doubled quotes', async () => {
    const csv = [
      'a,b,c\r\n',
      '"line 1\r\nline 2","quoted ""inner"" text","x,y"\r\n',
      'plain1,plain2,plain3\n',
      'cr1,cr2,cr3\r',
      '"a\nb","""""",""',
    ].join('');

    const expected = [
      ['a', 'b', 'c'],
      ['line 1\r\nline 2', 'quoted "inner" text', 'x,y'],
      ['plain1', 'plain2', 'plain3'],
      ['cr1', 'cr2', 'cr3'],
      ['a\nb', '""', ''],
    ];

    const bytes = encoder.encode(csv);
    expect(parseCsvBytes([bytes])).toEqual(expected);
    expect(await collectStream(asyncChunks(sliceBytes(bytes, 1)))).toEqual(expected);
    expect(await collectStream(readableStreamFrom(sliceBytes(bytes, 7)))).toEqual(expected);
  });

  it('preserves multi-byte UTF-8 (達磨図鐔, 흉배, Madeö) across 1-byte and 7-byte splits', async () => {
    const csv = [
      '\uFEFFObject ID,Title,Credit Line',
      '21814,"Sword guard (Tsuba) Depicting Bodhidharma (達磨図鐔)","Line 1\r\nLine 2"',
      '70993,"흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge)","Seymour Fund, 1953"',
      '312398,"Madeö (ambivalent spirit) altar figure","Côte d\'Ivoire — ""Rockefeller"""',
      '',
    ].join('\r\n');

    const bytes = encoder.encode(csv);
    const singleChunk = parseCsvBytes([bytes]);
    expect(singleChunk).toEqual([
      ['Object ID', 'Title', 'Credit Line'],
      ['21814', 'Sword guard (Tsuba) Depicting Bodhidharma (達磨図鐔)', 'Line 1\r\nLine 2'],
      ['70993', '흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge)', 'Seymour Fund, 1953'],
      ['312398', 'Madeö (ambivalent spirit) altar figure', 'Côte d\'Ivoire — "Rockefeller"'],
    ]);

    expect(await collectStream(asyncChunks(sliceBytes(bytes, 1)))).toEqual(singleChunk);
    expect(await collectStream(asyncChunks(sliceBytes(bytes, 7)))).toEqual(singleChunk);
    expect(await collectStream(readableStreamFrom(sliceBytes(bytes, 1)))).toEqual(singleChunk);
    expect(await collectStream(readableStreamFrom(sliceBytes(bytes, 7)))).toEqual(singleChunk);
  });

  it('handles empty streams, empty fields, trailing commas, and trailing blank lines', () => {
    expect(parseCsvBytes([encoder.encode('')])).toEqual([]);
    expect(parseCsvBytes([encoder.encode('\r\n\r\n\n')])).toEqual([]);
    expect(parseCsvBytes([encoder.encode('a,b,c\r\n,,\r\n1,,\r\n\r\n\r\n')])).toEqual([
      ['a', 'b', 'c'],
      ['', '', ''],
      ['1', '', ''],
    ]);
    expect(parseCsvBytes([encoder.encode('a,b,\r\n1,2,')])).toEqual([
      ['a', 'b', ''],
      ['1', '2', ''],
    ]);
    expect(parseCsvBytes([encoder.encode('""\r\n')])).toEqual([['']]);
  });

  it('rejects malformed unclosed quotes and stray characters after a closing quote', async () => {
    const unclosed = encoder.encode('a,b\r\n1,"unterminated');
    expect(() => parseCsvBytes([unclosed])).toThrow(CsvParseError);
    await expect(collectStream(asyncChunks(sliceBytes(unclosed, 3)))).rejects.toThrow(
      /Unterminated quoted field in CSV record 2/,
    );

    const trailingGarbage = encoder.encode('a,b\r\n"ok"oops,2\r\n');
    expect(() => parseCsvBytes([trailingGarbage])).toThrow(CsvParseError);
    await expect(collectStream(asyncChunks([trailingGarbage]))).rejects.toThrow(
      /Unexpected character after closing quote in CSV record 2/,
    );
  });

  it('cancels a ReadableStream and propagates AbortSignal cancellation', async () => {
    let cancelled = false;
    let emitted = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1;
        controller.enqueue(encoder.encode(`row${emitted},val${emitted}\r\n`));
      },
      cancel() {
        cancelled = true;
      },
    });

    const controller = new AbortController();
    const seen: string[][] = [];
    await expect(
      (async () => {
        for await (const row of parseCsvStream(stream, controller.signal)) {
          seen.push(row);
          if (seen.length === 2) controller.abort(new Error('caller cancelled'));
        }
      })(),
    ).rejects.toThrow(/caller cancelled/);

    expect(seen).toEqual([
      ['row1', 'val1'],
      ['row2', 'val2'],
    ]);
    expect(cancelled).toBe(true);
  });
});

describe('thread-CPU linear-time bounds', () => {
  function measureThreadCpuUs(fn: () => void, minBatchUs = 20_000): number {
    let batch = 1;
    for (;;) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) fn();
      const diff = process.threadCpuUsage(start);
      const totalUs = diff.user + diff.system;
      if (totalUs >= minBatchUs || batch >= 4096) {
        return totalUs / batch;
      }
      batch = Math.min(
        4096,
        Math.max(batch * 2, Math.ceil((batch * minBatchUs) / Math.max(totalUs, 1))),
      );
    }
  }

  function assertLinear(
    name: string,
    run: (input: Uint8Array) => void,
    build: (n: number) => Uint8Array,
  ): void {
    const BASE = 5_000;
    const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000] as const;
    const baseFixture = build(BASE);
    // Warm up JIT before timing.
    for (let i = 0; i < 4; i++) {
      run(baseFixture);
    }

    let finalRatio = 0;
    for (const size of SIZES) {
      const fixture = build(size);
      run(fixture);

      // Pair baseline re-measurement beside each larger size so P/E-core shifts
      // cannot produce a false super-linear ratio, taking the minimum across 3 pairs.
      let bestRatio = Number.POSITIVE_INFINITY;
      let bestLargeUs = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 3; trial++) {
        const baseUs = measureThreadCpuUs(() => {
          run(baseFixture);
        });
        const largeUs = measureThreadCpuUs(() => {
          run(fixture);
        });
        bestLargeUs = Math.min(bestLargeUs, largeUs);
        bestRatio = Math.min(bestRatio, largeUs / Math.max(baseUs, 0.1));
      }
      // Absolute per-call thread-CPU ceiling (500 ms) catches quadratic blowup before 320k.
      expect(bestLargeUs, `${name} at n=${size} exceeded 500ms thread CPU`).toBeLessThan(500_000);
      finalRatio = bestRatio;
    }

    // 64x span (5k -> 320k): linear is ~64x, quadratic is ~4096x; bound < 256.
    expect(finalRatio, `${name} 64x growth ratio`).toBeLessThan(256);
  }

  it('parseCsvBytes stays linear on multi-byte line-break, CRLF, long quoted, and unclosed-quote shapes', () => {
    assertLinear(
      'multi-byte section run ending in newline',
      (bytes) => {
        const rows = parseCsvBytes([bytes]);
        expect(rows).toHaveLength(2);
      },
      (n) => encoder.encode(`${'§1 x'.repeat(Math.floor(n / 4))}\ny`),
    );

    assertLinear(
      'CRLF runs throughout',
      (bytes) => {
        const rows = parseCsvBytes([bytes]);
        expect(rows.length).toBeGreaterThan(0);
      },
      (n) => encoder.encode('  \r\n'.repeat(Math.floor(n / 4))),
    );

    assertLinear(
      'long quoted field with doubled quotes',
      (bytes) => {
        const rows = parseCsvBytes([bytes]);
        expect(rows).toHaveLength(1);
      },
      (n) => encoder.encode(`"${'a""'.repeat(Math.floor(n / 3))}"`),
    );

    assertLinear(
      'unclosed quote at EOF',
      (bytes) => {
        expect(() => parseCsvBytes([bytes])).toThrow(CsvParseError);
      },
      (n) => encoder.encode(`"${'a'.repeat(n)}`),
    );
  }, 0);
});
