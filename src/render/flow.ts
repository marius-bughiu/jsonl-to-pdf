import type PDFDocument from "pdfkit";
import { drawCodeLine, fonts, printableText } from "./fonts.js";
import type { Theme } from "./theme.js";

export type Doc = InstanceType<typeof PDFDocument>;

export interface TextStyle {
  font: keyof typeof fonts;
  size: number;
  color: string;
  /** Background fill behind text lines. */
  bg?: string;
  /** Border color drawn as a left rule. */
  leftRule?: string;
  /** Width of the left rule in points. */
  leftRuleWidth?: number;
  /** Indent (in points) from `box.x` for text. The box itself is unaffected. */
  textIndent?: number;
}

export interface Box {
  x: number;
  width: number;
  paddingX: number;
  paddingY: number;
  /** Finish page-local decoration before PDFKit flushes the page. */
  beforePageBreak?: () => void;
}

function setFont(doc: Doc, style: TextStyle): void {
  doc.font(fonts[style.font]).fontSize(style.size).fillColor(style.color);
}

export function lineHeight(style: TextStyle): number {
  // PDFKit's currentLineHeight depends on the active font. Use a conservative
  // multiplier so descenders don't get clipped.
  return style.size * 1.35;
}

/** Bottom y boundary of the page content area. */
function pageBottom(doc: Doc, theme: Theme): number {
  return theme.page.height - theme.page.margin;
}

/** Available content width. */
export function contentWidth(theme: Theme): number {
  return theme.page.width - theme.page.margin * 2;
}

// Find each hard break without caching the layout of every prefix of a long
// token in PDFKit. Keep an accented letter and its remaining marks together.
function hardWrap(doc: Doc, text: string, maxWidth: number, preferWhitespace = false): string[] {
  const chars = text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [];
  function fittingEnd(start: number): number {
    const prefix = (end: number) => chars.slice(start, end).join("");
    let low = start + 1;
    let high = Math.min(start + 64, chars.length);
    while (doc.widthOfString(prefix(high)) <= maxWidth) {
      if (high === chars.length) return high;
      low = high;
      high = Math.min(high + (high - start), chars.length);
    }
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (doc.widthOfString(prefix(mid)) <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  const lines: string[] = [];
  const isSpace = (ch: string) => /\s/u.test(ch);
  for (let start = 0; start < chars.length;) {
    let end = fittingEnd(start);
    if (preferWhitespace && end < chars.length && !isSpace(chars[end])) {
      let fieldStart = end;
      while (fieldStart > start && !isSpace(chars[fieldStart - 1])) fieldStart--;
      if (fieldStart > start && fieldStart < end) {
        // Back up only if the field ends on a fresh line. Limit the lookahead
        // to that line even for very long tokens, keeping all spaces intact.
        const nextEnd = fittingEnd(fieldStart);
        if (nextEnd === chars.length || chars.slice(end, nextEnd + 1).some(isSpace)) end = fieldStart;
      }
    }
    lines.push(chars.slice(start, end).join(""));
    start = end;
  }
  return lines;
}

const proseMarker = /^\s*(?:[-+*•–—]|#{1,6}|\d{1,9}[.)])\s+$/u;

type WrapMode = "prose" | "code" | "toolInput" | "toolResult";

interface Line {
  text: string;
  sourceCells?: string[];
  continuation?: boolean;
}

function wrap(doc: Doc, text: string, maxWidth: number, mode: WrapMode): Line[] {
  const out: Line[] = [];
  for (const source of printableText(doc, text, mode === "code").split("\n")) {
    // Measure the visible PT Mono cells. Keep their source spellings aligned
    // with the same breaks, including continuations on another page.
    const para = mode === "code" ? source.normalize("NFC") : source;
    const cells = para === source ? undefined : source.match(/\P{M}\p{M}*/gu)!;
    // Tool output can contain very long fields. Let the bounded search measure them.
    if (!para || (mode !== "toolResult" && doc.widthOfString(para) <= maxWidth)) {
      out.push({ text: para, sourceCells: cells });
      continue;
    }
    if (mode !== "prose") {
      // Remember the source break before pagination splits the box into slices.
      let start = 0;
      for (const [i, chunk] of hardWrap(doc, para, maxWidth, mode === "toolResult").entries()) {
        const sourceCells = cells?.slice(start, start + chunk.length);
        out.push({ text: chunk, sourceCells, continuation: mode === "code" && i > 0 });
        start += chunk.length;
      }
      continue;
    }
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      if (doc.widthOfString(line + word) <= maxWidth) {
        line += word;
        continue;
      }
      // Only split a word that cannot fit on a fresh line. In that case
      // measure the marker and word together so the first chunk uses the space left.
      const next = word.trimStart();
      const needsSplit = doc.widthOfString(next) > maxWidth;
      const keepMarker = needsSplit && proseMarker.test(line);
      if (!keepMarker && line.trim()) out.push({ text: line });
      line = keepMarker ? line + next : next;
      if (needsSplit) {
        const chunks = hardWrap(doc, line, maxWidth);
        line = chunks.pop()!;
        for (const chunk of chunks) out.push({ text: chunk });
      }
    }
    if (line.trim()) out.push({ text: line });
  }
  return out;
}

// Use the existing 10 pt padding so neither the text nor its wrap width changes.
function drawContinuation(doc: Doc, theme: Theme, textX: number, centerY: number): void {
  doc.save().translate(textX - 8, centerY)
    .moveTo(0, -4).lineTo(0, 0).lineTo(6, 0)
    .moveTo(3.5, -2.5).lineTo(6, 0).lineTo(3.5, 2.5)
    .lineWidth(1).lineCap("round").lineJoin("round").stroke(theme.palette.accent)
    .restore();
}

const explainedPages = new WeakSet<Doc["page"]>();

function drawWrapLegend(doc: Doc, theme: Theme): void {
  if (explainedPages.has(doc.page)) return;
  explainedPages.add(doc.page);
  // Keep the key outside the code and clear of the optional page number.
  doc.markContent("Artifact", { type: "Pagination" });
  doc.font(fonts.body).fontSize(theme.fontSize.body).fillColor(theme.palette.muted)
    .text("A bent arrow means the previous line of code continues here.",
      theme.page.margin, pageBottom(doc, theme) + 16, { lineBreak: false });
  doc.endMarkedContent();
}

export function ensureSpace(doc: Doc, theme: Theme, needed: number, beforePageBreak?: () => void): void {
  if (doc.y + needed > pageBottom(doc, theme)) {
    beforePageBreak?.();
    doc.addPage();
  }
}

/**
 * Render wrapped lines into a box, drawing optional background and left rule.
 * Handles page breaks by chunking into page-sized slices and re-drawing the
 * box on each new page.
 */
function drawLines(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  lines: Line[],
): void {
  if (lines.length === 0) return;
  const lh = lineHeight(style);
  const indent = style.textIndent ?? 0;
  const ruleW = style.leftRuleWidth ?? 0;
  const textX = box.x + box.paddingX + indent + ruleW;
  let i = 0;
  while (i < lines.length) {
    // How many lines fit on the current page?
    const available = pageBottom(doc, theme) - doc.y - box.paddingY * 2;
    const fit = Math.max(1, Math.floor(available / lh));
    const slice = lines.slice(i, i + fit);
    const blockH = slice.length * lh + box.paddingY * 2;

    // If even one line doesn't fit, page-break (unless we're at the top).
    if (available < lh && doc.y > theme.page.margin + 1) {
      box.beforePageBreak?.();
      doc.addPage();
      continue;
    }

    const startY = doc.y;
    if (style.bg) {
      doc.save();
      doc.rect(box.x, startY, box.width, blockH).fill(style.bg);
      doc.restore();
    }
    if (style.leftRule && ruleW > 0) {
      doc.save();
      doc.rect(box.x, startY, ruleW, blockH).fill(style.leftRule);
      doc.restore();
    }
    setFont(doc, style);
    let y = startY + box.paddingY;
    for (const { text, sourceCells, continuation } of slice) {
      if (continuation) drawContinuation(doc, theme, textX, y + lh / 2);
      // Passing width would enable PDFKit’s own wrapper even with lineBreak disabled.
      if (sourceCells) drawCodeLine(doc, text, sourceCells, textX, y);
      else doc.text(text, textX, y, { lineBreak: false });
      y += lh;
    }
    if (slice.some((line) => line.continuation)) drawWrapLegend(doc, theme);
    doc.y = startY + blockH;
    i += slice.length;
    if (i < lines.length) {
      box.beforePageBreak?.();
      doc.addPage();
    }
  }
}

/** Measure with the same wrapped lines that will be drawn after a page decision. */
export function layoutText(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  text: string,
  mode: WrapMode = "prose",
) {
  const innerWidth = box.width - box.paddingX * 2 - (style.textIndent ?? 0) - (style.leftRuleWidth ?? 0);
  doc.font(fonts[style.font]).fontSize(style.size);
  const lines = wrap(doc, text, innerWidth, mode);
  const height = (count: number) => count ? box.paddingY * 2 + count * lineHeight(style) : 0;
  const first = lines.findIndex((line) => /\S/.test(line.text));
  return {
    height: height(lines.length),
    firstVisibleHeight: first < 0 ? undefined : height(first + 1),
    draw: () => drawLines(doc, theme, box, style, lines),
  };
}

export function flowProse(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  text: string,
): void {
  layoutText(doc, theme, box, style, text).draw();
}

export function flowCode(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  text: string,
  mode: Exclude<WrapMode, "prose"> = "code",
): void {
  layoutText(doc, theme, box, style, text, mode).draw();
}

/** Let the next content decide whether to start a page. */
export function spacer(doc: Doc, theme: Theme, n: number): void {
  doc.y = Math.min(doc.y + n, pageBottom(doc, theme));
}

/** Draw a single horizontal rule at the current y. */
export function hrule(doc: Doc, theme: Theme, color: string, padding = 6): void {
  const x = theme.page.margin;
  const w = contentWidth(theme);
  // A separator alone should never start a page.
  if (doc.y + padding * 2 + 1 > pageBottom(doc, theme)) return;
  doc.y += padding;
  doc.save();
  doc.rect(x, doc.y, w, 0.6).fill(color);
  doc.restore();
  doc.y += padding;
}
