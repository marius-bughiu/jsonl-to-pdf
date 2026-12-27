import { createRequire } from "node:module";
import { log } from "../utils/log.js";
import type { Doc } from "./flow.js";

// Resolve only the installed font files, independent of the input directory.
const require = createRequire(import.meta.url);
export const fonts = {
  body: require.resolve("@expo-google-fonts/pt-sans/400Regular/PTSans_400Regular.ttf"),
  bodyBold: require.resolve("@expo-google-fonts/pt-sans/700Bold/PTSans_700Bold.ttf"),
  bodyItalic: require.resolve("@expo-google-fonts/pt-sans/400Regular_Italic/PTSans_400Regular_Italic.ttf"),
  mono: require.resolve("@expo-google-fonts/pt-mono/400Regular/PTMono_400Regular.ttf"),
};

const warned = new WeakSet<Doc>();

// PDFKit exposes no public coverage check. Use its active fontkit face so the
// glyph IDs and Unicode mappings match the subset PDFKit actually embeds.
interface EmbeddedFont {
  font: {
    glyphForCodePoint(value: number): { id: number; codePoints: number[] };
  };
}

export function printableText(doc: Doc, text: string): string {
  const { font } = (doc as Doc & { _font: EmbeddedFont })._font;
  return text.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[^\n -~]/gu, (ch) => {
      // Skip controls, private-use characters and literal fi/fl ligatures
      // before fontkit caches them under the same IDs as ordinary letter pairs.
      if (!/[\p{C}\uFB01\uFB02]/u.test(ch)) {
        const code = ch.codePointAt(0)!;
        const glyph = font.glyphForCodePoint(code);
        // PDFKit has only one ToUnicode entry per glyph, even for aliases.
        if (glyph.id && glyph.codePoints[0] === code) return ch;
      }
      if (!warned.has(doc)) {
        warned.add(doc);
        log.warn("Unsupported characters in PDF text are shown as ◊.");
      }
      return "◊";
    });
}
