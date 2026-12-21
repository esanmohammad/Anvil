/**
 * Shared file-walking utilities extracted from chunker.ts.
 *
 * Provides: SOURCE_EXTENSIONS, SKIP_DIRS, walkDir, langFromExt, extractImports,
 *           NamedImportSpec, extractNamedImports
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.php',
  // C#, Ruby, Kotlin: parsed with tree-sitter, so their definitions are searchable by name
  '.cs', '.rb', '.rake', '.kt', '.kts',
  // ES/CommonJS module variants: same languages, previously invisible to search_semantic / search_exact
  '.mjs', '.cjs', '.mts', '.cts',
  // Infra/config formats — chunked as whole-file module chunks (no boundary
  // patterns). Without these, deployment/IaC repos (Dockerfile, shell, yaml,
  // terraform) are entirely invisible to search.
  '.sh', '.bash', '.yaml', '.yml', '.tf', '.hcl', '.toml',
]);

/** Version of the set of indexable files (SOURCE_EXTENSIONS, SOURCE_FILENAMES,
 *  isSourceFile). Bump it whenever that eligibility widens or narrows: a repo
 *  whose index_meta records another version (absent = 1) gets one full walk on
 *  its next update, since neither the unchanged-repo skip nor the git-diff path
 *  would ever visit an unedited file that just became (in)eligible. The walk's
 *  content-hash cache keeps unchanged files from being re-chunked or re-embedded.
 *  v2: .mjs/.cjs/.mts/.cts. v3: .cs, .rb/.rake, .kt/.kts. */
export const SOURCE_SET_VERSION = 3;

// Extensionless infra files matched by name (Dockerfile.prod-style variants too).
export const SOURCE_FILENAMES = new Set(['Dockerfile', 'Makefile', 'Jenkinsfile']);

/** True when a file should be indexed — by extension or by well-known name. */
export function isSourceFile(fileName: string): boolean {
  return (
    SOURCE_EXTENSIONS.has(extname(fileName)) ||
    SOURCE_FILENAMES.has(fileName) ||
    fileName.startsWith('Dockerfile.')
  );
}

export const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', '.git', 'vendor', '__pycache__', '.next',
]);

// ---------------------------------------------------------------------------
// Language mapping
// ---------------------------------------------------------------------------

export function langFromExt(ext: string): string {
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.py':
      return 'python';
    case '.go':
      return 'go';
    case '.rs':
      return 'rust';
    case '.java':
      return 'java';
    case '.php':
      return 'php';
    case '.cs':
      return 'csharp';
    case '.rb':
    case '.rake':
      return 'ruby';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.sh':
    case '.bash':
      return 'shell';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.tf':
    case '.hcl':
      return 'hcl';
    case '.toml':
      return 'toml';
    default:
      return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Recursive directory walker
// ---------------------------------------------------------------------------

export function walkDir(dir: string, collected: string[], ignore?: ReadonlySet<string>): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // permission error or similar — skip
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry) || ignore?.has(entry)) continue;
    const full = join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walkDir(full, collected, ignore);
    } else if (stat.isFile() && isSourceFile(entry)) {
      collected.push(full);
    }
  }
}

// ---------------------------------------------------------------------------
// Import extraction
// ---------------------------------------------------------------------------

/** True when any segment of a repo-relative path is an ignore pattern. */
export function isIgnoredPath(relPath: string, ignore: ReadonlySet<string>): boolean {
  return ignore.size > 0 && relPath.split(/[\\/]/).some((seg) => ignore.has(seg));
}

/** Extract import identifiers from lines of a file. */
export function extractImports(lines: string[], lang: string): string[] {
  const imports: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (lang === 'typescript' || lang === 'javascript') {
      const m = trimmed.match(/^import\s+.*from\s+['"]([@\w/.-]+)['"]/);
      if (m) imports.push(m[1]);
      for (const r of trimmed.matchAll(/\brequire\(\s*['"]([@\w/.-]+)['"]\s*\)/g)) imports.push(r[1]);
    } else if (lang === 'python') {
      const m = trimmed.match(/^(?:from\s+([\w.]+)\s+)?import\s+([\w., ]+)/);
      if (m) imports.push(m[1] ?? m[2]);
    } else if (lang === 'go') {
      const m = trimmed.match(/^\s*"([^"]+)"/);
      if (m) imports.push(m[1]);
    } else if (lang === 'java') {
      const m = trimmed.match(/^import\s+([\w.]+);/);
      if (m) imports.push(m[1]);
    } else if (lang === 'rust') {
      const m = trimmed.match(/^use\s+([\w:]+)/);
      if (m) imports.push(m[1]);
    } else if (lang === 'php') {
      const m = trimmed.match(/^use\s+([\w\\]+)/);
      if (m) imports.push(m[1]);
    } else if (lang === 'csharp') {
      const m = trimmed.match(/^using\s+(?:static\s+)?([\w.]+)\s*;/);
      if (m) imports.push(m[1]);
    } else if (lang === 'ruby') {
      const m = trimmed.match(/^require(?:_relative)?[\s(]+['"]([^'"]+)['"]/);
      if (m) imports.push(m[1]);
    } else if (lang === 'kotlin') {
      const m = trimmed.match(/^import\s+([\w.]+)/);
      if (m) imports.push(m[1]);
    }
  }
  return imports;
}

// ---------------------------------------------------------------------------
// Named import extraction (entity-level import edges)
// ---------------------------------------------------------------------------

export interface NamedImportSpec {
  specifier: string;   // module path (e.g., './models', '@scope/pkg')
  names: string[];     // imported names (e.g., ['Response', 'Request'])
}

export function extractNamedImports(lines: string[], lang: string): NamedImportSpec[] {
  const results: NamedImportSpec[] = [];
  const fullText = lines.join('\n');

  if (lang === 'typescript' || lang === 'javascript') {
    // import { Foo, Bar as Baz } from './module.js'
    const re = /^import\s+\{([^}]+)\}\s+from\s+['"]([@\w/.\-]+)['"]/gm;
    let m;
    while ((m = re.exec(fullText)) !== null) {
      const names = m[1].split(',').map(s => {
        // Handle 'Bar as Baz' -> take 'Bar' (original name)
        const parts = s.trim().split(/\s+as\s+/);
        return parts[0].trim();
      }).filter(Boolean);
      if (names.length > 0) results.push({ specifier: m[2], names });
    }
    // import DefaultName from './module.js' -> treat as single named import
    const defaultRe = /^import\s+([A-Z]\w*)\s+from\s+['"]([@\w/.\-]+)['"]/gm;
    while ((m = defaultRe.exec(fullText)) !== null) {
      results.push({ specifier: m[2], names: [m[1]] });
    }
  }

  if (lang === 'python') {
    // from .models import Response, Request
    // from package.module import Foo, Bar
    const re = /^from\s+([\w.]+)\s+import\s+(.+)$/gm;
    let m;
    while ((m = re.exec(fullText)) !== null) {
      const names = m[2].split(',').map(s => {
        const parts = s.trim().split(/\s+as\s+/);
        return parts[0].trim();
      }).filter(s => s && !s.startsWith('('));
      if (names.length > 0) results.push({ specifier: m[1], names });
    }
  }

  if (lang === 'go') {
    // Go imports are package-level. The "name" is the last segment of the path.
    // import "github.com/org/repo/handler" -> handler is the imported name
    // import alias "path/to/pkg" -> alias is the imported name
    for (const line of lines) {
      const trimmed = line.trim();
      // Aliased import: alias "path/to/pkg"
      const aliased = trimmed.match(/^\s*(\w+)\s+"([^"]+)"/);
      if (aliased) {
        results.push({ specifier: aliased[2], names: [aliased[1]] });
        continue;
      }
      // Regular import: "path/to/pkg"
      const regular = trimmed.match(/^\s*"([^"]+)"/);
      if (regular) {
        const lastSeg = regular[1].split('/').pop();
        if (lastSeg) results.push({ specifier: regular[1], names: [lastSeg] });
      }
    }
  }

  if (lang === 'php') {
    // use App\Models\User;
    // use App\Models\User as UserModel;
    for (const line of lines) {
      const trimmed = line.trim();
      const m = trimmed.match(/^use\s+([\w\\]+)(?:\s+as\s+(\w+))?\s*;/);
      if (m) {
        const parts = m[1].split('\\');
        const name = m[2] || parts[parts.length - 1]; // alias or last segment
        results.push({ specifier: m[1], names: [name] });
      }
    }
  }

  if (lang === 'rust') {
    // use crate::handler::{FormHandler, validate};
    // use std::collections::HashMap;
    for (const line of lines) {
      const trimmed = line.trim();
      // Grouped: use path::{A, B, C};
      const grouped = trimmed.match(/^use\s+([\w:]+)::\{([^}]+)\}\s*;/);
      if (grouped) {
        const names = grouped[2].split(',').map(s => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
        if (names.length > 0) results.push({ specifier: grouped[1], names });
        continue;
      }
      // Single: use path::Name;
      const single = trimmed.match(/^use\s+([\w:]+)(?:\s+as\s+(\w+))?\s*;/);
      if (single) {
        const segments = single[1].split('::');
        const name = single[2] || segments[segments.length - 1];
        results.push({ specifier: single[1], names: [name] });
      }
    }
  }

  if (lang === 'java') {
    // import com.example.models.Response;
    for (const line of lines) {
      const trimmed = line.trim();
      const m = trimmed.match(/^import\s+([\w.]+)\s*;/);
      if (m) {
        const parts = m[1].split('.');
        const name = parts[parts.length - 1];
        if (name !== '*') results.push({ specifier: m[1], names: [name] });
      }
    }
  }

  return results;
}
