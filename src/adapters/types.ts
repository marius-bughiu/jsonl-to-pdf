import type { JsonlInput } from "../parser/jsonl-stream.js";
import type { NormalizedConversation, Speaker } from "../model/ir.js";

export interface AdapterOptions {
  /** Only masked parent dialogue, without source metadata or child reads. */
  review?: boolean;
  includeSubagents?: boolean;
  includeThinking?: boolean;
  only?: Speaker;
  excludeTools?: ReadonlySet<string>;
  redact?: boolean;
}

export interface Adapter {
  id: string;
  /** Best-effort detection of whether this adapter can parse the given input. */
  detect(input: JsonlInput): Promise<boolean>;
  load(input: JsonlInput, opts?: AdapterOptions): Promise<NormalizedConversation>;
}
