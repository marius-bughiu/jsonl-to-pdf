import { createWriteStream } from "node:fs";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import PDFDocument from "pdfkit";
import type { NormalizedConversation } from "../model/ir.js";
import { renderConversation, type RenderOptions } from "./blocks.js";
import { makeTheme } from "./theme.js";
import { loadFonts, registerFonts } from "./fonts.js";

export interface RenderToPdfOptions extends RenderOptions {
  dark: boolean;
  /** Output destination: file path, "-" for stdout, or a Writable stream. */
  output: string | Writable;
}

export async function renderToPdf(
  conv: NormalizedConversation,
  opts: RenderToPdfOptions,
): Promise<void> {
  const theme = makeTheme(opts.dark);
  const fonts = await loadFonts();
  // PDFKit serializes this date when the stream ends. A malformed timestamp
  // would otherwise fail after writing most of the document, including on stdout.
  const endedAt = conv.endedAt ? Date.parse(conv.endedAt) : NaN;

  const doc = new PDFDocument({
    autoFirstPage: false,
    size: [theme.page.width, theme.page.height],
    margin: theme.page.margin,
    bufferPages: false,
    info: {
      Title: conv.title ?? conv.id,
      Author: conv.agent ? `jsonl-to-pdf (${conv.agent})` : "jsonl-to-pdf",
      Producer: "jsonl-to-pdf",
      Creator: "jsonl-to-pdf",
      CreationDate: new Date(Number.isFinite(endedAt) ? endedAt : 0),
    },
  });
  registerFonts(doc, fonts);

  const stream =
    typeof opts.output === "string"
      ? opts.output === "-"
        ? process.stdout
        : createWriteStream(opts.output, { flags: "wx", mode: 0o600 })
      : opts.output;

  const done = pipeline(doc, stream, { end: stream !== process.stdout });

  // Set background fill behaviour: PDFKit doesn't have page-bg by default.
  // We fill the page rect on each new page.
  const fillBg = (): void => {
    doc.save();
    doc.rect(0, 0, theme.page.width, theme.page.height).fill(theme.palette.bg);
    doc.restore();
    doc.x = theme.page.margin;
    doc.y = theme.page.margin;
  };
  doc.on("pageAdded", fillBg);

  try {
    doc.addPage();
    renderConversation(doc, theme, conv, opts);
    doc.end();
  } catch (error) {
    // Let pipeline close the stream before the staging directory is removed.
    doc.emit("error", error);
  }
  await done;
}
