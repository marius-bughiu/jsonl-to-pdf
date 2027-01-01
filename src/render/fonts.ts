import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { log } from "../utils/log.js";
import type { Doc } from "./flow.js";

// Bun's compiler embeds literal require() targets. Node and uncompiled Bun
// resolve package assets instead of trying to execute TTF files as modules.
declare const Bun: { embeddedFiles?: readonly unknown[] };
const standalone = typeof Bun !== "undefined" && !!Bun.embeddedFiles?.length;
const { resolve } = createRequire(import.meta.url);
export const fonts = standalone ? {
  body: require("@expo-google-fonts/pt-sans/400Regular/PTSans_400Regular.ttf"),
  bodyBold: require("@expo-google-fonts/pt-sans/700Bold/PTSans_700Bold.ttf"),
  bodyItalic: require("@expo-google-fonts/pt-sans/400Regular_Italic/PTSans_400Regular_Italic.ttf"),
  mono: require("@expo-google-fonts/pt-mono/400Regular/PTMono_400Regular.ttf"),
} : {
  body: resolve("@expo-google-fonts/pt-sans/400Regular/PTSans_400Regular.ttf"),
  bodyBold: resolve("@expo-google-fonts/pt-sans/700Bold/PTSans_700Bold.ttf"),
  bodyItalic: resolve("@expo-google-fonts/pt-sans/400Regular_Italic/PTSans_400Regular_Italic.ttf"),
  mono: resolve("@expo-google-fonts/pt-mono/400Regular/PTMono_400Regular.ttf"),
};

export function fontLicenses(): string {
  const sans = standalone ? require("@expo-google-fonts/pt-sans/LICENSE_FONT")
    : resolve("@expo-google-fonts/pt-sans/LICENSE_FONT");
  const mono = standalone ? require("@expo-google-fonts/pt-mono/LICENSE_FONT")
    : resolve("@expo-google-fonts/pt-mono/LICENSE_FONT");
  return `PT Sans\n${readFileSync(sans, "utf8")}\nPT Mono\n${readFileSync(mono, "utf8")}\n`;
}

const warned = new WeakSet<Doc>();

// PDFKit exposes no public coverage check. Use its active fontkit face so the
// glyph IDs and Unicode mappings match the subset PDFKit actually embeds.
interface EmbeddedFont {
  font: {
    glyphForCodePoint(value: number): { id: number; codePoints: number[] };
  };
  encode(text: string): [string[], unknown[]];
  subset: { glyphs: number[] };
  widths: number[];
  unicode: number[][];
}

function activeFont(doc: Doc): EmbeddedFont {
  return (doc as Doc & { _font: EmbeddedFont })._font;
}

export function printableText(doc: Doc, text: string, code = false): string {
  const { font } = activeFont(doc);
  function supported(ch: string): boolean {
    // Skip controls, private-use characters and literal fi/fl ligatures
    // before fontkit caches them under the same IDs as ordinary letter pairs.
    // A loose PT Mono accent would be painted over the following character.
    if (/[\p{C}\uFB01\uFB02]/u.test(ch) || (code && /\p{M}/u.test(ch))) return false;
    const point = ch.codePointAt(0)!;
    const glyph = font.glyphForCodePoint(point);
    return glyph.id !== 0 && glyph.codePoints[0] === point;
  }
  function printable(ch: string): string {
    if (supported(ch)) return ch;
    if (!warned.has(doc)) {
      warned.add(doc);
      log.warn("Unsupported characters in PDF text are shown as ◊.");
    }
    return "◊";
  }

  const lines = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  if (!code) return lines.normalize("NFC").replace(/[^\n -~]/gu, printable);

  // Keep the source spelling of each cell through wrapping. Only its visible
  // glyph needs to be composed, e.g. PT Mono has ș but no combining comma.
  return lines.replace(/[^\n]\p{M}+|[^\n -~]/gu, (cell) => {
    const visible = cell.normalize("NFC");
    if (visible.length === 1 && supported(visible)) return cell;
    return cell.replace(/[^\n -~]/gu, printable);
  });
}

const spellings = new WeakMap<EmbeddedFont, Map<string, string>>();

// PDFKit normally assigns a single ToUnicode value to each embedded glyph.
// Give alternate spellings their own subset slot with the same outline and
// width. This also works for readers that ignore marked-content ActualText.
export function drawCodeLine(doc: Doc, visible: string, cells: string[], x: number, y: number): void {
  const font = activeFont(doc);
  const encoded = font.encode(visible);
  const ids = encoded[0];
  if (ids.length !== cells.length) throw new Error("Cannot preserve code text with this font.");
  let aliases = spellings.get(font);
  if (!aliases) {
    aliases = new Map();
    spellings.set(font, aliases);
  }
  for (const [i, cell] of cells.entries()) {
    if (cell === visible[i]) continue;
    let alias = aliases.get(cell);
    if (!alias) {
      const original = parseInt(ids[i], 16);
      const id = font.subset.glyphs.push(font.subset.glyphs[original]) - 1;
      font.widths[id] = font.widths[original];
      font.unicode[id] = Array.from(cell, (c) => c.codePointAt(0)!);
      alias = id.toString(16).padStart(4, "0");
      aliases.set(cell, alias);
    }
    ids[i] = alias;
  }

  // PDFKit encodes a non-wrapping line synchronously in one call.
  const encode = font.encode;
  try {
    font.encode = () => encoded;
    doc.text(visible, x, y, { lineBreak: false });
  } finally {
    font.encode = encode;
  }
}
