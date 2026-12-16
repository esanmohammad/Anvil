/**
 * Language filter values to the language names Zoekt stores (go-enry names).
 * Accepted, case-insensitively: a name ("Go", "go",
 * "Go Module", "go_module") or an alias from Zoekt's own table ("golang",
 * "js", "ts", "yml", "bash"...), plus the few extension-style names below that
 * the table lacks.
 */

import { ZOEKT_LANGUAGE_ALIASES } from './languages-data.js';
import type { LanguageSuggestion } from './errors.js';

/** Common shorthands Zoekt's alias table does not have. */
const EXTRA_ALIASES: Readonly<Record<string, string>> = { py: 'Python', kt: 'Kotlin', cs: 'C#', tf: 'HCL' };

/** Zoekt's alias key (languages.convertToAliasKey): text before a comma, spaces to "_", lower case. */
export function languageAliasKey(value: string): string {
  return value.trim().split(',', 1)[0].trim().replace(/ /g, '_').toLowerCase();
}

/** The language name Zoekt stores for a filter value, or null when unknown. */
export function resolveLanguage(value: string): string | null {
  const k = languageAliasKey(value);
  // Own keys only: "constructor" or "__proto__" name no language.
  if (Object.hasOwn(ZOEKT_LANGUAGE_ALIASES, k)) return ZOEKT_LANGUAGE_ALIASES[k];
  return Object.hasOwn(EXTRA_ALIASES, k) ? EXTRA_ALIASES[k] : null;
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Up to 5 language names close to an unknown value, best first. */
export function suggestLanguages(value: string): string[] {
  const k = languageAliasKey(value);
  if (!k) return [];
  const best = new Map<string, number>();
  const table = { ...ZOEKT_LANGUAGE_ALIASES, ...EXTRA_ALIASES };
  for (const [key, name] of Object.entries(table)) {
    let d = editDistance(k, key);
    // A key that starts with the value is close whatever its length.
    if (k.length >= 2 && key.startsWith(k)) d = Math.min(d, 1);
    if (d > Math.max(1, Math.floor(k.length / 3))) continue;
    const prev = best.get(name);
    if (prev === undefined || d < prev) best.set(name, d);
  }
  return [...best].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 5).map(([n]) => n);
}

/** Splits filter values into the names Zoekt stores and the unknown ones (with suggestions). */
export function resolveLanguages(values: readonly string[]): { names: string[]; unknown: LanguageSuggestion[] } {
  const names: string[] = [];
  const unknown: LanguageSuggestion[] = [];
  for (const v of values) {
    const n = resolveLanguage(v);
    if (n === null) unknown.push({ value: v, suggestions: suggestLanguages(v) });
    else if (!names.includes(n)) names.push(n);
  }
  return { names, unknown };
}
