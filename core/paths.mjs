/**
 * Safe path discovery for AGY appData/brain directories and plugin data storage.
 * Read-only on AGY brain directories; writes occur only in plugin data dir.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(__dirname, '..');

/**
 * Safely list directory entry names.
 * @param {string} dirPath
 * @returns {string[]}
 */
export function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

/**
 * Safely stat a file or directory.
 * @param {string} targetPath
 * @returns {{ mtimeMs: number, size: number, isFile: boolean, isDirectory: boolean } | null}
 */
export function safeStat(targetPath) {
  try {
    const s = statSync(targetPath);
    return {
      mtimeMs: s.mtimeMs,
      size: s.size,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  } catch {
    return null;
  }
}

/**
 * Discover AGY appData directories containing a `brain/` folder.
 * Mirrors the official swarm_board discovery convention.
 * @param {string[] | null | undefined} overrideDirs
 * @returns {string[]}
 */
export function findAppDataDirs(overrideDirs) {
  if (Array.isArray(overrideDirs) && overrideDirs.length > 0) {
    return overrideDirs.filter((d) => typeof d === 'string' && existsSync(join(d, 'brain')));
  }

  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    if (existsSync(join(execDataDir, 'brain'))) return [execDataDir];
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return [appData];
    }
  }

  const geminiRoot = join(homedir(), '.gemini');
  return safeReaddir(geminiRoot)
    .sort()
    .map((name) => join(geminiRoot, name))
    .filter((candidate) => existsSync(join(candidate, 'brain')));
}

/**
 * Resolve persistent plugin data directory for config.json and hooks_events.jsonl.
 * @param {string | null | undefined} overrideDir
 * @returns {string}
 */
export function resolvePluginDataDir(overrideDir) {
  if (overrideDir && typeof overrideDir === 'string') return overrideDir;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  return join(PLUGIN_ROOT, '.data');
}

/**
 * List discovered transcript.jsonl files across appData directories, sorted newest first.
 * @param {string[]} appDataDirs
 * @returns {Array<{ conversationId: string, appDataDir: string, transcriptPath: string, swarmDir: string, mtimeMs: number, size: number }>}
 */
export function listTranscriptFiles(appDataDirs) {
  const results = [];
  const seen = new Set();

  for (const appDataDir of appDataDirs) {
    const brainDir = join(appDataDir, 'brain');
    for (const entry of safeReaddir(brainDir)) {
      if (!entry || entry === 'tempmediaStorage' || entry.startsWith('.')) continue;
      const convDir = join(brainDir, entry);
      const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      const st = safeStat(transcriptPath);
      if (!st || !st.isFile) continue;
      const key = `${appDataDir}::${entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        conversationId: entry,
        appDataDir,
        transcriptPath,
        swarmDir: join(convDir, '.system_generated', 'swarm'),
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}
