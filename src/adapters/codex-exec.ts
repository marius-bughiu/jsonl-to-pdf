import type { ImportLoss, NormalizedConversation } from "../model/ir.js";
import { readJsonlLines } from "../parser/jsonl-stream.js";
import { redact } from "../utils/redact.js";
import type { Adapter } from "./types.js";

// Only the documented stdout event envelope. Never search nested payloads.
interface ExecEvent {
  type?: unknown;
  item?: { type?: unknown; id?: unknown; text?: unknown };
}

function invalidRun(): never {
  throw new Error("Expected one successful Codex exec turn with visible messages.");
}

export const codexExecAdapter: Adapter = {
  id: "codex-exec",
  async detect() {
    // Explicit file or stdin only, even when the prefix looks like a run.
    return false;
  },
  async load(input): Promise<NormalizedConversation> {
    let phase: "initial" | "thread" | "turn" | "done" = "initial";
    const messages = new Map<string, string>();
    const loss: ImportLoss = { malformedLines: 0, unsupportedBlocks: 0, locations: [] };
    function skipped(line: number) {
      loss.malformedLines++;
      if (loss.locations.length < 5) loss.locations.push(`line ${line}`);
    }

    for await (const { value, error, lineNumber } of readJsonlLines<ExecEvent>(input)) {
      if (error) {
        skipped(lineNumber);
        continue;
      }
      switch (value?.type) {
        case "thread.started":
          if (phase !== "initial") invalidRun();
          phase = "thread";
          break;
        case "turn.started":
          if (phase !== "thread") invalidRun();
          phase = "turn";
          break;
        case "item.started":
        case "item.updated":
        case "item.completed": {
          if (phase !== "turn") invalidRun();
          if (value.type !== "item.completed") break;
          const item = value.item;
          // Without a type we can't tell whether a message was lost.
          if (typeof item?.type !== "string" || !item.type.trim()) {
            skipped(lineNumber);
            break;
          }
          if (item.type !== "agent_message") break;
          const { id, text } = item;
          if (typeof id !== "string" || !id.trim() || typeof text !== "string" || !text.trim()) {
            skipped(lineNumber);
            break;
          }
          // Compare originals. Different completions can have the same mask.
          const previous = messages.get(id);
          if (previous !== undefined && previous !== text) invalidRun();
          messages.set(id, text);
          break;
        }
        case "turn.completed":
          if (phase !== "turn") invalidRun();
          phase = "done";
          break;
        default:
          // Includes error, turn.failed and foreign records, even after completion.
          invalidRun();
      }
    }
    if (phase !== "done" || !messages.size) invalidRun();

    return {
      id: "codex-exec",
      title: "Assistant messages",
      turns: [{
        role: "assistant",
        messagePerBlock: true,
        blocks: Array.from(messages.values(), (text) => ({ kind: "text", text: redact(text) })),
      }],
      importLoss: loss.malformedLines ? loss : undefined,
    };
  },
};
