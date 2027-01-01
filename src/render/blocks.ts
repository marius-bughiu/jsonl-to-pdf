import type { Block, NormalizedConversation, Turn } from "../model/ir.js";
import { reserveContents, type Contents } from "./contents.js";
import {
  contentWidth,
  ensureSpace,
  flowCode,
  flowProse,
  hrule,
  layoutText,
  lineHeight,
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
  toc?: boolean;
}

const COMPACT_TOOL_LINES = 30;

type BeforeHeading = (height: number) => void;

function drawHeading(
  doc: Doc, theme: Theme, role: Turn["role"], indent: number,
  timeHeight: number, firstHeight: number, contents?: Contents, messageNumber?: number,
  beforeHeading?: BeforeHeading,
): number {
  const palette = theme.palette;
  const label = role.toUpperCase() as Uppercase<Turn["role"]>;
  const fg =
    role === "user"
      ? palette.userFg
      : role === "assistant"
        ? palette.assistantFg
        : palette.systemFg;
  const h = doc.font(fonts.bodyBold).fontSize(theme.fontSize.small).currentLineHeight() + 6;
  const heading = h + 4 + timeHeight;
  const needed = heading + firstHeight;
  // If the leading whitespace cannot fit on a fresh page, keep just the heading and time together.
  const reserved = needed <= theme.page.height - theme.page.margin * 2 ? needed : heading;
  beforeHeading?.(reserved);
  ensureSpace(doc, theme, reserved);
  // Only now do we know which page will contain the heading.
  doc.font(fonts.bodyBold).fontSize(theme.fontSize.small).fillColor(fg);
  const bodyX = theme.page.margin + indent;
  const y = doc.y;

  function drawLabel(text: string, x: number, top: number): void {
    if (contents) {
      // PDFKit's text destination follows the inset label and can hide the body at high zoom.
      // @types/pdfkit omits addNamedDestination.
      const pdf = doc as Doc & {
        addNamedDestination(name: string, type: "XYZ", left: number, top: number, zoom: null): void;
      };
      pdf.addNamedDestination(text, "XYZ", bodyX, top, null);
    }
    doc.text(text, x, top, { lineBreak: false });
  }

  // Share the first heading line with the role so it costs no extra body space.
  let messageX = bodyX;
  if (!messageNumber || messageNumber === 1) {
    const text = contents ? contents.record(label) : label;
    const w = doc.widthOfString(text) + 12;
    doc.save();
    doc.roundedRect(bodyX, y, w, h, 3).fillOpacity(0.12).fill(fg).fillOpacity(1);
    doc.restore();
    doc.font(fonts.bodyBold).fontSize(theme.fontSize.small).fillColor(fg);
    drawLabel(text, bodyX + 6, y + 3);
    messageX += w + 8;
  }
  if (messageNumber) {
    const text = `Message ${messageNumber}`;
    contents?.recordMessage(text);
    doc.fontSize(theme.fontSize.body).fillColor(palette.accent);
    drawLabel(text, messageX, y + 2);
  }
  doc.y = y + h + 4;
  return y;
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

function drawImage(doc: Doc, theme: Theme, data: Buffer, box: Box, startTurn: (height: number) => void): void {
  const images = doc as Doc & {
    openImage(data: Buffer): OpenedImage;
    image(src: OpenedImage, x: number, y: number, options: { height: number }): Doc;
  };
  const image = images.openImage(data);
  const { width, height, orientation = 1 } = image;
  const maxWidth = box.width - 20;
  if (![width, height].every((n) => Number.isFinite(n) && n > 0) || maxWidth <= 0) {
    throw new Error("Invalid image dimensions");
  }

  // PDFKit swaps the displayed axes for EXIF orientations 5–8.
  const aspect = orientation > 4 ? height / width : width / height;
  const fittedHeight = Math.min(320, maxWidth / aspect);
  const needed = fittedHeight + theme.spacing.paragraph;
  startTurn(needed);
  ensureSpace(doc, theme, needed, box.beforePageBreak);
  const top = doc.y;
  images.image(image, box.x, top, { height: fittedHeight });
  // PDFKit can move the cursor for some orientations. The attachment's
  // regular paragraph spacer follows this image in renderBlocks.
  doc.y = top + fittedHeight;
}

// Keep at least half the text column available, even in very deep trees.
function subagentIndent(theme: Theme, depth: number): number {
  return Math.min(depth * 14, contentWidth(theme) / 2);
}

// Split only for layout, after selection and any masking. Never look for a
// closing fence in a sibling block or a different message.
function splitFences(block: Block): Block[] {
  if (block.kind !== "text" || !block.text.includes("```")) return [block];
  const lines = block.text.split(/\r\n?|\n/);
  const parts: Block[] = [];
  let start = 0;
  let open: { index: number; marker: string; tag: string } | undefined;
  for (const [i, line] of lines.entries()) {
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (!marker) continue;
    const tag = line.slice(marker.length).trim();
    if (tag.includes(marker[0])) continue; // Inline backticks on the same line.
    // A second tagged opener leaves the earlier unmatched one in prose.
    if (!open || (marker === "```" && open.marker === marker && tag)) {
      open = { index: i, marker, tag };
      continue;
    }
    if (marker !== open.marker || tag) continue;
    // Track longer and tilde fences so examples inside them stay literal.
    if (marker === "```" && (!open.tag || /^[a-zA-Z0-9][\w.+#-]{0,31}$/.test(open.tag))) {
      if (start < open.index) parts.push({ kind: "text", text: lines.slice(start, open.index).join("\n") });
      parts.push({ kind: "code", lang: open.tag, text: lines.slice(open.index + 1, i).join("\n") });
      start = i + 1;
    }
    open = undefined;
  }
  if (!start) return [block];
  const tail = lines.slice(start).join("\n");
  if (tail) parts.push({ kind: "text", text: tail });
  return parts;
}

export function renderBlocks(
  doc: Doc,
  theme: Theme,
  source: Block[],
  { beforeHeading, ...opts }: RenderOptions & { beforeHeading?: BeforeHeading },
  depth: number,
  role?: Turn["role"],
  timestamp?: string,
  contents?: Contents,
  messageNumber?: number,
): void {
  const indent = subagentIndent(theme, depth);
  const styles = styleFor(theme);
  const blocks = source.flatMap(splitFences);
  let startY = doc.y;
  // Draw only the current turn's own content, one page at a time. A child
  // has its own guide, even when both turns share the maximum indent.
  function finishGuide(): void {
    const height = doc.y - startY - 2;
    if (depth && height > 0) {
      doc.save();
      doc.rect(theme.page.margin + indent - 8, startY, 2, height).fill(theme.palette.subagentRule);
      doc.restore();
    }
    startY = theme.page.margin;
  }

  const plain = { ...bareBox(theme, indent), beforePageBreak: finishGuide };
  const padded = { ...plain, paddingX: 10, paddingY: 8 };
  const label = { ...padded, paddingY: 4 };
  const labelStyle: TextStyle = { ...styles.code, font: "bodyBold", size: theme.fontSize.small };

  // A fence can leave a whitespace-only paragraph before it. Delay the heading
  // and its destination until the first visible line's position is known.
  const leading: ReturnType<typeof layoutText>[] = [];
  let pendingRole = role;
  function startTurn(firstHeight: number): void {
    if (!pendingRole) return;
    const time = timestamp
      ? layoutText(doc, theme, plain, { ...styles.bodyMuted, font: "bodyItalic" }, formatTs(timestamp))
      : undefined;
    const gaps = leading.reduce((sum, block) => sum + block.height + theme.spacing.paragraph, 0);
    startY = drawHeading(doc, theme, pendingRole, indent, time?.height ?? 0, gaps + firstHeight,
      contents, messageNumber, beforeHeading);
    pendingRole = undefined;
    time?.draw();
    for (const block of leading) {
      block.draw();
      spacer(doc, theme, theme.spacing.paragraph);
    }
  }

  let inUnassignedGroup = false;
  for (const [i, block] of blocks.entries()) {
    if (block.kind === "reasoning" && !opts.includeThinking) continue;
    if (block.kind === "subagent" && opts.subagentMode === "none") continue;
    if (block.kind === "text" || block.kind === "reasoning" || block.kind === "code") {
      const tag = block.kind === "code" && block.lang ? layoutText(doc, theme, label, labelStyle, block.lang) : undefined;
      const box = block.kind === "text" ? plain : padded;
      const style = block.kind === "text" ? styles.body : styles[block.kind];
      const text = layoutText(doc, theme, box, style, block.text, block.kind === "code" ? "code" : "prose");
      if (pendingRole && !tag && text.firstVisibleHeight === undefined) {
        leading.push(text);
        continue;
      }
      startTurn((tag?.height ?? 0) + (text.firstVisibleHeight ?? text.height));
      if (tag) {
        ensureSpace(doc, theme, tag.height + padded.paddingY * 2 + lineHeight(styles.code), finishGuide);
        tag.draw();
      }
      text.draw();
      spacer(doc, theme, theme.spacing.paragraph);
      continue;
    }

    // Results, images and inline children measure their own first visible content.
    if (block.kind !== "toolResult" && block.kind !== "attachment" && block.kind !== "subagent") {
      startTurn(lineHeight(styles.body));
    }
    switch (block.kind) {
      case "toolCall": {
        const number = block.callNumber ? ` · #${block.callNumber}` : "";
        flowProse(doc, theme, plain, styles.toolHeader, `Tool: ${block.name}${number}`);
        spacer(doc, theme, 2);
        const inputText = stringifyInput(block.input);
        if (inputText.trim()) {
          flowCode(
            doc,
            theme,
            padded,
            { ...styles.toolBody, bg: theme.palette.toolBg },
            maybeTrim(inputText, opts.compact),
            "toolInput",
          );
        }
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "toolResult": {
        const title = block.isError ? "Result (error)" : "Result";
        const number = block.callNumber ? ` · #${block.callNumber}` : "";
        const output = layoutText(doc, theme, padded, block.isError ? styles.toolError : styles.toolBody,
          maybeTrim(block.output || "(empty)", opts.compact), "toolResult");
        startTurn(lineHeight(styles.toolHeader) + 2 + (output.firstVisibleHeight ?? output.height));
        flowProse(doc, theme, plain,
          { ...styles.toolHeader, color: theme.palette.muted }, title + number);
        spacer(doc, theme, 2);
        output.draw();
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
            drawImage(doc, theme, buf, plain, startTurn);
          } catch {
            startTurn(lineHeight(styles.bodyMuted));
            flowProse(
              doc,
              theme,
              plain,
              styles.bodyMuted,
              `[image attachment: ${block.mime}]`,
            );
          }
        } else {
          startTurn(lineHeight(styles.bodyMuted));
          flowProse(
            doc,
            theme,
            plain,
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
          plain,
          styles.marker,
          `— ${block.label}${block.detail ? `: ${block.detail}` : ""}`,
        );
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
      case "subagent": {
        const reference = opts.subagentMode === "appendix";
        if (reference) startTurn(lineHeight(styles.body));
        if (block.unassigned) {
          if (!inUnassignedGroup) {
            const heading = reference ? "Unassigned sub-agents (see appendix)" : "Unassigned sub-agents";
            const title = layoutText(doc, theme, plain, styles.toolHeader, heading);
            if (pendingRole) leading.push(title);
            else {
              title.draw();
              spacer(doc, theme, theme.spacing.paragraph);
            }
            inUnassignedGroup = true;
          }
          if (reference) break;
        }
        if (reference) {
          // Just leave a small reference; the appendix walker will render it.
          flowProse(
            doc,
            theme,
            plain,
            styles.bodyMuted,
            `${subagentLabel(block)} (see appendix)`,
          );
          spacer(doc, theme, theme.spacing.paragraph);
          break;
        }
        renderSubagentInline(doc, theme, block, opts, depth + 1, (height) => {
          startTurn(height);
          finishGuide();
        });
        // A chain of final children needs just one gap before the next block.
        if (depth === 0 || i + 1 < blocks.length) {
          spacer(doc, theme, theme.spacing.paragraph + theme.spacing.block);
        }
        startY = doc.y;
        break;
      }
      case "custom": {
        flowProse(
          doc,
          theme,
          plain,
          styles.bodyMuted,
          `[${block.adapterId} block]`,
        );
        spacer(doc, theme, theme.spacing.paragraph);
        break;
      }
    }
  }
  startTurn(0);
  finishGuide();
}

function subagentLabel(block: Extract<Block, { kind: "subagent" }>): string {
  if (block.conversation.only) return `Sub-agent ${block.conversation.id}`;
  return `Sub-agent: ${block.agentType ?? "agent"}${block.description ? ` — ${block.description}` : ""}`;
}

function renderSubagentInline(
  doc: Doc,
  theme: Theme,
  block: Block & { kind: "subagent" },
  opts: RenderOptions,
  depth: number,
  startParent: BeforeHeading,
): void {
  const p = theme.palette;
  const subIndent = subagentIndent(theme, depth);

  const level = subIndent === contentWidth(theme) / 2 ? `Level ${depth} · ` : "";
  const note = block.conversation.only === "user" ? " · Prompts may come from the parent agent." : "";
  const badgeText = level + subagentLabel(block) + note;
  const badge = layoutText(doc, theme, { ...bareBox(theme, subIndent), paddingX: 6, paddingY: 3 },
    { font: "bodyBold", size: theme.fontSize.small, color: p.subagentBadgeFg, bg: p.subagentBadgeBg },
    badgeText);

  // Measure through the first visible line before placing the parent destination or badge.
  function drawBadge(firstHeight: number): void {
    const needed = badge.height + 4 + firstHeight;
    startParent(needed);
    // A sibling or appendix entry may have no pending parent heading.
    if (needed <= theme.page.height - theme.page.margin * 2) ensureSpace(doc, theme, needed);
    badge.draw();
    spacer(doc, theme, 4);
  }

  for (const [i, turn] of block.conversation.turns.entries()) {
    if (i > 0) spacer(doc, theme, theme.spacing.paragraph);
    const options = i === 0 ? { ...opts, beforeHeading: drawBadge } : opts;
    renderBlocks(doc, theme, turn.blocks, options, depth, turn.role);
  }
}

export function renderConversation(
  doc: Doc,
  theme: Theme,
  conv: NormalizedConversation,
  opts: RenderOptions,
): void {
  // Count completed messages before a fenced snippet can split one into several blocks.
  const [first] = conv.turns;
  const messageCount = conv.turns.length === 1 && first.messagePerBlock && first.blocks.length > 1
    ? first.blocks.length : 0;
  const contents = opts.toc ? reserveContents(doc, theme, conv, messageCount) : undefined;
  renderCover(doc, theme, conv);

  for (const turn of conv.turns) {
    if (messageCount) {
      for (const [i, block] of turn.blocks.entries()) {
        renderBlocks(doc, theme, [block], opts, 0, turn.role, turn.timestamp, contents, i + 1);
      }
    } else {
      renderBlocks(doc, theme, turn.blocks, opts, 0, turn.role, turn.timestamp, contents);
    }
    hrule(doc, theme, theme.palette.rule, 4);
  }

  if (opts.subagentMode === "appendix") {
    renderAppendix(doc, theme, conv, opts);
  }
  contents?.finish();
}

function renderCover(doc: Doc, theme: Theme, conv: NormalizedConversation): void {
  const p = theme.palette;
  const box = bareBox(theme, 0);
  if (conv.importLoss) {
    flowProse(doc, theme, box, { font: "bodyBold", size: theme.fontSize.h1, color: p.accent },
      "Incomplete import. Some content was skipped.");
    spacer(doc, theme, 6);
  }
  if (conv.toolFilter) {
    const { calls, results, subagents } = conv.toolFilter;
    const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;
    let notice = `Tool filter removed ${count(calls, "call")} and ${count(results, "result")}.`;
    if (subagents) notice += ` Also omitted ${count(subagents, "sub-agent")} with all nested transcripts.`;
    flowProse(doc, theme, box, { font: "bodyBold", size: theme.fontSize.body, color: p.accent },
      notice);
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
