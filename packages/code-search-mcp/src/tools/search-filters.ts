/**
 * The languages and paths filters of search_code, search_semantic and
 * search_exact, as one SQL predicate on the chunk table, and the argument
 * helpers grep_code shares.
 *
 * Chunks carry a lower-case `language` (from the file extension) and a
 * `filePath`; the names are Zoekt's (go-enry) so both tools take the same values.
 */

import { InvalidPathGlobError, UnknownLanguageError, globToRegex, resolveLanguages } from '../zoekt/index.js';
import { fileToolsEnabled } from './files.js';

/** `repos` as a list of names; [] when it names none (e.g. ","). */
export const repoList = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map(String) : String(v).split(',')).map((s) => s.trim()).filter((s) => s.length > 0);

export const listProp = (items: string, description: string) => ({
  anyOf: [
    { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
    { type: 'string', minLength: 1 },
  ],
  description: `${description} (default: all). An array, or ${items}`,
});

/**
 * repos and languages: names from a string or from each array entry, split on
 * commas alike (no repo or language name holds one), so ["Go,PHP"] is Go and
 * PHP as "Go,PHP" is. paths are never split: a glob's {a,b} holds commas.
 */
export const nameList = (v: unknown): string[] => repoList(Array.isArray(v) ? v.join(',') : v);

export const PATHS_DESCRIPTION = 'Only paths matching any of these globs, relative to the repo root: "internal/" is everything under internal, "**/*.ts" every .ts file ("*" does not cross "/"), "{a,b}" either; escape a literal *, ?, [ or { with \\';
const LIST_ITEMS = 'one name or a comma-separated list (commas separate names in an array entry too)';

/** The schema entries of the 3 search tools; listed only with CODE_SEARCH_FILE_TOOLS on. */
export const searchFilterProps = {
  languages: listProp(LIST_ITEMS, 'Only files in any of these languages, case-insensitive, by name or alias: Go, golang, TypeScript, ts'),
  paths: (() => {
    const p = listProp('one glob', PATHS_DESCRIPTION);
    return { ...p, description: `${p.description} (case-insensitive)` };
  })(),
};

// Zoekt language -> predicate on the chunk columns. Chunk extensions are exact
// lower-case matches (the indexer uses extname), so LIKE is safe. Languages the
// indexer has no extension for are `unknown`: found by file name.
const byName = (file: string): string => `(language = 'unknown' AND regexp_like(filePath, '(?:\\A|/)${file}\\z'))`;
const INDEXED: Record<string, string> = {
  Go: "language = 'go'",
  TypeScript: "(language = 'typescript' AND filePath NOT LIKE '%.tsx')",
  TSX: "(language = 'typescript' AND filePath LIKE '%.tsx')",
  JavaScript: "language = 'javascript'",
  Python: "language = 'python'",
  PHP: "language = 'php'",
  Java: "language = 'java'",
  Rust: "language = 'rust'",
  'C#': "language = 'csharp'",
  Ruby: "language = 'ruby'",
  Kotlin: "language = 'kotlin'",
  'Gradle Kotlin DSL': "(language = 'kotlin' AND filePath LIKE '%.gradle.kts')",
  Shell: "language = 'shell'",
  YAML: "language = 'yaml'",
  HCL: "language = 'hcl'",
  TOML: "language = 'toml'",
  Dockerfile: byName('Dockerfile'),
  Makefile: byName('Makefile'),
  Groovy: byName('Jenkinsfile'),
};
const INDEXED_NAMES = Object.keys(INDEXED);

export type SearchFilter =
  | { where?: string; notes: string[]; label: string }
  | { error: string }
  | { empty: string };

const n = (v: number): string => v.toLocaleString('en-US');

/** Control characters can not sit in a SQL literal as they are: write them as \x{hh}. */
const escapeControls = (re: string): string => re.replace(/[\x00-\x1f\x7f]/g, (c) => `\\x{${c.charCodeAt(0).toString(16).padStart(2, '0')}}`);

export function buildSearchFilter(languages?: readonly string[], paths?: readonly string[], query = ''): SearchFilter {
  const notes: string[] = [];
  const clauses: string[] = [];
  const labels: string[] = [];

  if (languages) {
    const { names, unknown } = resolveLanguages(languages);
    if (names.length === 0) return { error: new UnknownLanguageError(unknown).message };
    const indexed = names.filter((l) => l in INDEXED);
    const absent = names.filter((l) => !(l in INDEXED));
    const unknownNote = (outcome: string): string => {
      const shown = unknown.slice(0, 5).map((u) => ({ value: [...u.value].slice(0, 60).join(''), suggestions: u.suggestions }));
      const more = unknown.length - shown.length;
      return `Note: ${new UnknownLanguageError(shown).message}${more > 0 ? ` (and ${n(more)} more)` : ''}: ignored${outcome}.`;
    };
    if (indexed.length === 0) {
      return {
        empty: `No results for "${query}": the search index holds no ${absent.join(', ')} files (it holds ${INDEXED_NAMES.join(', ')}).`
          + (fileToolsEnabled() ? ' grep_code searches files of every language.' : '')
          + (unknown.length > 0 ? `\n${unknownNote('')}` : ''),
      };
    }
    if (unknown.length > 0) notes.push(unknownNote(`; searched ${indexed.join(', ')}`));
    if (absent.length > 0) notes.push(`Note: ${absent.join(', ')} files are not in the search index; searched ${indexed.join(', ')}.`);
    clauses.push(`(${indexed.map((l) => INDEXED[l]).join(' OR ')})`);
    labels.push(`languages: ${names.join(', ')}`);
  }

  if (paths) {
    const regexes: string[] = [];
    let all = false;
    for (const p of paths) {
      try {
        const g = globToRegex(p);
        if (g.all) all = true;
        else regexes.push(g.regex);
      } catch (e) {
        if (e instanceof InvalidPathGlobError) return { error: e.message };
        throw e;
      }
    }
    if (!all) {
      const re = escapeControls(`(?i)(?:${regexes.join('|')})`);
      clauses.push(`(regexp_like(filePath, '${re.replace(/'/g, "''")}'))`);
    }
    labels.push(`paths: ${paths.map((p) => JSON.stringify(p)).join(', ')}`);
  }

  return { ...(clauses.length > 0 ? { where: clauses.join(' AND ') } : {}), notes, label: labels.join('; ') };
}
