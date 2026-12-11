// V8 must see its tiering flags before libpg-query initializes.
import "./wasm-tiering.js";
import { createHash } from "node:crypto";
import { scan } from "libpg-query";

type Lexemes = Readonly<{
  unbindable: string | undefined;
  loose: string | undefined;
  strict: string | undefined;
}>;

// Each entry holds a fixed-size digest and at most three constant messages.
// SQL, tokens, parse trees and caller-specific decisions never enter the map.
const cache = new Map<string, Lexemes>();
const maxEntries = 256;

/** The first spelling each checker refuses, in the scanner's token order. */
export async function planLexemes(sql: string): Promise<Lexemes> {
  const key = createHash("sha256").update(sql, "utf16le").digest("hex");
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let unbindable: string | undefined;
  let loose: string | undefined;
  let strict: string | undefined;
  for (const { tokenName, text } of (await scan(sql)).tokens) {
    if (/^u&"/i.test(text)) unbindable ??= "a Unicode escape name";
    let common: string | undefined;
    if (["UIDENT", "USCONST", "C_COMMENT"].includes(tokenName)) {
      common = "Use plain field names, without comments.";
    } else if (tokenName === "IDENT") {
      const name = text.startsWith('"')
        ? text.slice(1, -1).replaceAll('""', '"')
        : text;
      if (Buffer.byteLength(name) > 63) {
        unbindable ??= "a name over 63 bytes";
        common = "Use names of at most 63 bytes.";
      } else if (
        !/^(?:[A-Za-z_][A-Za-z_0-9]{0,62}|"[A-Za-z0-9_.:> -]{1,63}")$/u.test(
          text,
        )
      ) {
        strict ??= "Use plain field names.";
      }
    } else if (tokenName === "SCONST" && !/^'(?:[^'\\]|'')*'$/su.test(text)) {
      strict ??= "Use plain values.";
    }
    loose ??= common;
    strict ??= common;
  }
  const facts = Object.freeze({ unbindable, loose, strict });
  cache.set(key, facts);
  if (cache.size > maxEntries) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return facts;
}
