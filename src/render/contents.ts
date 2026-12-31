import type { NormalizedConversation, Role } from "../model/ir.js";
import { contentWidth, type Doc } from "./flow.js";
import { fonts } from "./fonts.js";
import type { Theme } from "./theme.js";

export interface Contents {
  record(role: Uppercase<Role>): string;
  recordMessage(label: string): void;
  finish(): void;
}

// PDFKit's types omit the underlying outline dictionary.
type Bookmark = PDFKit.PDFOutline & {
  outlineData: { Title: unknown; Dest: unknown; Count?: number };
};

// Each visible turn or message heading takes one row. Reserve the front pages
// before laying out the body so even the first recorded page is absolute.
export function reserveContents(doc: Doc, theme: Theme, conv: NormalizedConversation, messageCount = 0): Contents {
  const { page: { height, width, margin }, fontSize, palette } = theme;
  const rowHeight = 21;
  const top = margin + 68;
  const rows = Math.floor((height - margin - top) / rowHeight);
  const perPage = rows * 2;
  const gutter = 32;
  const column = (contentWidth(theme) - gutter) / 2;
  const entries: { label: string; page: number }[] = [];

  // The document already has a first page. Leave the cursor on the cover.
  const title = "Table of contents";
  const rowCount = conv.turns.length + messageCount;
  // PDFKit's expanded option counts direct children only. Include the visible
  // message bookmarks under the assistant when the outline has another level.
  const outline = doc.outline.addItem(title, { expanded: !messageCount }) as Bookmark;
  if (messageCount) outline.outlineData.Count = rowCount;
  let turn: PDFKit.PDFOutline;
  for (let i = 0; i < rowCount; i += perPage) doc.addPage();

  function addEntry(parent: PDFKit.PDFOutline, label: string) {
    entries.push({ label, page: doc.bufferedPageRange().count });
    // Both the printed link and bookmark use the heading's exact position,
    // even when several headings share a page.
    const item = parent.addItem(label, { expanded: true }) as Bookmark;
    item.outlineData.Dest = item.outlineData.Title;
    return item;
  }

  function right(text: string, edge: number, y: number) {
    doc.text(text, edge - doc.widthOfString(text), y, { lineBreak: false });
  }

  function drawIndex(start: number) {
    const end = Math.min(start + perPage, entries.length);
    doc.font(fonts.bodyBold).fontSize(fontSize.title).fillColor(palette.fg);
    doc.text(title, margin, margin, { lineBreak: false });
    doc.fontSize(fontSize.body).fillColor(palette.muted);
    const range = messageCount ? "Turn 1"
      : start + 1 === end ? `Turn ${end}` : `Turns ${start + 1}–${end}`;
    right(range, width - margin, margin + 11);
    // A link may take the reader past the notice on the cover.
    const notices = [
      conv.only && conv.title, conv.importLoss && "Incomplete import", conv.toolFilter && "Tool filter applied",
    ].filter(Boolean);
    if (notices.length) {
      doc.fillColor(palette.accent).text(notices.join(" · "), margin, margin + 29, { lineBreak: false });
    }

    for (let i = start; i < end; i++) {
      const { label, page } = entries[i];
      const row = (i - start) % rows;
      const x = margin + (i - start < rows ? 0 : column + gutter);
      const y = top + row * rowHeight;
      if (row === 0) {
        doc.font(fonts.bodyBold).fontSize(fontSize.body).fillColor(palette.muted);
        doc.text(messageCount ? "Turn and messages" : "Main turn", x, y - rowHeight, { lineBreak: false });
        right("Page", x + column, y - rowHeight);
      }
      doc.rect(x, y, column, 0.6).fill(palette.rule);
      doc.font(fonts.body).fillColor(palette.fg);
      doc.text(label, x + (messageCount && i > 0 ? 12 : 0), y + 4, { lineBreak: false });
      doc.font(fonts.bodyBold).fillColor(palette.accent);
      right(String(page), x + column, y + 4);
      doc.goTo(x, y, column, rowHeight, label);
    }
  }

  return {
    record(role) {
      const label = `${entries.length + 1}. ${role}`;
      turn = addEntry(outline, label);
      return label;
    },
    recordMessage(label) {
      addEntry(turn, label);
    },
    finish() {
      const total = doc.bufferedPageRange().count;
      for (let i = 0; i < total; i++) {
        doc.switchToPage(i);
        if (i * perPage < entries.length) drawIndex(i * perPage);
        // Stay in the bottom margin without invoking PDFKit's line wrapper.
        doc.font(fonts.body).fontSize(fontSize.body).fillColor(palette.muted);
        right(`Page ${i + 1} of ${total}`, width - margin, height - margin + 16);
      }
    },
  };
}
