import { createReadStream, type ReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

export interface ParsedLine<T = unknown> {
  lineNumber: number;
  raw: string;
  value: T | null;
  error?: Error;
}

// Unlike a path, stdin can't be reopened. Keep only the chunks requested by
// detection, including any bytes after the match in the last chunk.
export class StreamInput {
  private prefix: Buffer[] = [];
  constructor(private readonly stream: Readable) {}

  async *peek(): AsyncGenerator<Buffer> {
    yield* this.prefix;
    for await (const chunk of this.stream.iterator({ destroyOnReturn: false })) {
      this.prefix.push(chunk);
      yield chunk;
    }
  }

  async *read(): AsyncGenerator<Buffer> {
    yield* this.prefix;
    this.prefix = [];
    yield* this.stream;
  }
}

export type JsonlInput = string | StreamInput;

const PROBE_LINES = 80;
const PROBE_BYTES = 256 * 1024;
const CR = 13, LF = 10;

// Wait for the descriptor to close before a load or the next title scan.
function closeFile(stream: ReadStream) {
  return new Promise<void>((done) => stream.close(() => done()));
}

export async function* probeJsonl<T>(input: JsonlInput): AsyncGenerator<T> {
  if (typeof input !== "string") {
    yield* probeRecords<T>(input.peek());
    return;
  }
  const file = createReadStream(input, { end: PROBE_BYTES - 1 });
  try {
    yield* probeRecords<T>(file);
  } finally {
    await closeFile(file);
  }
}

// Bound the bytes before decoding: readline could otherwise buffer an entire
// unterminated file. Never parse a fragment cut off by the byte limit.
async function* probeRecords<T>(chunks: AsyncIterable<Buffer>): AsyncGenerator<T> {
  const buffer = Buffer.allocUnsafe(PROBE_BYTES);
  let start = 0, end = 0, lines = 0;
  for await (const chunk of chunks) {
    // copy stops at the end of the fixed buffer, even for a larger stdin chunk.
    const next = end + chunk.copy(buffer, end);
    for (let i = end; i < next; i++) {
      if (buffer[i] !== LF && buffer[i] !== CR) continue;
      // Match readline's CRLF handling even across chunk boundaries.
      if (buffer[i] === LF && buffer[i - 1] === CR) {
        start = i + 1;
        continue;
      }
      const line = parseLine<T>(buffer.toString("utf8", start, i), ++lines);
      if (line?.value != null) yield line.value;
      if (lines === PROBE_LINES) return;
      start = i + 1;
    }
    end = next;
    if (end === PROBE_BYTES) return;
  }
  const last = parseLine<T>(buffer.toString("utf8", start, end), lines + 1);
  if (last?.value != null) yield last.value;
}

function parseLine<T>(text: string, lineNumber: number): ParsedLine<T> | undefined {
  const raw = text.trim();
  if (!raw) return;
  try {
    return { lineNumber, raw, value: JSON.parse(raw) as T };
  } catch (err) {
    return {
      lineNumber, raw, value: null,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

export async function* readJsonlLines<T = unknown>(
  input: JsonlInput,
): AsyncGenerator<ParsedLine<T>> {
  const stream = typeof input === "string"
    ? createReadStream(input, { encoding: "utf8" })
    : Readable.from(input.read());
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const raw of rl) {
      const line = parseLine<T>(raw, ++lineNumber);
      if (line) yield line;
    }
  } finally {
    // Closing readline alone can leave a short title scan reading to EOF.
    if ("close" in stream) await closeFile(stream);
    else stream.destroy();
  }
}

export async function readAllJsonl<T = unknown>(path: string): Promise<T[]> {
  const out: T[] = [];
  for await (const line of readJsonlLines<T>(path)) {
    if (line.value !== null) out.push(line.value);
  }
  return out;
}
