import type { Block, NormalizedConversation, Turn } from "../model/ir.js";
import {
  contentWidth,
  ensureSpace,
  flowCode,
  flowProse,
  hrule,
  spacer,
  type Box,
  type Doc,
  type TextStyle,
} from "./flow.js";
import { fonts } from "./fonts.js";
import type { Theme } from "./theme.js";

export interface RenderOptions {
  compact: boolean;
  includeThinking: boolean;
  subagentMode: "inline" | "appendix" | "none";
}

const COMPACT_TOOL_LINES = 30;

function rolePill(doc: Doc, theme: Theme, role: Turn["role"], indent = 0): void {
  const palette = theme.palette;
  const text =
    role === "user" ? "USER" : role === "assistant" ? "ASSISTANT" : "SYSTEM";
  const fg =
    role === "user"
      ? palette.userFg
      : role === "assistant"
        ? palette.assistantFg
        : palette.systemFg;
  doc.font(fonts.bodyBold).fontSize(theme.fontSize.small).fillColor(fg);
  const w = doc.widthOfString(text) + 12;
  const h = doc.currentLineHeight() + 6;
  ensureSpace(doc, theme, h + 4 + theme.fontSize.body * 1.35);
  const x = theme.page.margin + indent;
  const y = doc.y;
  doc.save();
  doc.roundedRect(x, y, w, h, 3).fillOpacity(0.12).fill(fg).fillOpacity(1);
  doc.restore();
  doc.font(fonts.bodyBold).fontSize(theme.fontSize.small).fillColor(fg);
  doc.text(text, x + 6, y + 3, { lineBreak: false });
  doc.y = y + h + 4;
}

function turnBox(theme: Theme, indent: number): Box {
  return {
    x: theme.page.margin + indent,
    width: contentWidth(theme) - indent,
    paddingX: 10,
    paddingY: 8,
  };
}

function bareBox(theme: Theme, indent: number): Box {
  return {
    x: theme.page.margin + indent,
    width: contentWidth(theme) - indent,
    paddingX: 0,
    paddingY: 0,
  };
}

function styleFor(theme: Theme): {
  body: TextStyle;
  bodyMuted: TextStyle;
  reasoning: TextStyle;
  code: TextStyle;
  toolHeader: TextStyle;
  toolBody: TextStyle;
  toolError: TextStyle;
  marker: TextStyle;
} {
  const p = theme.palette;
  return {
    body: { font: "body", size: theme.fontSize.body, color: p.fg },
    bodyMuted: { font: "body", size: theme.fontSize.small, color: p.muted },
    reasoning: {
      font: "bodyItalic",
      size: theme.fontSize.body - 0.5,
      color: p.reasoningFg,
      bg: p.reasoningBg,
      leftRule: p.muted,
      leftRuleWidth: 2,
      textIndent: 8,
    },
    code: {
      font: "mono",
      size: theme.fontSize.mono,
      color: p.codeFg,
      bg: p.codeBg,
    },
    toolHeader: {
      font: "bodyBold",
      size: theme.fontSize.small,
      color: p.toolHeaderFg,
    },
    toolBody: {
      font: "mono",
      size: theme.fontSize.mono,
      color: p.fg,
      bg: p.toolResultBg,
    },
    toolError: {
      font: "mono",
      size: theme.fontSize.mono,
      color: p.fg,
      bg: p.errorBg,
      leftRule: p.errorBorder,
      leftRuleWidth: 2,
      textIndent: 8,
    },
    marker: {
      font: "bodyItalic",
      size: theme.fontSize.small,
      color: p.muted,
    },
  };
}

function maybeTrim(text: string, compact: boolean, lines = COMPACT_TOOL_LINES): string {
  if (!compact) return text;
  const all = text.split(/\r?\n/);
  if (all.length <= lines) return text;
  const head = all.slice(0, lines);
  return head.join("\n") + `\n… [+${all.length - lines} lines truncated, --compact]`;
}

function stringifyInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

// PDFKit accepts the result of openImage directly, but @types/pdfkit omits
// both openImage and that image overload.
interface OpenedImage {
  width: number;
  height: number;
  orientation?: number;
}

function drawImage(doc: Doc, theme: Theme, data: Buffer, indent: number): void {
  const images = doc as Doc & {
    openImage(data: Buffer): OpenedImage;
    image(src: OpenedImage, x: number, y: number, options: { height: number }): Doc;
  };
  const image = images.openImage(data);
  const { width, height, orientation = 1 } = image;
  const maxWidth = contentWidth(theme) - indent - 20;
  if (![width, height].every((n) => Number.isFinite(n) && n > 0) || maxWidth <= 0) {
    throw new Error("Invalid image dimensions");
  }

  // PDFKit swaps the displayed axes for EXIF orientations 5–8.
  const aspect = orientation > 4 ? height / width : width / height;
  const fittedHeight = Math.min(320, maxWidth / aspect);
  ensureSpace(doc, theme, fittedHeight + theme.spacing.paragraph);
  const top = doc.y;
  images.image(image, theme.page.margin + indent, top, { height: fittedHeight });
  // PDFKit can move the cursor for some orientations. The attachment's
  // regular paragraph spacer follows this image in renderBlocks.
  doc.y = top + fittedHeight;
}

// Keep at least half the text column available, even in very deep trees.
function subagentIndent(theme: Theme, depth: number): number {
  return Math.min(depth * 14, contentWidth(theme) / 2);
}

export function renderBlocks(
  doc: Doc,
  theme: Theme,
  blocks: Block[],
  opts: RenderOptions,
  depth: number,
): void {
  const indent = subagentIndent(theme, depth);
  const styles = styleFor(theme);
  let inUnassignedGroup = false;
  for (const block of blocks) {
    switch (block.kind) {
      case "text": {
        flowProse(doc, theme, bareBox(theme, indent), styles.body, block.text);
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "reasoning": {
        if (!opts.includeThinking) break;
        flowProse(doc, theme, turnBox(theme, indent), styles.reasoning, block.text);
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "code": {
        flowCode(doc, theme, turnBox(theme, indent), styles.code, block.text);
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "toolCall": {
        flowProse(doc, theme, bareBox(theme, indent), styles.toolHeader, `Tool: ${block.name}`);
        spacer(doc, theme, 2);
        const inputText = stringifyInput(block.input);
        if (inputText.trim()) {
          flowCode(
            doc,
            theme,
            turnBox(theme, indent),
            { ...styles.toolBody, bg: theme.palette.toolBg },
            maybeTrim(inputText, opts.compact),
          );
        }
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "toolResult": {
        flowProse(doc, theme, bareBox(theme, indent),
          { ...styles.toolHeader, color: theme.palette.muted }, block.isError ? "Result (error)" : "Result");
        spacer(doc, theme, 2);
        const text = block.output || "(empty)";
        flowCode(
          doc,
          theme,
          turnBox(theme, indent),
          block.isError ? styles.toolError : styles.toolBody,
          maybeTrim(text, opts.compact),
          "toolResult",
        );
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "attachment": {
        if (block.mime.startsWith("image/")) {
          try {
            const buf =
              typeof block.data === "string"
                ? Buffer.from(block.data, "base64")
                : Buffer.from(block.data);
            drawImage(doc, theme, buf, indent);
          } catch {
            flowProse(
              doc,
              theme,
              bareBox(theme, indent),
              styles.bodyMuted,
              `[image attachment: ${block.mime}]`,
            );
          }
        } else {
          flowProse(
            doc,
            theme,
            bareBox(theme, indent),
            styles.bodyMuted,
            `[attachment: ${block.mime}${block.name ? ` (${block.name})` : ""}]`,
          );
        }
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "marker": {
        flowProse(
          doc,
          theme,
          bareBox(theme, indent),
          styles.marker,
          `— ${block.label}${block.detail ? `: ${block.detail}` : ""}`,
        );
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "subagent": {
        if (opts.subagentMode === "none") break;
        if (block.unassigned) {
          const reference = opts.subagentMode === "appendix";
          if (!inUnassignedGroup) {
            const heading = reference ? "Unassigned sub-agents (see appendix)" : "Unassigned sub-agents";
            flowProse(doc, theme, bareBox(theme, indent), styles.toolHeader, heading);
            spacer(doc, theme, theme.spacing.paragraph);
            inUnassignedGroup = true;
          }
          if (reference) break;
        }
        if (opts.subagentMode === "appendix") {
          // Just leave a small reference; the appendix walker will render it.
          flowProse(
            doc,
            theme,
            bareBox(theme, indent),
            styles.bodyMuted,
            `Sub-agent: ${block.agentType ?? "agent"}${block.description ? ` — ${block.description}` : ""} (see appendix)`,
          );
          spacer(doc, theme, theme.spacing.paragraph);
          break;
        }
        renderSubagentInline(doc, theme, block, opts, depth + 1);
        break;
      }
      case "custom": {
        flowProse(
          doc,
          theme,
          bareBox(theme, indent),
          styles.bodyMuted,
          `[${block.adapterId} block]`,
        );
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
    }
  }
}

function renderSubagentInline(
  doc: Doc,
  theme: Theme,
  block: Block & { kind: "subagent" },
  opts: RenderOptions,
  depth: number,
): void {
  const p = theme.palette;
  const subIndent = subagentIndent(theme, depth);

  const level = subIndent === contentWidth(theme) / 2 ? `Level ${depth} · ` : "";
  const badgeText = `${level}Sub-agent: ${block.agentType ?? "agent"}${block.description ? ` — ${block.description}` : ""}`;
  flowProse(doc, theme, { ...bareBox(theme, subIndent), paddingX: 6, paddingY: 3 },
    { font: "bodyBold", size: theme.fontSize.small, color: p.subagentBadgeFg, bg: p.subagentBadgeBg },
    badgeText);
  spacer(doc, theme, 4);

  // Recurse turns with a left rule indicator
  for (const turn of block.conversation.turns) {
    renderSubagentTurn(doc, theme, turn, opts, depth);
  }
  spacer(doc, theme, theme.spacing.block);
}

function renderSubagentTurn(
  doc: Doc,
  theme: Theme,
  turn: Turn,
  opts: RenderOptions,
  depth: number,
): void {
  const indent = subagentIndent(theme, depth);
  const startPage = doc.page;
  const startY = doc.y;
  rolePill(doc, theme, turn.role, indent);
  renderBlocks(doc, theme, turn.blocks, opts, depth);
  // A nested turn can span pages. Never reuse a previous page's coordinates.
  const top = doc.page === startPage ? startY : theme.page.margin;
  const ruleX = theme.page.margin + indent - 8;
  doc.save();
  doc.rect(ruleX, top, 2, Math.max(2, doc.y - top - 2)).fill(theme.palette.subagentRule);
  doc.restore();
  spacer(doc, theme, theme.spacing.paragraph);
}

export function renderConversation(
  doc: Doc,
  theme: Theme,
  conv: NormalizedConversation,
  opts: RenderOptions,
): void {
  // Cover
  renderCover(doc, theme, conv);

  for (const turn of conv.turns) {
    rolePill(doc, theme, turn.role);
    if (turn.timestamp) {
      flowProse(doc, theme, bareBox(theme, 0),
        { font: "bodyItalic", size: theme.fontSize.small, color: theme.palette.muted },
        formatTs(turn.timestamp));
    }
    renderBlocks(doc, theme, turn.blocks, opts, 0);
    hrule(doc, theme, theme.palette.rule, 4);
  }

  if (opts.subagentMode === "appendix") {
    renderAppendix(doc, theme, conv, opts);
  }
}

function renderCover(doc: Doc, theme: Theme, conv: NormalizedConversation): void {
  const p = theme.palette;
  const box = bareBox(theme, 0);
  if (conv.importLoss) {
    flowProse(doc, theme, box, { font: "bodyBold", size: theme.fontSize.h1, color: p.accent },
      "Incomplete import. Some content was skipped.");
    spacer(doc, theme, 6);
  }
  flowProse(doc, theme, box, { font: "bodyBold", size: theme.fontSize.title, color: p.fg },
    conv.title || conv.id);
  spacer(doc, theme, 6);
  const meta: string[] = [];
  if (conv.agent) meta.push(`agent: ${conv.agent}`);
  if (conv.model) meta.push(`model: ${conv.model}`);
  if (conv.cwd) meta.push(`cwd: ${conv.cwd}`);
  if (conv.gitBranch) meta.push(`branch: ${conv.gitBranch}`);
  if (conv.startedAt) meta.push(`started: ${formatTs(conv.startedAt)}`);
  if (conv.endedAt && conv.endedAt !== conv.startedAt) meta.push(`ended: ${formatTs(conv.endedAt)}`);
  meta.push(`turns: ${conv.turns.length}`);
  flowProse(doc, theme, box, { font: "body", size: theme.fontSize.small, color: p.muted },
    meta.join("  ·  "));
  spacer(doc, theme, theme.fontSize.small + 6);
  hrule(doc, theme, p.rule, 8);
}

function renderAppendix(
  doc: Doc,
  theme: Theme,
  conv: NormalizedConversation,
  opts: RenderOptions,
): void {
  // Inline rendering already walks descendants. Only start at direct children.
  const subs = conv.turns.flatMap((turn) => turn.blocks.filter((b) => b.kind === "subagent"));
  if (subs.length === 0) return;
  doc.addPage();
  doc.font(fonts.bodyBold).fontSize(theme.fontSize.h1).fillColor(theme.palette.fg);
  doc.text("Appendix — Sub-agents", theme.page.margin, doc.y);
  doc.y += theme.fontSize.h1 + 6;
  renderBlocks(doc, theme, subs, { ...opts, subagentMode: "inline" }, 0);
}

function formatTs(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
  } catch {
    return iso;
  }
}
