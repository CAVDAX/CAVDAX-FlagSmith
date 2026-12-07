/**
 * GitHub Repository Flagsmith AST Scanner
 * Fetches source files from a connected GitHub repository via Git Trees & Contents APIs
 * and runs AstScanner to discover Flagsmith SDK calls and structural dependencies.
 */

import path from 'path';
import { AstScanner, SUPPORTED_EXTENSIONS } from '../../core/ingestion/astScanner.js';

const NAME_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_FILES = 40;
const MAX_FILE_BYTES = 100 * 1024;

const REMOTE_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '__pycache__', 'target', 'vendor', '.turbo',
]);

const ALLOWED_RELS = new Set([
  'DEPENDS_ON', 'ENABLES', 'BLOCKS', 'GUARDS',
  'CO_OCCURS_AND', 'CO_OCCURS_OR', 'CO_OCCURS_HOOK',
]);

const JUNK_FLAG_NAMES = new Set([
  'forEach', 'length', 'includes', 'sort', 'getValue', 'hasFeature', 'isFeatureEnabled',
  'getFeatureValue', 'map', 'filter', 'slice', 'push', 'pop', 'shift', 'unshift',
  'keys', 'values', 'entries', 'toString', 'toLocaleString', 'valueOf', 'apply', 'bind',
  'call', 'reduce', 'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'concat', 'join', 'flat', 'flatMap', 'fill', 'copyWithin',
  'status', 'state', 'data', 'result', 'error', 'name', 'type', 'id', 'count', 'items',
  'enabled', 'disabled', 'value', 'options', 'config', 'append', 'extend', 'insert', 'remove', 'clear',
]);

function shouldSkipPath(filePath) {
  const parts = filePath.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (REMOTE_SKIP_DIRS.has(parts[i])) return true;
  }
  return false;
}

async function ghFetch(url, token, fetchImpl = fetch) {
  const headers = {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'CAVDAX-FlagSmith-Scanner/1.0',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetchImpl(url, { headers, redirect: 'error' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`GitHub API HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Scans a GitHub repository for Flagsmith SDK calls using AstScanner.
 */
export async function scanGithubRepoFlags({
  token,
  owner,
  repo,
  branch = 'main',
  fetchImpl = fetch,
}) {
  if (!owner || !repo || !NAME_RE.test(owner) || !NAME_RE.test(repo)) {
    throw new Error('Invalid repository owner or name.');
  }

  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const treeData = await ghFetch(treeUrl, token, fetchImpl);
  const allEntries = Array.isArray(treeData.tree) ? treeData.tree : [];

  const eligible = allEntries.filter((entry) => {
    if (entry.type !== 'blob' || !entry.path) return false;
    if (typeof entry.size === 'number' && entry.size > MAX_FILE_BYTES) return false;
    if (shouldSkipPath(entry.path)) return false;
    const ext = path.extname(entry.path).toLowerCase();
    return SUPPORTED_EXTENSIONS.has(ext);
  });

  const selected = eligible.slice(0, MAX_FILES);
  const truncated = Boolean(treeData.truncated) || eligible.length > MAX_FILES;

  const scanner = new AstScanner();
  const discoveredFlags = new Set();
  const discoveredDeps = [];
  const depKeys = new Set();
  let filesScanned = 0;

  for (const entry of selected) {
    const encodedPath = entry.path.split('/').map(encodeURIComponent).join('/');
    const fileUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
    let fileJson;
    try {
      fileJson = await ghFetch(fileUrl, token, fetchImpl);
    } catch {
      continue;
    }
    if (!fileJson || typeof fileJson.content !== 'string') continue;

    const code = Buffer.from(fileJson.content, fileJson.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    filesScanned += 1;

    const analysis = scanner.analyzeDependencies(code, entry.path);
    for (const f of analysis.flags) {
      if (!JUNK_FLAG_NAMES.has(f)) {
        discoveredFlags.add(f);
      }
    }
    for (const dep of analysis.dependencies) {
      if (JUNK_FLAG_NAMES.has(dep.sourceFlag) || JUNK_FLAG_NAMES.has(dep.targetFlag)) continue;
      const key = `${dep.sourceFlag}->${dep.targetFlag}:${dep.relationship}:${entry.path}`;
      if (!depKeys.has(key)) {
        depKeys.add(key);
        discoveredDeps.push(dep);
      }
    }
  }

  return {
    flags: [...discoveredFlags],
    dependencies: discoveredDeps,
    filesScanned,
    truncated,
  };
}

/**
 * Persists scanned repository flags and AST edges into FalkorDB scoped to repoName.
 * Uses ON CREATE SET so existing Flagsmith enabled states are not overwritten.
 */
export async function ingestRepoFlagScan(graph, repoName, scanResult) {
  const repo = String(repoName || '');
  const flags = Array.isArray(scanResult?.flags) ? scanResult.flags : [];
  const dependencies = Array.isArray(scanResult?.dependencies) ? scanResult.dependencies : [];

  let featuresIngested = 0;
  let dependenciesIngested = 0;

  for (const flagName of flags) {
    if (!flagName || JUNK_FLAG_NAMES.has(flagName)) continue;
    await graph.query(
      `
      MERGE (f:FlagsmithFeature {name: $name, repo: $repo})
      ON CREATE SET f.id = $id,
                    f.enabled = false,
                    f.description = '',
                    f.tags = '[]',
                    f.createdAt = timestamp()
      SET f.seenInCode = true,
          f.updatedAt = timestamp()
      RETURN f.name AS name
      `,
      { params: { name: flagName, repo, id: flagName } },
    );
    featuresIngested += 1;
  }

  for (const dep of dependencies) {
    if (!dep?.sourceFlag || !dep?.targetFlag) continue;
    if (JUNK_FLAG_NAMES.has(dep.sourceFlag) || JUNK_FLAG_NAMES.has(dep.targetFlag)) continue;
    const relType = ALLOWED_RELS.has(dep.relationship) ? dep.relationship : 'DEPENDS_ON';
    await graph.query(
      `
      MERGE (s:FlagsmithFeature {name: $sourceFlag, repo: $repo})
      ON CREATE SET s.id = $sourceFlag, s.enabled = false, s.description = '', s.tags = '[]', s.createdAt = timestamp()
      MERGE (t:FlagsmithFeature {name: $targetFlag, repo: $repo})
      ON CREATE SET t.id = $targetFlag, t.enabled = false, t.description = '', t.tags = '[]', t.createdAt = timestamp()
      MERGE (s)-[r:${relType} {confidence: $confidence, signal: $signal, file: $file, repo: $repo}]->(t)
      RETURN s.name, t.name
      `,
      {
        params: {
          sourceFlag: dep.sourceFlag,
          targetFlag: dep.targetFlag,
          confidence: Number(dep.confidence ?? 0.8),
          signal: String(dep.signal || 'AST_STATIC'),
          file: String(dep.file || ''),
          repo,
        },
      },
    );
    dependenciesIngested += 1;
  }

  return { featuresIngested, dependenciesIngested };
}
