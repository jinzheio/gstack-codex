/**
 * Tests for find-browse binary locator.
 */

import { describe, test, expect } from 'bun:test';
import { candidateBinaryPaths, locateBinary } from '../src/find-browse';
import { existsSync } from 'fs';
import { join } from 'path';

describe('locateBinary', () => {
  test('candidate paths prefer local Codex installs before Claude fallbacks', () => {
    const paths = candidateBinaryPaths('/repo', '/home/tester');
    expect(paths.slice(0, 2)).toEqual([
      join('/repo', '.codex', 'skills', 'gstack', 'browse', 'dist', 'browse'),
      join('/repo', '.claude', 'skills', 'gstack', 'browse', 'dist', 'browse'),
    ]);
    expect(paths.slice(2)).toEqual([
      join('/home/tester', '.codex', 'skills', 'gstack', 'browse', 'dist', 'browse'),
      join('/home/tester', '.claude', 'skills', 'gstack', 'browse', 'dist', 'browse'),
    ]);
  });

  test('returns first existing candidate path', () => {
    const result = locateBinary(['/definitely/missing', process.execPath, '/also/missing']);
    expect(result).toBe(process.execPath);
  });

  test('returns null when no binary exists at known paths', () => {
    const result = locateBinary(['/missing/one', '/missing/two']);
    expect(result).toBeNull();
  });

  test('returns string path when binary exists', () => {
    const result = locateBinary();
    if (result !== null) {
      expect(existsSync(result)).toBe(true);
    }
  });
});
