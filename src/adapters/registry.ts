import type { JsonlInput } from "../parser/jsonl-stream.js";
import type { Adapter } from "./types.js";
import { claudeCodeAdapter } from "./claude-code.js";
import { codexExecAdapter } from "./codex-exec.js";

export const adapters: Record<string, Adapter> = {
  "claude-code": claudeCodeAdapter,
  "codex-exec": codexExecAdapter,
};

export async function detectAdapter(input: JsonlInput): Promise<Adapter | null> {
  for (const a of Object.values(adapters)) {
    try {
      if (await a.detect(input)) return a;
    } catch {
      // try next
    }
  }
  return null;
}

export function getAdapter(id: string): Adapter | null {
  return Object.hasOwn(adapters, id) ? adapters[id] : null;
}
