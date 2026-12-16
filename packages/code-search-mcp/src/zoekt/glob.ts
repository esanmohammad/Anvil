/**
 * Path globs (relative to the repo root) to RE2 regexes that Zoekt runs on file
 * names.
 *
 *   *        any run of characters except "/"
 *   ?        one character except "/"
 *   **       when it is a whole path segment (alone, first, last or between
 *            two "/"): any number of directories, including none; anywhere
 *            else it is "*"
 *   [abc] [a-z] [!a] [^a]   one character from (or not from) the set, never "/"
 *   {a,b}    either alternative (alternatives may hold globs, and nest)
 *   \c       the character c itself (to match a real "*", "?", "[", "{", ...)
 *
 * A glob matches a path when it matches the whole path or a directory the
 * path is under: "internal" matches the file "internal" and everything under a
 * directory "internal"; "internal/" (trailing slash) only what is under that
 * directory. Leading "./" and "/" are dropped. "/", "./" and "." mean the repo
 * root (every path). The empty string is an error.
 */

import { InvalidPathGlobError } from './errors.js';

const RE2_META = /[\\.+*?()|[\]{}^$]/g;

/** Escapes text so RE2 (and Go's regexp/syntax) reads it literally. */
export function escapeRe2(text: string): string {
  return text.replace(RE2_META, '\\$&');
}

/** Any character, newline included (file names may hold one). */
const ANY = '(?s:.)';
const NOTHING = '[^\\x00-\\x{10FFFF}]';

function classChar(c: string): string {
  // Go's regexp/syntax reads "\" + any ASCII non-alphanumeric as that character.
  return c.length === 1 && c < '\x80' && !/[A-Za-z0-9]/.test(c) ? `\\${c}` : c;
}

/** `all`: the glob matches every path (regex is then ""). */
export interface CompiledGlob { all: boolean; regex: string }

export function globToRegex(glob: string): CompiledGlob {
  if (glob === '') throw new InvalidPathGlobError(glob, 'empty');
  let g = glob;
  while (g.startsWith('./')) g = g.slice(2);
  g = g.replace(/^\/+/, '');
  let dirOnly = false;
  if (/[^\\]\/+$/.test(g) || /^\/+$/.test(g)) {
    dirOnly = true;
    g = g.replace(/\/+$/, '');
  }
  if (g === '' || g === '.') return { all: true, regex: '' };

  let i = 0;
  const fail = (reason: string): never => { throw new InvalidPathGlobError(glob, reason); };
  const atSegmentStart = (k: number) => k === 0 || g[k - 1] === '/' || g[k - 1] === '{' || g[k - 1] === ',';

  // Parses until the end, or (inside braces) until "," or "}".
  function seq(inBraces: boolean): string {
    let out = '';
    while (i < g.length) {
      const c = g[i];
      if (inBraces && (c === ',' || c === '}')) return out;
      if (c === '\\') {
        out += i + 1 < g.length ? escapeRe2(g[i + 1]) : '\\\\';
        i += 2;
      } else if (c === '*') {
        let j = i;
        while (g[j] === '*') j++;
        const globstar = j - i >= 2 && atSegmentStart(i) && (j === g.length || g[j] === '/' || (inBraces && (g[j] === ',' || g[j] === '}')));
        if (globstar && g[j] === '/') {
          out += `(?:${ANY}*/)?`; // "**/": any directories, or none
          j++;
        } else if (globstar) {
          out += `${ANY}*`;
        } else {
          out += '[^/]*';
        }
        i = j;
      } else if (c === '?') {
        out += '[^/]';
        i++;
      } else if (c === '[') {
        out += charClass();
      } else if (c === '{') {
        i++;
        const alts: string[] = [];
        for (;;) {
          alts.push(seq(true));
          if (i >= g.length) fail('unclosed "{"');
          if (g[i] === '}') { i++; break; }
          i++; // ","
        }
        out += `(?:${alts.join('|')})`;
      } else {
        out += escapeRe2(c);
        i++;
      }
    }
    return out;
  }

  function charClass(): string {
    const start = i;
    i++; // "["
    let negate = false;
    if (g[i] === '!' || g[i] === '^') { negate = true; i++; }
    const items: Array<[number, number]> = [];
    let first = true;
    const readChar = (): string => {
      if (g[i] === '\\' && i + 1 < g.length) { i += 2; return g[i - 1]; }
      const cp = g.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      i += ch.length;
      return ch;
    };
    for (;;) {
      if (i >= g.length) fail(`unclosed "[" at ${start}`);
      if (g[i] === ']' && !first) { i++; break; }
      first = false;
      const lo = readChar();
      if (g[i] === '-' && i + 1 < g.length && g[i + 1] !== ']') {
        i++;
        const hi = readChar();
        if (hi.codePointAt(0)! < lo.codePointAt(0)!) fail(`range ${lo}-${hi} is reversed`);
        items.push([lo.codePointAt(0)!, hi.codePointAt(0)!]);
      } else {
        items.push([lo.codePointAt(0)!, lo.codePointAt(0)!]);
      }
    }
    const SLASH = 0x2f;
    const emit = (lo: number, hi: number) => {
      const a = classChar(String.fromCodePoint(lo));
      return lo === hi ? a : `${a}-${classChar(String.fromCodePoint(hi))}`;
    };
    if (negate) return `[^/${items.map(([lo, hi]) => emit(lo, hi)).join('')}]`;
    // A set never matches "/": take it out of every range.
    const parts: string[] = [];
    for (const [lo, hi] of items) {
      if (hi < SLASH || lo > SLASH) parts.push(emit(lo, hi));
      else {
        if (lo < SLASH) parts.push(emit(lo, SLASH - 1));
        if (hi > SLASH) parts.push(emit(SLASH + 1, hi));
      }
    }
    return parts.length ? `[${parts.join('')}]` : NOTHING;
  }

  const body = seq(false);
  if (i < g.length) fail(`unexpected "${g[i]}" at ${i}`);
  const tail = dirOnly ? `/${ANY}*` : `(?:/${ANY}*)?`;
  return { all: false, regex: `\\A(?:${body})${tail}\\z` };
}
