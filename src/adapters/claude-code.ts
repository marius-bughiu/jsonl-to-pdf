import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { probeJsonl, readJsonlLines, type JsonlInput } from "../parser/jsonl-stream.js";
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

export interface ClaudeLine {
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

// Bookkeeping records can carry a copy of a message. Only a matching
// conversation record can supply a turn or a fallback title.
function messageRole(record: ClaudeLine) {
  const { type, message } = record;
  if ((type !== "user" && type !== "assistant") || message?.role !== type) return;
  // A flagged user recap is an automatic summary even when also marked
  // as metadata. Identical wording in an ordinary prompt belongs to the user.
  if (record.isCompactSummary === true) return type === "user" ? "automatic summary" : undefined;
  if (record.isMeta === true) return;
  return type;
}

// Titles can be appended at any point in a session. Discovery and full
// exports must resolve the same records, independently of agent detection.
export class ClaudeTitle {
  private latest?: string;
  firstUserMessage?: string;

  observe(record: ClaudeLine) {
    if (record.type === "ai-title") {
      const title = typeof record.aiTitle === "string" && record.aiTitle.trim();
      if (title) this.latest = title;
      return;
    }
    if (this.firstUserMessage || record.isSidechain || messageRole(record) !== "user") return;
    const content = record.message?.content;
    if (typeof content === "string") {
      this.firstUserMessage = content.trim() || undefined;
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== "text" || typeof block.text !== "string") continue;
        const text = block.text.trim();
        if (!text) continue;
        this.firstUserMessage = text;
        break;
      }
    }
  }

  resolve(mask = false) {
    const display = (text: string) => mask ? redact(text) : text;
    // Mask the whole value before shortening a fallback, even across the cutoff.
    if (this.latest) return display(this.latest);
    if (this.firstUserMessage) return truncate(display(this.firstUserMessage), 100);
    return undefined;
  }
}

export const claudeCodeAdapter: Adapter = {
  id: "claude-code",
  async detect(input): Promise<boolean> {
    try {
      for await (const v of probeJsonl<ClaudeLine>(input)) {
        if (
          typeof v.sessionId === "string" && v.sessionId.trim() &&
          (v.type === "user" || v.type === "assistant") &&
          v.message?.role === v.type &&
          (typeof v.message.content === "string" || Array.isArray(v.message.content))
        ) return true;
      }
    } catch {
      return false;
    }
    return false;
  },
  async load(input, opts = {}): Promise<NormalizedConversation> {
    const state: LoadState = { files: 0 };
    if (opts.only || opts.excludeTools?.size) state.tools = new Map();
    const conv = await loadClaudeCode(input, opts, state);
    if (state.tools) filterTurns(conv, opts, state.tools);
    if (!opts.only && !opts.review) splitToolResults(conv);
    // Hidden files can share a line number. Keep the totals but show that example once.
    const importLoss = state.loss && {
      ...state.loss,
      locations: [...new Set(state.loss.locations.map(formatLocation))],
    };
    return { ...conv, importLoss, filteredThinking: state.filteredThinking };
  },
};

// Split only after exclusions, so a removed result doesn't divide one user
// message. Speaker filters and review already select whole messages by role.
function splitToolResults(conv: NormalizedConversation) {
  const turns: Turn[] = [];
  for (const turn of conv.turns) {
    if (turn.role !== "user" && turn.role !== "automatic summary") {
      for (const block of turn.blocks) {
        if (block.kind === "subagent") splitToolResults(block.conversation);
      }
      turns.push(turn);
      continue;
    }

    let current: Turn | undefined;
    for (const block of turn.blocks) {
      const role = block.kind === "toolResult" ? "system" : turn.role;
      if (current?.role !== role) {
        current = { ...turn, role, blocks: [] };
        turns.push(current);
      }
      current.blocks.push(block);
    }
  }
  conv.turns = turns;
}

// Block identity survives masking, even when the displayed IDs or names collide.
type ToolScope = Pick<ClaudeLine, "sessionId" | "agentId">;
type ToolBlock = Extract<Block, { kind: "toolCall" | "toolResult" }>;
type OriginalTools = Map<ToolBlock, ToolScope & { id?: string; name?: string; child?: Block }>;

interface LoadState {
  files: number;
  loss?: Omit<ImportLoss, "locations"> & { locations: LossLocation[] };
  filteredThinking?: boolean;
  tools?: OriginalTools;
}

interface LossLocation {
  source: { index: number; filtered?: NormalizedConversation };
  line: number;
}

// Only filterTurns knows which children have headings and what their numbers are.
function formatLocation({ source, line }: LossLocation): string {
  if (!source.index) return `line ${line}`;
  if (!source.filtered) return `sub-agent ${source.index} line ${line}`;
  const label = source.filtered.id ? `sub-agent ${source.filtered.id}` : "hidden sub-agent";
  return `${label} source line ${line}`;
}

export class ToolFilterError extends Error {}

// Accumulate both IDs across the call and all its results, in any record order.
// A call without metadata cannot bridge results from two different sessions.
function mergeToolScope(group: ToolScope, record: ToolScope): string | undefined {
  for (const key of ["sessionId", "agentId"] as const) {
    const value = record[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string" || !value.trim()) {
      return `Invalid ${key} on a tool call or result.`;
    }
    if (group[key] !== undefined && group[key] !== value) {
      return `Conflicting ${key} values for one tool call and its results.`;
    }
    group[key] = value;
  }
  return undefined;
}

// Unfiltered logs can be incomplete. A duplicate call or a late scope conflict
// invalidates just that ID, including any results seen before the call.
function numberToolPairs(tools: OriginalTools) {
  const calls = new Map<string, ToolScope & { blocks: ToolBlock[] } | null>();
  let callCount = 0;
  for (const [block, { id, name }] of tools) {
    if (block.kind !== "toolCall") continue;
    callCount++;
    if (typeof id !== "string" || !id.trim()) continue;
    const valid = !calls.has(id) && typeof name === "string" && name.trim();
    calls.set(id, valid ? { blocks: [] } : null);
  }
  // Keep the existing plain headings when there's only one visible call.
  if (callCount < 2) return;
  for (const [block, tool] of tools) {
    if (!tool.id) continue;
    const call = calls.get(tool.id);
    if (!call) continue;
    if (mergeToolScope(call, tool)) calls.set(tool.id, null);
    else call.blocks.push(block);
  }
  let number = 0;
  for (const call of calls.values()) {
    if (!call) continue;
    number++;
    for (const block of call.blocks) block.callNumber = number;
  }
}

function filterTurns(root: NormalizedConversation, opts: AdapterOptions, tools: OriginalTools) {
  const { only, excludeTools: names = new Set<string>() } = opts;
  const counts = { calls: 0, results: 0, subagents: 0 };
  const excludeLauncher = names.has("Task") || names.has("Agent");

  function visit(conv: NormalizedConversation, prefix = "") {
    // See all calls in this transcript before resolving even the first result.
    const calls = new Map<string, ToolScope & { omit: boolean; number?: number }>();
    let callNumber = 0;
    let childNumber = 0;
    const excludedChildren = new Set<Block>();
    for (const turn of conv.turns) {
      for (const block of turn.blocks) {
        if (block.kind !== "toolCall") continue;
        const { id, name, child } = tools.get(block) ?? {};
        if (typeof id !== "string" || !id.trim() || typeof name !== "string" || !name.trim()) {
          throw new ToolFilterError("Every tool call needs a name and a nonblank ID.");
        }
        if (calls.has(id)) throw new ToolFilterError("Duplicate tool call ID in one transcript.");
        const omit = names.has(name);
        calls.set(id, { omit, number: !omit ? ++callNumber : undefined });
        if (child && omit) excludedChildren.add(child);
      }
    }

    function keep(block: Block, role: Turn["role"]): boolean {
      if (block.kind === "toolCall" || block.kind === "toolResult") {
        const tool = tools.get(block);
        const call = tool?.id && calls.get(tool.id);
        if (!call) {
          throw new ToolFilterError("A tool result has no matching call in its transcript.");
        }
        const error = mergeToolScope(call, tool);
        if (error) throw new ToolFilterError(error);
        if (!call.omit) {
          if (only === "assistant" || callNumber > 1) block.callNumber = call.number;
          return only !== "user";
        }
        if (block.kind === "toolCall") counts.calls++;
        else counts.results++;
        return false;
      }
      if (block.kind === "subagent") {
        if (block.unassigned && excludeLauncher) {
          throw new ToolFilterError("An unassigned sub-agent could belong to an excluded launcher. Try --no-subagents.");
        }
        if (excludedChildren.has(block)) {
          counts.subagents++;
          return false;
        }
        const id = prefix + (childNumber + 1);
        visit(block.conversation, id + ".");
        if (!block.conversation.turns.length) return false;
        // Number visible children only. Use the same reference in the appendix.
        if (only) block.conversation.id = id;
        childNumber++;
        return true;
      }
      return !only || role === only;
    }

    conv.turns = conv.turns.filter((turn) => {
      turn.blocks = turn.blocks.filter((block) => keep(block, turn.role));
      if (only) {
        // A hidden launcher can still contain visible child messages. Don't
        // attribute that structural heading to either speaker.
        turn.role = turn.blocks.every((b) => b.kind === "subagent") ? "sub-agents" : only;
      }
      return turn.blocks.length > 0;
    });
  }

  visit(root);
  if (counts.calls) root.toolFilter = counts;
}

async function loadClaudeCode(
  input: JsonlInput,
  opts: AdapterOptions,
  state: LoadState,
): Promise<NormalizedConversation> {
  // Count each file once as it's read, independent of how its turns are rendered.
  const source: LossLocation["source"] = { index: state.files++ };
  function skipped(kind: "malformedLines" | "unsupportedBlocks", line: number) {
    const loss = (state.loss ??= { malformedLines: 0, unsupportedBlocks: 0, locations: [] });
    loss[kind]++;
    if (loss.locations.length < 5 && !loss.locations.some((loc) => loc.source === source && loc.line === line)) {
      loss.locations.push({ source, line });
    }
  }

  const review = opts.review === true;
  const includeSubagents = !review && (opts.includeSubagents ?? true);
  const includeThinking = !review && (opts.includeThinking ?? true);
  const doRedact = review || opts.redact;
  const scrub = (s: string) => doRedact && typeof s === "string" ? redact(s) : s;
  // Filters need the whole tree. Otherwise resolve and discard raw IDs per file.
  const tools: OriginalTools = state.tools ?? new Map();

  function toolResult(cb: AnyContentBlock, record: ClaudeLine): Block {
    // Keep nested content opaque, even if a tool quotes another message.
    const result: Block = {
      kind: "toolResult",
      toolCallId: scrub(cb.tool_use_id ?? ""),
      output: scrub(stringifyToolResult(cb.content)),
      isError: cb.is_error === true,
    };
    tools.set(result, { id: cb.tool_use_id, sessionId: record.sessionId, agentId: record.agentId });
    return result;
  }

  const sessionId = typeof input === "string" ? basename(input, ".jsonl") : "stdin";
  const displayId = scrub(sessionId);
  const subagentsDir = typeof input === "string" ? join(dirname(input), sessionId, "subagents") : undefined;

  const turns: Turn[] = [];
  let sawMessage = false;
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let model: string | undefined;
  const title = new ClaudeTitle();
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  // Match exact, unredacted descriptions within this parent only. A second
  // child or call makes a description ambiguous (null) for the entire file.
  type Subagent = Extract<Block, { kind: "subagent" }>;
  const candidates = new Map<string, { child: Subagent; call?: ToolBlock } | null>();
  const unassigned = new Set<Subagent>();
  if (includeSubagents && subagentsDir && existsSync(subagentsDir)) {
    const subagentEntries = await readdir(subagentsDir).catch(() => [] as string[]);
    // File order controls only the presentation of unassigned children.
    const jsonls = subagentEntries.filter((f) => f.endsWith(".jsonl")).sort();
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
      const displayDescription = opts.only ? undefined : description && scrub(description);
      if (!subConv.title && displayDescription) subConv.title = displayDescription;
      const block: Subagent = {
        kind: "subagent",
        conversation: subConv,
        agentType: opts.only ? undefined : agentType,
        description: displayDescription,
      };
      // Even a filtered-out file can make a sibling's description ambiguous.
      const hasTurns = subConv.turns.length > 0;
      if (description?.trim()) {
        const unique = !candidates.has(description);
        candidates.set(description, unique ? { child: block } : null);
      }
      if (hasTurns) unassigned.add(block);
    }
  }

  // Walk lines and build turns. We do NOT try to reconstruct the parentUuid
  // tree — Claude Code already writes lines in chronological/reply order, so
  // appending in order produces the correct narrative.
  for await (const line of readJsonlLines<ClaudeLine>(input)) {
    if (line.error) skipped("malformedLines", line.lineNumber);
    if (line.value === null) continue;
    const v = line.value;

    // Keep the recorded role within each transcript, including child files
    // marked as sidechains. Only review is restricted to parent dialogue.
    if (review || opts.only) {
      if (v.isMeta || v.isCompactSummary || (v.type !== "user" && v.type !== "assistant")) continue;
      if (review && (v.isSidechain || v.agentId)) continue;
      if (v.message?.role !== v.type) {
        if (opts.only && (v.message?.role === "user" || v.message?.role === "assistant")) {
          throw new ToolFilterError("Conflicting record type and message role. Check the Claude Code transcript.");
        }
        continue;
      }
    }

    if (!cwd && v.cwd) cwd = scrub(v.cwd);
    if (!gitBranch && v.gitBranch) gitBranch = scrub(v.gitBranch);
    const timestamp = opts.only ? undefined : v.timestamp && scrub(v.timestamp);
    if (timestamp) {
      if (!startedAt) startedAt = timestamp;
      endedAt = timestamp;
    }

    if (!review && !opts.only) title.observe(v);
    if (v.type === "ai-title") continue;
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
    const role = messageRole(v);
    if (!msg || !role) continue;
    if (typeof msg.content !== "string" && !Array.isArray(msg.content)) {
      skipped("unsupportedBlocks", line.lineNumber);
      continue;
    }
    sawMessage = true;
    const uuid = opts.only ? undefined : v.uuid && scrub(v.uuid);
    const blocks: Block[] = [];

    if (role === "assistant") {
      if (!model && msg.model) model = scrub(msg.model);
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
          } else if (opts.only && cb?.type === "tool_result") {
            blocks.push(toolResult(cb, v));
          } else if (cb?.type === "tool_use") {
            if (review) continue;
            const id = scrub(cb.id ?? "");
            const name = scrub(cb.name ?? "tool");
            const input = doRedact ? redactDeep(cb.input) : cb.input;
            const call: Block = { kind: "toolCall", id, name, input };
            tools.set(call, { id: cb.id, name: cb.name, sessionId: v.sessionId, agentId: v.agentId });
            blocks.push(call);
            if (
              candidates.size && (name === "Task" || name === "Agent") &&
              cb.input && typeof cb.input === "object"
            ) {
              const desc = (cb.input as { description?: unknown }).description;
              if (typeof desc === "string") {
                const candidate = candidates.get(desc);
                if (opts.only && (candidate === null || candidate?.call)) {
                  throw new ToolFilterError("Ambiguous sub-agent launcher description. Try --no-subagents.");
                }
                if (candidate?.call) candidates.set(desc, null);
                else if (candidate) candidate.call = call;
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
    } else {
      if (Array.isArray(msg.content)) {
        for (const cb of msg.content) {
          if (cb?.type === "tool_result") {
            if (review) continue;
            blocks.push(toolResult(cb, v));
          } else if (cb?.type === "text" && typeof cb.text === "string") {
            if (cb.text.trim()) {
              const text = scrub(cb.text);
              blocks.push({ kind: "text", text });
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
    }
    if (blocks.length > 0) {
      turns.push({ role, blocks, timestamp, uuid });
    }
  }

  if (!state.tools) numberToolPairs(tools);

  // A later turn can invalidate an earlier match. Attach by block identity
  // only after seeing every call, even if IDs or masked descriptions collide.
  const matches = new Map<Block, Subagent>();
  for (const candidate of candidates.values()) {
    if (!candidate?.call || !candidate.child.conversation.turns.length) continue;
    matches.set(candidate.call, candidate.child);
    const tool = state.tools?.get(candidate.call);
    if (tool) tool.child = candidate.child;
    unassigned.delete(candidate.child);
  }
  if (matches.size) {
    for (const turn of turns) {
      if (turn.role !== "assistant") continue;
      turn.blocks = turn.blocks.flatMap((block) => {
        const child = matches.get(block);
        return child ? [block, child] : block;
      });
    }
  }
  if (unassigned.size) {
    turns.push({
      role: "system",
      blocks: Array.from(unassigned, (child) => ({ ...child, unassigned: true })),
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

  if (opts.only) {
    if (source.index === 0 && !sawMessage) {
      throw new ToolFilterError("Expected a Claude Code file or stream with user or assistant messages.");
    }
    // Never derive a filtered title, filename or PDF properties from the source.
    const title = opts.only === "user" ? "User only" : "Assistant only";
    // Leave child IDs blank until a visible child gets its PDF number.
    const id = source.index ? "" : `${opts.only}-only`;
    source.filtered = { id, title, agent: "claude-code", only: opts.only, turns };
    return source.filtered;
  }

  return {
    id: displayId,
    title: title.resolve(doRedact) ?? displayId,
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
