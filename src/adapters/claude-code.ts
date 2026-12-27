import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readJsonlLines } from "../parser/jsonl-stream.js";
import type { Block, ImportLoss, NormalizedConversation, Turn } from "../model/ir.js";
import { redact, redactDeep } from "../utils/redact.js";
import type { Adapter, AdapterOptions } from "./types.js";

interface AnyContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  // tool_use
  id?: string;
  name?: string;
  input?: unknown;
  // tool_result
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  // image
  source?: {
    type?: string;
    media_type?: string;
    data?: string;
  };
}

interface ClaudeMessage {
  role?: "user" | "assistant" | "system";
  content?: string | (AnyContentBlock | null)[];
  model?: string;
}

interface ClaudeLine {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  cwd?: string;
  sessionId?: string;
  gitBranch?: string;
  message?: ClaudeMessage;
  aiTitle?: string;
  permissionMode?: string;
  attachment?: { type?: string; content?: unknown };
  agentId?: string;
}

export const claudeCodeAdapter: Adapter = {
  id: "claude-code",
  async detect(filePath: string): Promise<boolean> {
    try {
      for await (const line of readJsonlLines<ClaudeLine>(filePath)) {
        if (line.value === null) continue;
        const v = line.value;
        if (v.sessionId && (v.type === "user" || v.type === "assistant")) {
          return true;
        }
        if (
          v.type === "permission-mode" ||
          v.type === "ai-title" ||
          v.type === "attachment"
        ) {
          return true;
        }
        // If we read 5 lines without a hit, give up.
        if (line.lineNumber >= 5) return false;
      }
    } catch {
      return false;
    }
    return false;
  },
  async load(filePath, opts = {}): Promise<NormalizedConversation> {
    const state: LoadState = { files: 0 };
    const conv = await loadClaudeCode(filePath, opts, state);
    return { ...conv, importLoss: state.loss, filteredThinking: state.filteredThinking };
  },
};

interface LoadState {
  files: number;
  loss?: ImportLoss;
  filteredThinking?: boolean;
}

async function loadClaudeCode(
  filePath: string,
  opts: AdapterOptions,
  state: LoadState,
): Promise<NormalizedConversation> {
  // Count each file once as it's read, independent of how its turns are rendered.
  const fileIndex = state.files++;
  function skipped(kind: "malformedLines" | "unsupportedBlocks", line: number) {
    const loss = (state.loss ??= { malformedLines: 0, unsupportedBlocks: 0, locations: [] });
    loss[kind]++;
    if (loss.locations.length < 5) {
      const location = fileIndex ? `sub-agent ${fileIndex} line ${line}` : `line ${line}`;
      if (!loss.locations.includes(location)) loss.locations.push(location);
    }
  }

  const review = opts.review === true;
  const includeSubagents = !review && (opts.includeSubagents ?? true);
  const includeThinking = !review && (opts.includeThinking ?? true);
  const doRedact = review || opts.redact;
  const scrub = (s: string) => doRedact && typeof s === "string" ? redact(s) : s;

  const sessionId = basename(filePath, ".jsonl");
  const displayId = scrub(sessionId);
  const projectDir = dirname(filePath);
  const subagentsDir = join(projectDir, sessionId, "subagents");

  const turns: Turn[] = [];
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let model: string | undefined;
  let aiTitle: string | undefined;
  let firstUserText: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  const subagentByDescription = new Map<string, Block>();

  // Pre-resolve subagents (filesystem-based linkage). Match by description in
  // meta.json against tool_use input.description. If we can't match, queue
  // them for an appendix-style trailing turn.
  const unmatchedSubagents: Block[] = [];
  if (includeSubagents && existsSync(subagentsDir)) {
    const subagentEntries = await readdir(subagentsDir).catch(() => [] as string[]);
    const jsonls = subagentEntries.filter((f) => f.endsWith(".jsonl"));
    for (const f of jsonls) {
      const subFile = join(subagentsDir, f);
      const metaFile = join(subagentsDir, basename(f, ".jsonl") + ".meta.json");
      let agentType: string | undefined;
      let description: string | undefined;
      if (existsSync(metaFile)) {
        try {
          const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
            agentType?: string;
            description?: string;
          };
          if (typeof meta.agentType === "string") agentType = scrub(meta.agentType);
          if (typeof meta.description === "string") description = meta.description;
        } catch {
          // ignore
        }
      }
      const subConv = await loadClaudeCode(subFile, opts, state);
      if (!subConv.turns.length) continue;
      const displayDescription = description && scrub(description);
      if (!subConv.title && displayDescription) subConv.title = displayDescription;
      const block: Block = {
        kind: "subagent",
        conversation: subConv,
        agentType,
        description: displayDescription,
      };
      // Only the lookup uses raw descriptions. Different secrets can mask to the same text.
      if (description) subagentByDescription.set(description, block);
      unmatchedSubagents.push(block);
    }
  }

  // Walk lines and build turns. We do NOT try to reconstruct the parentUuid
  // tree — Claude Code already writes lines in chronological/reply order, so
  // appending in order produces the correct narrative.
  for await (const line of readJsonlLines<ClaudeLine>(filePath)) {
    if (line.error) skipped("malformedLines", line.lineNumber);
    if (line.value === null) continue;
    const v = line.value;

    // A message-shaped payload on a system, metadata or child record isn't dialogue.
    if (review && (
      (v.type !== "user" && v.type !== "assistant") || v.message?.role !== v.type ||
      v.isMeta || v.isSidechain || v.agentId || v.isCompactSummary
    )) continue;

    if (!cwd && v.cwd) cwd = scrub(v.cwd);
    if (!gitBranch && v.gitBranch) gitBranch = scrub(v.gitBranch);
    const timestamp = v.timestamp && scrub(v.timestamp);
    if (timestamp) {
      if (!startedAt) startedAt = timestamp;
      endedAt = timestamp;
    }

    if (v.type === "ai-title" && typeof v.aiTitle === "string") {
      aiTitle = scrub(v.aiTitle);
      continue;
    }
    if (v.type === "permission-mode" && v.permissionMode) {
      turns.push({
        role: "system",
        blocks: [{ kind: "marker", label: "permission-mode", detail: scrub(v.permissionMode) }],
        timestamp,
      });
      continue;
    }
    if (v.type === "attachment" && v.attachment) {
      const a = v.attachment;
      const content = a.content;
      const text = scrub(
        typeof content === "string"
          ? content
          : content
            ? JSON.stringify(content, null, 2)
            : "",
      );
      turns.push({
        role: "system",
        blocks: [
          {
            kind: "marker",
            label: `attachment:${scrub(a.type ?? "unknown")}`,
            detail: text.length > 200 ? text.slice(0, 200) + "…" : text,
          },
        ],
        timestamp,
      });
      continue;
    }

    const msg = v.message;
    if (!msg || (msg.role !== "assistant" && msg.role !== "user")) continue;
    if (typeof msg.content !== "string" && !Array.isArray(msg.content)) {
      skipped("unsupportedBlocks", line.lineNumber);
      continue;
    }
    const uuid = v.uuid && scrub(v.uuid);

    if (msg.role === "assistant") {
      if (!model && msg.model) model = scrub(msg.model);
      const blocks: Block[] = [];
      if (Array.isArray(msg.content)) {
        for (const cb of msg.content) {
          if (cb?.type === "text" && typeof cb.text === "string") {
            const text = scrub(cb.text);
            if (text.trim()) blocks.push({ kind: "text", text });
          } else if (cb?.type === "thinking" && typeof cb.thinking === "string") {
            if (includeThinking) {
              const text = scrub(cb.thinking);
              if (text.trim()) blocks.push({ kind: "reasoning", text });
            } else if (cb.thinking.trim()) {
              state.filteredThinking = true;
            }
          } else if (cb?.type === "tool_use") {
            if (review) continue;
            const id = scrub(cb.id ?? "");
            const name = scrub(cb.name ?? "tool");
            const input = doRedact ? redactDeep(cb.input) : cb.input;
            blocks.push({ kind: "toolCall", id, name, input });
            // Inline subagent if this is a Task/Agent call
            if (
              includeSubagents &&
              (name === "Task" || name === "Agent") &&
              cb.input &&
              typeof cb.input === "object"
            ) {
              const desc = (cb.input as { description?: string }).description;
              if (desc) {
                const sub = subagentByDescription.get(desc);
                if (sub) {
                  blocks.push(sub);
                  // mark as matched so we don't append later
                  const idx = unmatchedSubagents.indexOf(sub);
                  if (idx >= 0) unmatchedSubagents.splice(idx, 1);
                }
              }
            }
          } else if (cb?.type === "image" && cb.source?.data) {
            if (review) continue;
            blocks.push({
              kind: "attachment",
              mime: scrub(cb.source.media_type ?? "image/png"),
              data: cb.source.data,
            });
          } else {
            skipped("unsupportedBlocks", line.lineNumber);
          }
        }
      } else if (typeof msg.content === "string" && msg.content.trim()) {
        const text = scrub(msg.content);
        blocks.push({ kind: "text", text });
      }
      if (blocks.length > 0) {
        turns.push({ role: "assistant", blocks, timestamp, uuid });
      }
      continue;
    }

    if (msg.role === "user") {
      const blocks: Block[] = [];
      let isToolResult = false;
      if (Array.isArray(msg.content)) {
        for (const cb of msg.content) {
          if (cb?.type === "tool_result") {
            // A sibling text block still belongs to the user in an excerpt.
            if (review) continue;
            isToolResult = true;
            const out = stringifyToolResult(cb.content);
            blocks.push({
              kind: "toolResult",
              toolCallId: scrub(cb.tool_use_id ?? ""),
              output: scrub(out),
              isError: cb.is_error === true,
            });
          } else if (cb?.type === "text" && typeof cb.text === "string") {
            if (cb.text.trim()) {
              const text = scrub(cb.text);
              blocks.push({ kind: "text", text });
              if (!firstUserText && !v.isSidechain) firstUserText = text;
            }
          } else if (cb?.type === "image" && cb.source?.data) {
            if (review) continue;
            blocks.push({
              kind: "attachment",
              mime: scrub(cb.source.media_type ?? "image/png"),
              data: cb.source.data,
            });
          } else {
            skipped("unsupportedBlocks", line.lineNumber);
          }
        }
      } else if (typeof msg.content === "string" && msg.content.trim()) {
        const text = scrub(msg.content);
        blocks.push({ kind: "text", text });
        if (!firstUserText && !v.isSidechain) firstUserText = text;
      }
      if (blocks.length > 0) {
        turns.push({
          role: isToolResult ? "system" : "user",
          blocks,
          timestamp,
          uuid,
        });
      }
      continue;
    }
  }

  // Append any unmatched sub-agents as a trailing system turn so they aren't
  // silently dropped.
  if (unmatchedSubagents.length > 0) {
    turns.push({
      role: "system",
      blocks: unmatchedSubagents,
    });
  }

  if (review) {
    // Construct new turns so no IDs, timestamps or future metadata reach PDFKit.
    const dialogue: Turn[] = [];
    for (const { role, blocks } of turns) {
      if (role !== "user" && role !== "assistant") continue;
      const text = blocks.filter((block) => block.kind === "text");
      if (text.length) dialogue.push({ role, blocks: text });
    }
    return { id: "review", title: "Conversation excerpt", turns: dialogue };
  }

  const title =
    aiTitle ?? (firstUserText ? truncate(firstUserText, 100) : displayId);

  return {
    id: displayId,
    title,
    agent: "claude-code",
    cwd,
    gitBranch,
    model,
    startedAt,
    endedAt,
    turns,
  };
}

function stringifyToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (c && typeof c === "object" && (c as { type?: string }).type === "text") {
          return (c as { text?: string }).text ?? "";
        }
        if (typeof c === "string") return c;
        return JSON.stringify(c);
      })
      .join("\n");
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content, null, 2);
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
