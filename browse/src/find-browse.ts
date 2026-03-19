/**
 * find-browse — locate the gstack browse binary.
 *
 * Compiled to browse/dist/find-browse (standalone binary, no bun runtime needed).
 * Outputs the absolute path to the browse binary on stdout, or exits 1 if not found.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const SKILL_HOMES = ['.codex', '.claude'] as const;

// ─── Binary Discovery ───────────────────────────────────────────

function getGitRoot(): string | null {
  try {
    const proc = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (proc.exitCode !== 0) return null;
    return proc.stdout.toString().trim();
  } catch {
    return null;
  }
}

export function candidateBinaryPaths(root = getGitRoot(), home = homedir()): string[] {
  const candidates: string[] = [];

  if (root) {
    for (const skillHome of SKILL_HOMES) {
      candidates.push(join(root, skillHome, 'skills', 'gstack', 'browse', 'dist', 'browse'));
    }
  }

  for (const skillHome of SKILL_HOMES) {
    candidates.push(join(home, skillHome, 'skills', 'gstack', 'browse', 'dist', 'browse'));
  }

  return candidates;
}

export function locateBinary(paths = candidateBinaryPaths()): string | null {
  for (const candidate of paths) {
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  const bin = locateBinary();
  if (!bin) {
    process.stderr.write('ERROR: browse binary not found. Run: cd <skill-dir> && ./setup\n');
    process.exit(1);
  }

  console.log(bin);
}

main();
