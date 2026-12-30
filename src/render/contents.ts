import type { NormalizedConversation, Role } from "../model/ir.js";
import { contentWidth, type Doc } from "./flow.js";
import { fonts } from "./fonts.js";
import type { Theme } from "./theme.js";

export interface Contents {
  record(role: Uppercase<Role>): string;
  finish(): void;
}

// Each visible main heading takes exactly one row. Reserve the front pages
// before laying out the body so even the first recorded page is absolute.
export function reserveContents(doc: Doc, theme: Theme, conv: NormalizedConversation): Contents {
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
  const outline = doc.outline.addItem(title, { expanded: true });
  for (let i = 0; i < conv.turns.length; i += perPage) doc.addPage();

  function right(text: string, edge: number, y: number) {
    doc.text(text, edge - doc.widthOfString(text), y, { lineBreak: false });
  }

  function drawIndex(start: number) {
    const end = Math.min(start + perPage, entries.length);
    doc.font(fonts.bodyBold).fontSize(fontSize.title).fillColor(palette.fg);
    doc.text(title, margin, margin, { lineBreak: false });
    doc.fontSize(fontSize.body).fillColor(palette.muted);
    const range = start + 1 === end ? `Turn ${end}` : `Turns ${start + 1}–${end}`;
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
        doc.text("Main turn", x, y - rowHeight, { lineBreak: false });
        right("Page", x + column, y - rowHeight);
      }
      doc.rect(x, y, column, 0.6).fill(palette.rule);
      doc.font(fonts.body).fillColor(palette.fg);
      doc.text(label, x, y + 4, { lineBreak: false });
      doc.font(fonts.bodyBold).fillColor(palette.accent);
      right(String(page), x + column, y + 4);
      doc.goTo(x, y, column, rowHeight, label);
    }
  }

  return {
    record(role) {
      const label = `${entries.length + 1}. ${role}`;
      entries.push({ label, page: doc.bufferedPageRange().count });
      // PDFKit defaults to fitting the whole page. Reuse the title's PDF string
      // as the named destination so even turns on the same page jump separately.
      const { outlineData } = outline.addItem(label) as PDFKit.PDFOutline & {
        outlineData: { Title: unknown; Dest: unknown };
      };
      outlineData.Dest = outlineData.Title;
      return label;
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
