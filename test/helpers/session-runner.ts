/**
 * Session-runner subprocess wrapper for skill E2E testing.
 *
 * Spawns either `claude -p` or `codex exec --json` as a completely independent
 * process, pipes the prompt via stdin, streams JSONL for real-time progress,
 * and scans the transcript for browse errors.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

const GSTACK_DEV_DIR = path.join(os.homedir(), '.gstack-dev');
const HEARTBEAT_PATH = path.join(GSTACK_DEV_DIR, 'e2e-live.json');
export const SESSION_RUNNER_ENV = 'GSTACK_E2E_CLI';
export type SessionRunnerCli = 'claude' | 'codex';

/** Sanitize test name for use as filename: strip leading slashes, replace / with - */
export function sanitizeTestName(name: string): string {
  return name.replace(/^\/+/, '').replace(/\//g, '-');
}

/** Atomic write: write to .tmp then rename. Non-fatal on error. */
function atomicWriteSync(filePath: string, data: string): void {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

export interface CostEstimate {
  inputChars: number;
  outputChars: number;
  estimatedTokens: number;
  estimatedCost: number;  // USD
  turnsUsed: number;
}

export interface SkillTestResult {
  toolCalls: Array<{ tool: string; input: any; output: string }>;
  browseErrors: string[];
  exitReason: string;
  duration: number;
  output: string;
  costEstimate: CostEstimate;
  transcript: any[];
}

const BROWSE_ERROR_PATTERNS = [
  /Unknown command: \w+/,
  /Unknown snapshot flag: .+/,
  /ERROR: browse binary not found/,
  /Server failed to start/,
  /no such file or directory.*browse/i,
];

// --- Testable NDJSON parser ---

export interface ParsedNDJSON {
  transcript: any[];
  resultLine: any | null;
  turnCount: number;
  toolCallCount: number;
  toolCalls: Array<{ tool: string; input: any; output: string }>;
}

function commandExists(command: string): boolean {
  const check = spawnSync('sh', ['-lc', `command -v ${command} >/dev/null 2>&1`], {
    stdio: 'ignore',
  });
  return check.status === 0;
}

export function resolveSessionRunnerKind(
  env: Record<string, string | undefined> = process.env,
  availability: Partial<Record<SessionRunnerCli, boolean>> = {},
): SessionRunnerCli {
  const requested = (env[SESSION_RUNNER_ENV] || 'auto').toLowerCase();
  const available = {
    claude: availability.claude ?? commandExists('claude'),
    codex: availability.codex ?? commandExists('codex'),
  };

  if (requested === 'claude' || requested === 'codex') {
    if (!available[requested]) {
      throw new Error(`\`${requested}\` is not installed but ${SESSION_RUNNER_ENV}=${requested} was requested.`);
    }
    return requested;
  }

  if (requested !== 'auto') {
    throw new Error(`Unsupported ${SESSION_RUNNER_ENV} value: ${requested}. Expected auto, claude, or codex.`);
  }

  if (available.codex) return 'codex';
  if (available.claude) return 'claude';

  throw new Error(`Neither \`claude\` nor \`codex\` is installed. Set ${SESSION_RUNNER_ENV}=claude|codex after installing one.`);
}

function normalizeClaudeToolInput(name: string, input: any): any {
  if (name === 'Bash' && typeof input?.command === 'string') {
    return input.command;
  }
  return input || {};
}

function flattenToolResult(result: any): string {
  const chunks: string[] = [];

  if (typeof result?.stdout === 'string' && result.stdout) chunks.push(result.stdout);
  if (typeof result?.stderr === 'string' && result.stderr) chunks.push(result.stderr);

  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (typeof item?.text === 'string' && item.text) {
        chunks.push(item.text);
      }
    }
  }

  return chunks.join('\n').trim();
}

function unwrapShellCommand(command: string): string {
  let normalized = command.trim();
  const shellMatch = normalized.match(/^(?:\/bin\/(?:zsh|bash)|sh)\s+-lc?\s+([\s\S]+)$/);
  if (shellMatch?.[1]) normalized = shellMatch[1].trim();

  if (
    (normalized.startsWith('"') && normalized.endsWith('"'))
    || (normalized.startsWith('\'') && normalized.endsWith('\''))
  ) {
    normalized = normalized.slice(1, -1);
  }

  return normalized
    .replace(/\\"/g, '"')
    .replace(/\\'/g, '\'');
}

function extractWriteTarget(command: string): string | null {
  const patterns = [
    /(?:^|[^0-9])(?:>>|>)\s*["']?([^"'`\s|;]+)["']?/,
    /\btee\s+["']?([^"'`\s|;]+)["']?/,
    /\btouch\s+["']?([^"'`\s|;]+)["']?/,
    /\bwriteFileSync\((['"])([^'"]+)\1/,
    /\bopen\((['"])([^'"]+)\1,\s*['"][wa]/,
    /\bsed\s+-i(?:\s+["'][^"']*["'])?\s+["']?([^"'`\s|;]+)["']?/,
    /\bperl\s+-i\S*\s+["']?([^"'`\s|;]+)["']?/,
  ];

  for (const pattern of patterns) {
    const match = command.match(pattern);
    if (match?.[2]) return match[2];
    if (match?.[1]) return match[1];
  }

  return null;
}

function classifyWriteTarget(target: string | null): 'Edit' | 'Write' {
  if (!target) return 'Edit';
  if (
    /(^|\/)(qa-reports|\.gstack)(\/|$)/i.test(target)
    || /\.(md|txt|json)$/i.test(target)
    || /(?:DESIGN|CHANGELOG|README|CONTRIBUTING|ARCHITECTURE|AGENTS|CLAUDE)\.md$/i.test(target)
  ) {
    return 'Write';
  }
  return 'Edit';
}

function looksLikeWriteCommand(command: string): boolean {
  return (
    /\bapply_patch\b/i.test(command)
    || /\bsed\s+-i\b/i.test(command)
    || /\bperl\s+-i\b/i.test(command)
    || /\bwriteFileSync\b/.test(command)
    || /\bopen\([^)]*,\s*['"][wa]/.test(command)
    || /\btee\b/.test(command)
    || /\btouch\b/.test(command)
    || /(?:^|[^0-9])(?:>>|>)\s*["']?[^"'`\s|;]+/.test(command)
  );
}

function looksLikeReadCommand(command: string): boolean {
  return (
    /\bcat\b/.test(command)
    || /\bsed\s+-n\b/.test(command)
    || /\bhead\b/.test(command)
    || /\btail\b/.test(command)
    || /\bawk\b/.test(command)
    || /\bnode\s+-p\b/.test(command)
    || /\breadFileSync\b/.test(command)
    || /\bopen\([^)]*,\s*['"]r/.test(command)
  );
}

function classifyCommandExecution(command: string): { tool: string; input: any } {
  const normalized = unwrapShellCommand(command);
  const lower = normalized.toLowerCase();

  if (/\bapply_patch\b/.test(lower)) {
    return { tool: 'Edit', input: normalized };
  }

  if ((/\bcurl\b|\bwget\b/.test(lower)) && /https?:\/\//.test(normalized)) {
    return { tool: 'WebSearch', input: normalized };
  }

  if (/\brg --files\b|\bfind\b|\bls\b|\btree\b/.test(lower)) {
    return { tool: 'Glob', input: normalized };
  }

  if (/\bgit grep\b|\brg\b|\bgrep\b/.test(lower)) {
    return { tool: 'Grep', input: normalized };
  }

  if (looksLikeWriteCommand(normalized)) {
    const target = extractWriteTarget(normalized);
    return {
      tool: classifyWriteTarget(target),
      input: target || normalized,
    };
  }

  if (looksLikeReadCommand(normalized)) {
    return { tool: 'Read', input: normalized };
  }

  return { tool: 'Bash', input: normalized };
}

function wrapPromptForRunner(kind: SessionRunnerCli, prompt: string, allowedTools: string[]): string {
  if (kind !== 'codex' || allowedTools.length === 0) return prompt;

  return [
    `Harness policy: treat these Claude-style tool categories as the only allowed actions for this run: ${allowedTools.join(', ')}.`,
    'If the task would require a category outside this list, say so and stop instead of working around the restriction.',
    'Keep commands non-interactive. Never launch shells or REPLs such as `bash`, `zsh`, `sh`, `python`, `node`, `tmux`, `screen`, or editors that wait for further input.',
    'Each shell command must be self-contained. If you need a variable like `B`, define and use it in the same command, or repeat the full path directly.',
    'Unless the prompt explicitly tells you to inspect a skill file or other docs, do not read extra skill documentation first. The prompt already contains the instructions you need.',
    'Execute only the commands explicitly required by the prompt. Do not add verification commands like extra `text`, `snapshot`, `curl`, `ls`, or similar checks unless a requested command fails.',
    'Minimize narration and execute the requested steps directly.',
    prompt,
  ].join('\n\n');
}

/**
 * Parse an array of NDJSON lines into structured transcript data.
 * Pure function — no I/O, no side effects. Used by both the streaming
 * reader and unit tests.
 */
export function parseNDJSON(lines: string[]): ParsedNDJSON {
  const transcript: any[] = [];
  let resultLine: any = null;
  let turnCount = 0;
  const toolCalls: ParsedNDJSON['toolCalls'] = [];
  const toolCallsById = new Map<string, ParsedNDJSON['toolCalls'][number]>();
  let codexTurnStarts = 0;
  let codexTurnCompletions = 0;
  let codexUsage: any = null;
  let codexLastMessage = '';
  let sawCodexEvents = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      transcript.push(event);

      // Track turns and tool calls from assistant events
      if (event.type === 'assistant') {
        turnCount++;
        const content = event.message?.content || [];
        for (const item of content) {
          if (item.type === 'tool_use') {
            const toolCall = {
              tool: item.name || 'unknown',
              input: normalizeClaudeToolInput(item.name || 'unknown', item.input),
              output: '',
            };
            toolCalls.push(toolCall);
            if (item.id) toolCallsById.set(item.id, toolCall);
          }
        }
      }

      if (event.type === 'user' && event.tool_use_result?.tool_use_id) {
        const toolCall = toolCallsById.get(event.tool_use_result.tool_use_id);
        if (toolCall) {
          toolCall.output = flattenToolResult(event.tool_use_result);
        }
      }

      if (event.type === 'result') resultLine = event;

      if (
        event.type === 'thread.started'
        || event.type === 'turn.started'
        || event.type === 'turn.completed'
        || event.type === 'item.started'
        || event.type === 'item.completed'
      ) {
        sawCodexEvents = true;
      }

      if (event.type === 'turn.started') {
        codexTurnStarts++;
      }

      if (event.type === 'turn.completed') {
        codexTurnCompletions++;
        codexUsage = event.usage || codexUsage;
      }

      if (event.type === 'item.completed') {
        const item = event.item;
        if (item?.type === 'agent_message' && typeof item.text === 'string') {
          codexLastMessage = item.text;
        }
        if (item?.type === 'command_execution') {
          const classified = classifyCommandExecution(item.command || '');
          toolCalls.push({
            tool: classified.tool,
            input: classified.input,
            output: item.aggregated_output || '',
          });
        }
      }
    } catch { /* skip malformed lines */ }
  }

  if (sawCodexEvents && resultLine === null) {
    turnCount = codexTurnCompletions || codexTurnStarts || turnCount;
    resultLine = {
      type: 'result',
      subtype: 'success',
      total_cost_usd: 0,
      num_turns: turnCount,
      usage: codexUsage
        ? {
            input_tokens: codexUsage.input_tokens || 0,
            output_tokens: codexUsage.output_tokens || 0,
            cache_read_input_tokens: codexUsage.cached_input_tokens || 0,
          }
        : undefined,
      result: codexLastMessage,
    };
  }

  return { transcript, resultLine, turnCount, toolCallCount: toolCalls.length, toolCalls };
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// --- Main runner ---

export async function runSkillTest(options: {
  prompt: string;
  workingDirectory: string;
  maxTurns?: number;
  allowedTools?: string[];
  timeout?: number;
  testName?: string;
  runId?: string;
}): Promise<SkillTestResult> {
  const {
    prompt,
    workingDirectory,
    maxTurns = 15,
    allowedTools = ['Bash', 'Read', 'Write'],
    timeout = 120_000,
    testName,
    runId,
  } = options;

  const runnerKind = resolveSessionRunnerKind();
  const startTime = Date.now();
  const startedAt = new Date().toISOString();

  // Set up per-run log directory if runId is provided
  let runDir: string | null = null;
  const safeName = testName ? sanitizeTestName(testName) : null;
  if (runId) {
    try {
      runDir = path.join(GSTACK_DEV_DIR, 'e2e-runs', runId);
      fs.mkdirSync(runDir, { recursive: true });
    } catch { /* non-fatal */ }
  }

  const effectivePrompt = wrapPromptForRunner(runnerKind, prompt, allowedTools);

  // Write prompt to a temp file and pipe it via shell to avoid stdin buffering issues
  const promptFile = path.join(workingDirectory, '.prompt-tmp');
  fs.writeFileSync(promptFile, effectivePrompt);

  const claudeArgs = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--max-turns', String(maxTurns),
    '--allowed-tools', ...allowedTools,
  ];

  const shellCommand = runnerKind === 'claude'
    ? `cat "${promptFile}" | claude ${claudeArgs.map(a => `"${a}"`).join(' ')}`
    : `codex exec --json -C "${workingDirectory}" --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox - < "${promptFile}"`;

  const proc = Bun.spawn(['sh', '-c', shellCommand], {
    cwd: workingDirectory,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  // Race against timeout
  let stderr = '';
  let exitReason = 'unknown';
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeout);

  // Stream NDJSON from stdout for real-time progress
  const collectedLines: string[] = [];
  let liveTurnCount = 0;
  let liveToolCount = 0;
  const liveCommandIds = new Set<string>();
  const stderrPromise = new Response(proc.stderr).text();

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        collectedLines.push(line);

        // Real-time progress to stderr + persistent logs
        try {
          const event = JSON.parse(line);
          if (event.type === 'assistant') {
            liveTurnCount++;
            const content = event.message?.content || [];
            for (const item of content) {
              if (item.type === 'tool_use') {
                liveToolCount++;
                const elapsed = Math.round((Date.now() - startTime) / 1000);
                const progressLine = `  [${elapsed}s] turn ${liveTurnCount} tool #${liveToolCount}: ${item.name}(${truncate(JSON.stringify(item.input || {}), 80)})\n`;
                process.stderr.write(progressLine);

                // Persist progress.log
                if (runDir) {
                  try { fs.appendFileSync(path.join(runDir, 'progress.log'), progressLine); } catch { /* non-fatal */ }
                }

                // Write heartbeat (atomic)
                if (runId && testName) {
                  try {
                    const toolDesc = `${item.name}(${truncate(JSON.stringify(item.input || {}), 60)})`;
                    atomicWriteSync(HEARTBEAT_PATH, JSON.stringify({
                      runId,
                      pid: proc.pid,
                      startedAt,
                      currentTest: testName,
                      status: 'running',
                      turn: liveTurnCount,
                      toolCount: liveToolCount,
                      lastTool: toolDesc,
                      lastToolAt: new Date().toISOString(),
                      elapsedSec: elapsed,
                    }, null, 2) + '\n');
                  } catch { /* non-fatal */ }
                }
              }
            }
          }

          if (event.type === 'turn.started') {
            liveTurnCount++;
          }

          if (event.type === 'item.started' && event.item?.type === 'command_execution' && !liveCommandIds.has(event.item.id)) {
            liveCommandIds.add(event.item.id);
            liveToolCount++;
            const classified = classifyCommandExecution(event.item.command || '');
            const elapsed = Math.round((Date.now() - startTime) / 1000);
            const input = typeof classified.input === 'string'
              ? classified.input
              : JSON.stringify(classified.input || {});
            const progressLine = `  [${elapsed}s] turn ${Math.max(liveTurnCount, 1)} tool #${liveToolCount}: ${classified.tool}(${truncate(input, 80)})\n`;
            process.stderr.write(progressLine);

            if (runDir) {
              try { fs.appendFileSync(path.join(runDir, 'progress.log'), progressLine); } catch { /* non-fatal */ }
            }

            if (runId && testName) {
              try {
                const toolDesc = `${classified.tool}(${truncate(input, 60)})`;
                atomicWriteSync(HEARTBEAT_PATH, JSON.stringify({
                  runId,
                  pid: proc.pid,
                  startedAt,
                  currentTest: testName,
                  status: 'running',
                  turn: Math.max(liveTurnCount, 1),
                  toolCount: liveToolCount,
                  lastTool: toolDesc,
                  lastToolAt: new Date().toISOString(),
                  elapsedSec: elapsed,
                }, null, 2) + '\n');
              } catch { /* non-fatal */ }
            }
          }
        } catch { /* skip — parseNDJSON will handle it later */ }

        // Append raw NDJSON line to per-test transcript file
        if (runDir && safeName) {
          try { fs.appendFileSync(path.join(runDir, `${safeName}.ndjson`), line + '\n'); } catch { /* non-fatal */ }
        }
      }
    }
  } catch { /* stream read error — fall through to exit code handling */ }

  // Flush remaining buffer
  if (buf.trim()) {
    collectedLines.push(buf);
  }

  stderr = await stderrPromise;
  const exitCode = await proc.exited;
  clearTimeout(timeoutId);

  try { fs.unlinkSync(promptFile); } catch { /* non-fatal */ }

  if (timedOut) {
    exitReason = 'timeout';
  } else if (exitCode === 0) {
    exitReason = 'success';
  } else {
    exitReason = `exit_code_${exitCode}`;
  }

  const duration = Date.now() - startTime;

  // Parse all collected NDJSON lines
  const parsed = parseNDJSON(collectedLines);
  const { transcript, resultLine, toolCalls } = parsed;
  const browseErrors: string[] = [];

  // Scan transcript + stderr for browse errors
  const allText = transcript.map(e => JSON.stringify(e)).join('\n') + '\n' + stderr;
  for (const pattern of BROWSE_ERROR_PATTERNS) {
    const match = allText.match(pattern);
    if (match) {
      browseErrors.push(match[0].slice(0, 200));
    }
  }

  // Use resultLine for structured result data
  if (resultLine) {
    if (resultLine.is_error) {
      // claude -p can return subtype=success with is_error=true (e.g. API connection failure)
      exitReason = 'error_api';
    } else if (resultLine.subtype === 'success') {
      exitReason = 'success';
    } else if (exitReason === 'success' && resultLine.subtype) {
      exitReason = resultLine.subtype;
    }
  }

  // Save failure transcript to persistent run directory (or fallback to workingDirectory)
  if (browseErrors.length > 0 || exitReason !== 'success') {
    try {
      const failureDir = runDir || path.join(workingDirectory, '.gstack', 'test-transcripts');
      fs.mkdirSync(failureDir, { recursive: true });
      const failureName = safeName
        ? `${safeName}-failure.json`
        : `e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      fs.writeFileSync(
        path.join(failureDir, failureName),
        JSON.stringify({
          prompt: prompt.slice(0, 500),
          testName: testName || 'unknown',
          runner: runnerKind,
          exitReason,
          browseErrors,
          duration,
          turnAtTimeout: timedOut ? liveTurnCount : undefined,
          lastToolCall: liveToolCount > 0 ? `tool #${liveToolCount}` : undefined,
          stderr: stderr.slice(0, 2000),
          result: resultLine ? { type: resultLine.type, subtype: resultLine.subtype, result: resultLine.result?.slice?.(0, 500) } : null,
        }, null, 2),
      );
    } catch { /* non-fatal */ }
  }

  // Cost from result line (exact) or estimate from chars
  const turnsUsed = resultLine?.num_turns || 0;
  const estimatedCost = resultLine?.total_cost_usd || 0;
  const inputChars = prompt.length;
  const outputChars = (resultLine?.result || '').length;
  const estimatedTokens = (resultLine?.usage?.input_tokens || 0)
    + (resultLine?.usage?.output_tokens || 0)
    + (resultLine?.usage?.cache_read_input_tokens || 0)
    + (resultLine?.usage?.cached_input_tokens || 0);

  const costEstimate: CostEstimate = {
    inputChars,
    outputChars,
    estimatedTokens,
    estimatedCost: Math.round((estimatedCost) * 100) / 100,
    turnsUsed,
  };

  return { toolCalls, browseErrors, exitReason, duration, output: resultLine?.result || '', costEstimate, transcript };
}
