import type PDFDocument from "pdfkit";
import { fonts, printableText } from "./fonts.js";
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
}

function setFont(doc: Doc, style: TextStyle): void {
  doc.font(fonts[style.font]).fontSize(style.size).fillColor(style.color);
}

function lineHeight(style: TextStyle): number {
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
function hardWrap(doc: Doc, text: string, maxWidth: number): string[] {
  const chars = text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [];
  const lines: string[] = [];
  for (let start = 0; start < chars.length;) {
    const prefix = (end: number) => chars.slice(start, end).join("");
    let low = start + 1;
    let high = Math.min(start + 64, chars.length);
    while (high < chars.length && doc.widthOfString(prefix(high)) <= maxWidth) {
      low = high;
      high = Math.min(high + (high - start), chars.length);
    }
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (doc.widthOfString(prefix(mid)) <= maxWidth) low = mid;
      else high = mid - 1;
    }
    lines.push(prefix(low));
    start = low;
  }
  return lines;
}

/** Wrap prose at word boundaries and code at the last character that fits. */
function wrap(doc: Doc, text: string, maxWidth: number, code: boolean): string[] {
  const out: string[] = [];
  for (const para of printableText(doc, text).split("\n")) {
    if (!para || doc.widthOfString(para) <= maxWidth) {
      out.push(para);
      continue;
    }
    if (code) {
      for (const line of hardWrap(doc, para, maxWidth)) out.push(line);
      continue;
    }
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      if (doc.widthOfString(line + word) <= maxWidth) {
        line += word;
        continue;
      }
      if (line.trim()) out.push(line);
      line = word.trimStart();
      if (doc.widthOfString(line) > maxWidth) {
        const chunks = hardWrap(doc, line, maxWidth);
        line = chunks.pop()!;
        for (const chunk of chunks) out.push(chunk);
      }
    }
    if (line.trim()) out.push(line);
  }
  return out;
}

export function ensureSpace(doc: Doc, theme: Theme, needed: number): void {
  if (doc.y + needed > pageBottom(doc, theme)) {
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
  lines: string[],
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
    for (const line of slice) {
      // Passing width would enable PDFKit’s own wrapper even with lineBreak disabled.
      doc.text(line, textX, y, { lineBreak: false });
      y += lh;
    }
    doc.y = startY + blockH;
    i += slice.length;
    if (i < lines.length) {
      doc.addPage();
    }
  }
}

export function flowProse(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  text: string,
): void {
  const innerWidth = box.width - box.paddingX * 2 - (style.textIndent ?? 0) - (style.leftRuleWidth ?? 0);
  setFont(doc, style);
  const lines = wrap(doc, text, innerWidth, false);
  drawLines(doc, theme, box, style, lines);
}

export function flowCode(
  doc: Doc,
  theme: Theme,
  box: Box,
  style: TextStyle,
  text: string,
): void {
  const innerWidth = box.width - box.paddingX * 2 - (style.textIndent ?? 0) - (style.leftRuleWidth ?? 0);
  setFont(doc, style);
  const lines = wrap(doc, text, innerWidth, true);
  drawLines(doc, theme, box, style, lines);
}

/** Move the cursor down by `n` points, page-breaking if necessary. */
export function spacer(doc: Doc, theme: Theme, n: number): void {
  if (doc.y + n > pageBottom(doc, theme)) {
    doc.addPage();
    return;
  }
  doc.y += n;
}

/** Draw a single horizontal rule at the current y. */
export function hrule(doc: Doc, theme: Theme, color: string, padding = 6): void {
  const x = theme.page.margin;
  const w = contentWidth(theme);
  ensureSpace(doc, theme, padding * 2 + 1);
  doc.y += padding;
  doc.save();
  doc.rect(x, doc.y, w, 0.6).fill(color);
  doc.restore();
  doc.y += padding;
}
