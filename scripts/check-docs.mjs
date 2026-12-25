import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const DOC_FILES = [
  'README.md',
  'ARCHITECTURE.md',
  'SECURITY_PRIVACY.md',
  'Test_Log.md',
];

const LOCAL_PATH_PATTERNS = [
  { label: 'Windows user path (C:\\Users\\)', regex: /[A-Za-z]:[\\/]Users[\\/]/i },
  { label: 'macOS user path (/Users/)', regex: /(?:^|[\s(`"'[=:,])\/Users\// },
  { label: 'Linux user path (/home/)', regex: /(?:^|[\s(`"'[=:,])\/home\// },
  { label: 'file:// URI', regex: /file:\/\//i },
];

// Constructed dynamically so this script itself never contains literal secret prefixes.
const SECRET_PATTERNS = [
  { label: 'OpenAI project API key prefix', regex: new RegExp(['sk', 'proj', ''].join('-')) },
  { label: 'Google API key prefix', regex: new RegExp(['AIza', 'Sy'].join('')) },
];

const CONFIG_EXTENSIONS = new Set([
  '.md',
  '.yml',
  '.yaml',
  '.json',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.example',
  '.sql',
]);

const CONFIG_BASENAMES = new Set([
  '.gitignore',
  '.npmrc',
  '.env',
  '.env.example',
  'docker-compose.yml',
  'docker-compose.yaml',
]);

/**
 * Compute GitHub-style heading anchor slug (matching github-slugger behavior,
 * including preserving spaces as separate hyphens such as "A & B" -> "a--b").
 */
function headingTextToSlug(rawHeading) {
  let text = rawHeading.trim().replace(/\s+#+\s*$/, '');
  // Unwrap inline markdown images/links: [label](url) -> label
  text = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Strip inline HTML tags
  text = text.replace(/<[^>]+>/g, '');
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .trim()
    .replace(/ /g, '-');
}

/**
 * Iterate over lines of a Markdown file, tracking fenced code block state.
 */
function parseMarkdownLines(content) {
  const lines = content.split(/\r?\n/);
  const result = [];
  let activeFenceChar = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);

    if (activeFenceChar === null) {
      if (fenceMatch) {
        activeFenceChar = fenceMatch[1][0];
        activeFenceLen = fenceMatch[1].length;
        result.push({ lineNumber: i + 1, text: line, inCodeFence: true });
        continue;
      }
      result.push({ lineNumber: i + 1, text: line, inCodeFence: false });
    } else {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      result.push({ lineNumber: i + 1, text: line, inCodeFence: true });
      if (closeMatch && closeMatch[1][0] === activeFenceChar && closeMatch[1].length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }
  }

  return result;
}

const headingCache = new Map();

function getHeadingSlugs(absPath) {
  const normalized = path.resolve(absPath);
  if (headingCache.has(normalized)) {
    return headingCache.get(normalized);
  }

  const slugs = new Set();
  if (!existsSync(normalized)) {
    headingCache.set(normalized, slugs);
    return slugs;
  }

  const content = readFileSync(normalized, 'utf8');
  const parsedLines = parseMarkdownLines(content);
  const seenCounts = new Map();

  for (const { text, inCodeFence } of parsedLines) {
    if (inCodeFence) continue;

    const headingMatch = text.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
    if (headingMatch) {
      const baseSlug = headingTextToSlug(headingMatch[1]);
      if (baseSlug) {
        const count = seenCounts.get(baseSlug) ?? 0;
        const uniqueSlug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
        seenCounts.set(baseSlug, count + 1);
        slugs.add(uniqueSlug);
      }
    }

    // Also support explicit HTML anchors (<a id="..."> or <a name="...">)
    const anchorRegex = /<a\s+[^>]*(?:id|name)=["']([^"']+)["'][^>]*>/gi;
    let anchorMatch;
    while ((anchorMatch = anchorRegex.exec(text)) !== null) {
      slugs.add(anchorMatch[1].toLowerCase());
    }
  }

  headingCache.set(normalized, slugs);
  return slugs;
}

/**
 * Strip inline backtick code spans from a single line before link scanning.
 */
function stripInlineCodeSpans(line) {
  return line.replace(/(`+)[^`]*?\1/g, (match) => ' '.repeat(match.length));
}

/**
 * Parse a Markdown link destination, stripping angle brackets and optional title.
 */
function normalizeLinkTarget(rawTarget) {
  let target = rawTarget.trim();
  if (!target) return '';

  if (target.startsWith('<')) {
    const closeIdx = target.indexOf('>');
    if (closeIdx > 1) {
      return target.slice(1, closeIdx).trim();
    }
  }

  // Strip optional title separated by whitespace: path/to/file.md "Title"
  const whitespaceIdx = target.search(/\s/);
  if (whitespaceIdx !== -1) {
    target = target.slice(0, whitespaceIdx);
  }
  return target.trim();
}

/**
 * Split a GFM table row into cells, respecting escaped pipes (\|).
 */
function countTableColumns(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }

  let columns = 1;
  let backslashCount = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\') {
      backslashCount += 1;
      continue;
    }
    if (ch === '|' && backslashCount % 2 === 0) {
      columns += 1;
    }
    backslashCount = 0;
  }
  return columns;
}

function isTableDelimiterRow(line) {
  if (!line.includes('|')) return false;
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

function isTrackedConfigOrMarkdown(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.includes('node_modules/') || normalized.startsWith('dist/')) {
    return false;
  }
  const base = path.basename(normalized);
  if (CONFIG_BASENAMES.has(base) || base.startsWith('.env')) {
    return true;
  }
  if (/\.config\.[cm]?[jt]s$/i.test(base)) {
    return true;
  }
  const ext = path.extname(base).toLowerCase();
  return CONFIG_EXTENSIONS.has(ext);
}

function collectSecretScanFiles() {
  const fileSet = new Set(DOC_FILES);

  // Include workflow files even before initial git add.
  if (existsSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'))) {
    fileSet.add('.github/workflows/ci.yml');
  }

  try {
    const stdout = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const entry of stdout.split('\0')) {
      if (!entry) continue;
      if (isTrackedConfigOrMarkdown(entry)) {
        fileSet.add(entry.replace(/\\/g, '/'));
      }
    }
  } catch {
    // Fallback if git metadata is unavailable: scan core config files alongside DOC_FILES.
    for (const fallback of ['.env.example', 'docker-compose.yml', '.gitignore']) {
      if (existsSync(path.join(repoRoot, fallback))) {
        fileSet.add(fallback);
      }
    }
  }

  return Array.from(fileSet).sort();
}

function main() {
  const failures = [];
  let totalLinksChecked = 0;
  let totalTablesChecked = 0;
  let totalTableRowsChecked = 0;

  // 1-3. Validate Markdown links/anchors, GFM tables, and local path leaks across DOC_FILES.
  for (const relDocPath of DOC_FILES) {
    const absDocPath = path.join(repoRoot, relDocPath);
    if (!existsSync(absDocPath)) {
      failures.push(`${relDocPath}: required documentation file is missing`);
      continue;
    }

    const content = readFileSync(absDocPath, 'utf8');
    const parsedLines = parseMarkdownLines(content);

    // Pre-populate heading cache for this document.
    getHeadingSlugs(absDocPath);

    // 1. Check relative file links and # heading anchors.
    const linkRegex = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
    for (const { lineNumber, text, inCodeFence } of parsedLines) {
      if (inCodeFence) continue;
      const sanitizedLine = stripInlineCodeSpans(text);
      let match;
      while ((match = linkRegex.exec(sanitizedLine)) !== null) {
        const target = normalizeLinkTarget(match[1]);
        if (!target) continue;

        if (/^(?:https?:|mailto:|tel:|data:)/i.test(target)) {
          continue;
        }

        totalLinksChecked += 1;

        if (/^file:\/\//i.test(target)) {
          failures.push(`${relDocPath}:${lineNumber}: forbidden file:// link (${target})`);
          continue;
        }

        const hashIndex = target.indexOf('#');
        const rawFilePart = hashIndex === -1 ? target : target.slice(0, hashIndex);
        const rawAnchorPart = hashIndex === -1 ? '' : target.slice(hashIndex + 1);

        let decodedFilePart = rawFilePart;
        let decodedAnchorPart = rawAnchorPart;
        try {
          decodedFilePart = decodeURIComponent(rawFilePart);
          decodedAnchorPart = decodeURIComponent(rawAnchorPart);
        } catch {
          // Keep raw strings if not valid URI-encoding.
        }

        const targetAbsPath = decodedFilePart
          ? path.resolve(path.dirname(absDocPath), decodedFilePart)
          : absDocPath;

        if (!existsSync(targetAbsPath)) {
          failures.push(`${relDocPath}:${lineNumber}: broken relative link -> "${target}"`);
          continue;
        }

        if (decodedAnchorPart) {
          const isMarkdownTarget =
            targetAbsPath.toLowerCase().endsWith('.md') && statSync(targetAbsPath).isFile();
          if (isMarkdownTarget) {
            const targetSlugs = getHeadingSlugs(targetAbsPath);
            const normalizedAnchor = decodedAnchorPart.toLowerCase();
            if (!targetSlugs.has(normalizedAnchor)) {
              failures.push(
                `${relDocPath}:${lineNumber}: broken heading anchor -> "${target}" (missing #${normalizedAnchor})`
              );
            }
          }
        }
      }
    }

    // 2. Check GFM table column consistency.
    for (let i = 0; i < parsedLines.length - 1; i++) {
      const header = parsedLines[i];
      const divider = parsedLines[i + 1];

      if (header.inCodeFence || divider.inCodeFence) continue;
      if (!header.text.includes('|') || !isTableDelimiterRow(divider.text)) continue;

      totalTablesChecked += 1;
      const expectedCols = countTableColumns(header.text);
      const dividerCols = countTableColumns(divider.text);
      totalTableRowsChecked += 2;

      if (dividerCols !== expectedCols) {
        failures.push(
          `${relDocPath}:${divider.lineNumber}: GFM table delimiter has ${dividerCols} columns, expected ${expectedCols} (header at line ${header.lineNumber})`
        );
      }

      let rowIdx = i + 2;
      while (rowIdx < parsedLines.length) {
        const row = parsedLines[rowIdx];
        if (row.inCodeFence || row.text.trim() === '' || !row.text.includes('|')) {
          break;
        }
        const rowCols = countTableColumns(row.text);
        totalTableRowsChecked += 1;
        if (rowCols !== expectedCols) {
          failures.push(
            `${relDocPath}:${row.lineNumber}: GFM table row has ${rowCols} columns, expected ${expectedCols} (header at line ${header.lineNumber})`
          );
        }
        rowIdx += 1;
      }

      i = rowIdx - 1;
    }

    // 3. Check for leaked local machine paths across all lines (including code blocks).
    for (const { lineNumber, text } of parsedLines) {
      for (const pattern of LOCAL_PATH_PATTERNS) {
        if (pattern.regex.test(text)) {
          failures.push(`${relDocPath}:${lineNumber}: leaked ${pattern.label}`);
        }
      }
    }
  }

  // 4. Scan tracked Markdown & config files for secret key patterns.
  const secretScanFiles = collectSecretScanFiles();
  let secretFilesScanned = 0;

  for (const relPath of secretScanFiles) {
    const absPath = path.join(repoRoot, relPath);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) continue;

    secretFilesScanned += 1;
    const lines = readFileSync(absPath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.regex.test(lines[i])) {
          failures.push(`${relPath}:${i + 1}: matched forbidden secret pattern (${pattern.label})`);
        }
      }
    }
  }

  if (failures.length > 0) {
    console.error(`[check-docs] FAIL (${failures.length} issue(s) found):`);
    for (const issue of failures) {
      console.error(`  - ${issue}`);
    }
    process.exit(1);
  }

  console.log(
    `[check-docs] PASS | docs=${DOC_FILES.length} | links=${totalLinksChecked} (0 broken) | tables=${totalTablesChecked} (${totalTableRowsChecked} rows) | local-paths=0 | secret-scan=${secretFilesScanned} files (0 leaks)`
  );
}

main();
