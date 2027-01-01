export type Block =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "toolCall"; id: string; name: string; input: unknown; callNumber?: number }
  | { kind: "toolResult"; toolCallId: string; output: string; isError?: boolean; callNumber?: number }
  | { kind: "attachment"; mime: string; name?: string; data: Uint8Array | string }
  | {
      kind: "subagent";
      conversation: NormalizedConversation;
      agentType?: string;
      description?: string;
      unassigned?: boolean;
    }
  | { kind: "marker"; label: string; detail?: string }
  | { kind: "custom"; adapterId: string; data: unknown };

export type Speaker = "user" | "assistant";
export type Role = Speaker | "system" | "automatic summary" | "sub-agents";

export interface Turn {
  role: Role;
  blocks: Block[];
  /** Each source block is a separate completed message within this turn. */
  messagePerBlock?: boolean;
  timestamp?: string;
  uuid?: string;
}

export interface ImportLoss {
  malformedLines: number;
  unsupportedBlocks: number;
  /** Bounded examples from the parent and enabled sub-agents, without file names or input text. */
  locations: string[];
}

export interface NormalizedConversation {
  id: string;
  title?: string;
  agent?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  turns: Turn[];
  importLoss?: ImportLoss;
  filteredThinking?: boolean;
  only?: Speaker;
  toolFilter?: { calls: number; results: number; subagents: number };
}
