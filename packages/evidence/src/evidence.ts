// src/cli/evidence.ts — "done" with something to show for it (docs/46 §5).
//
// A turn that changed files ends; before it is called done, is there evidence for the kind of change it made? What this file does is only
// the bookkeeping and the verdict: it keeps what happened in the turn (which files were edited and when, which commands ran and how
// they ended, which pictures the model looked at), and, given the judgements — what KIND of change this was, which of the commands
// were checks — says what evidence there is and what is missing. Who judges is not here (cli/evidence-judge.ts: the gateway's small
// model; no list of file extensions, no list of command names). What a kind needs is data: DEFAULT_REQUIRES, overridable by the team.
//
// The one rule the program enforces: evidence counts only if it is NEWER than the last edit — a test run before the final change says
// nothing about the final change. It never blocks a turn: a missing piece is said, to the model once (to produce it or to say plainly
// that it is not verified) and to the person always.
import * as path from 'node:path';
import { isSensitivePath } from './sensitive.ts';
import { t } from './strings.ts';

/** Secrets are not read aloud to anyone: keys and bearer tokens in a command or a changed line are blotted out. */
export function redactString(text: string): string {
  return text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,})/g, '****').replace(/(Bearer\s+)\S+/gi, '$1****').replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)\S+/gi, '$1****');
}
const sensitiveReadDenied = isSensitivePath;

/** Every message the gate sends the model begins so; the screen shows it as a note, not as something the person said. */
export const HARNESS_MARK = 'Evidence check — this message is from the harness';

export type ChangeKind = 'ui' | 'behavior';
export type EvidenceId = 'check' | 'image';
export const CHANGE_KINDS: readonly ChangeKind[] = ['ui', 'behavior'];
/** What each kind of change needs shown: a change to what is seen also needs a look at the rendered result (`read_image` on a screenshot). */
export const DEFAULT_REQUIRES: Readonly<Record<ChangeKind, readonly EvidenceId[]>> = { ui: ['check', 'image'], behavior: ['check'] };

export interface EvidenceRun { command: string; ok: boolean; at: number }
export interface EvidenceSnapshot {
  /** files edited in the turn → when last */
  edits: ReadonlyMap<string, number>;
  runs: readonly EvidenceRun[];
  images: ReadonlyArray<{ path: string; at: number }>;
  /** lines added + removed per edited file */
  lines: ReadonlyMap<string, number>;
  /** a few of the changed lines of each file (`- old` / `+ new`), as the judge reads them */
  samples: ReadonlyMap<string, readonly string[]>;
  /** the time of the last edit; null when nothing was edited */
  lastEditAt: number | null;
}

export interface EvidenceLog {
  noteEdit(file: string, lines?: number, at?: number, sample?: readonly string[]): void;
  noteRun(run: { command: string; ok: boolean; at?: number }): void;
  noteImage(file: string, at?: number): void;
  reset(): void;
  snapshot(): EvidenceSnapshot;
}

const MAX_SAMPLE = 30; const MAX_RUNS = 200; const MAX_IMAGES = 100; const MAX_EDITS = 2000;

/** How a call is named for the judge: a shell command as it is, any other tool by name and its (short) arguments. */
export function callLabel(name: string, args: unknown): string {
  const command = (args as { command?: unknown } | null)?.command;
  if ((name === 'Bash' || name === 'bash') && typeof command === 'string') return redactString(command).slice(0, 300);
  let a = ''; try { a = JSON.stringify(args ?? {}); } catch { /* unprintable arguments: the name alone */ }
  return redactString(`${name} ${a}`.trim()).slice(0, 300);
}

/** The changed lines of a diff as `- old` / `+ new`, blanks left out (what the judge reads besides the file's name). */
export function changedLines(entries: ReadonlyArray<{ type: string; content: string }> | undefined, max = 30): string[] {
  const out: string[] = [];
  for (const e of entries ?? []) { if (out.length >= max) break; if ((e.type === 'add' || e.type === 'remove') && e.content.trim()) out.push(`${e.type === 'add' ? '+' : '-'} ${redactString(e.content.trim())}`); }
  return out;
}

export function createEvidenceLog(now: () => number = Date.now): EvidenceLog {
  const edits = new Map<string, number>(); const lines = new Map<string, number>(); const samples = new Map<string, string[]>(); const runs: EvidenceRun[] = []; const images: Array<{ path: string; at: number }> = [];
  let last: number | null = null;
  return {
    noteEdit(file, n = 0, at = now(), sample) {
      if (sample && sensitiveReadDenied(file)) sample = undefined;          // a secrets file's lines are not read aloud to anyone
      if (edits.size < MAX_EDITS || edits.has(file)) { edits.set(file, at); lines.set(file, (lines.get(file) ?? 0) + Math.max(0, n)); if (sample?.length) samples.set(file, [...(samples.get(file) ?? []), ...sample].slice(-MAX_SAMPLE)); } last = Math.max(last ?? 0, at); },
    noteRun(r) { runs.push({ command: r.command, ok: r.ok, at: r.at ?? now() }); if (runs.length > MAX_RUNS) runs.shift(); },
    noteImage(file, at = now()) { images.push({ path: file, at }); if (images.length > MAX_IMAGES) images.shift(); },
    reset() { edits.clear(); lines.clear(); samples.clear(); runs.length = 0; images.length = 0; last = null; },
    snapshot() { return { edits: new Map(edits), lines: new Map(lines), samples: new Map(samples), runs: [...runs], images: [...images], lastEditAt: last }; },
  };
}

export interface EvidenceFound { id: EvidenceId; /** what it was: the command, the picture */ detail: string }
export interface EvidenceReport {
  /** what the judge said this change was (empty: nothing it counts as needing evidence) */
  kinds: ChangeKind[];
  required: EvidenceId[];
  found: EvidenceFound[];
  missing: EvidenceId[];
  /** a check that ran after the last edit and did not pass */
  failed: string[];
}

/** The evidence a change of these kinds needs, in a stable order, without repeats. */
export function requiredFor(kinds: readonly ChangeKind[], requires: Readonly<Record<ChangeKind, readonly EvidenceId[]>> = DEFAULT_REQUIRES): EvidenceId[] {
  const out: EvidenceId[] = [];
  for (const k of kinds) for (const id of requires[k] ?? []) if (!out.includes(id)) out.push(id);
  return out;
}

/** The verdict. `checks`: the commands the judge said run tests or checks. */
export function evaluate(snap: EvidenceSnapshot, kinds: readonly ChangeKind[], checks: ReadonlySet<string>, requires: Readonly<Record<ChangeKind, readonly EvidenceId[]>> = DEFAULT_REQUIRES): EvidenceReport {
  const required = requiredFor(kinds, requires);
  const after = snap.lastEditAt ?? 0;
  const found: EvidenceFound[] = []; const failed: string[] = [];
  const checkRuns = snap.runs.filter((r) => checks.has(r.command) && r.at >= after);
  const latest = new Map<string, EvidenceRun>(); for (const r of checkRuns) latest.set(r.command, r);          // the last run of a command is the one that counts: a pass followed by a failure is a failure
  const passed = [...latest.values()].reverse().find((r) => r.ok);
  if (passed) found.push({ id: 'check', detail: passed.command });
  for (const r of latest.values()) if (!r.ok && !failed.includes(r.command)) failed.push(r.command);
  const image = [...snap.images].reverse().find((i) => i.at >= after);
  if (image) found.push({ id: 'image', detail: path.basename(image.path) });
  const have = new Set(found.map((f) => f.id));
  return { kinds: [...kinds], required, found, missing: required.filter((id) => !have.has(id)), failed };
}

const short = (s: string, n: number): string => { const x = s.replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };

/** What the person is shown after the turn. Null when nothing was required (nothing to say). */
export function formatEvidence(r: EvidenceReport): string | null {
  if (r.required.length === 0) return null;
  const lines: string[] = [];
  for (const f of r.found) lines.push(`${f.id === 'check' ? t('evidence.found.check', { cmd: short(f.detail, 60) }) : t('evidence.found.image', { file: short(f.detail, 40) })}`);
  for (const id of r.missing) lines.push(id === 'check' ? (r.failed.length > 0 ? t('evidence.missing.checkFailed', { cmd: short(r.failed[0]!, 60) }) : t('evidence.missing.check')) : t('evidence.missing.image'));
  const kinds = r.kinds.map((k) => t(`evidence.kind.${k}`)).join(t('evidence.kind.sep'));
  return `${r.missing.length === 0 ? '✓' : '⚠'} ${t('evidence.head', { kinds })}\n${lines.map((l) => `  ${l}`).join('\n')}`;
}

/** The message to the model, once: what is missing, and that the person will be told either way. From the harness, not the user. */
export function nudgeText(r: EvidenceReport): string {
  const what = r.missing.map((id) => (id === 'check'
    ? (r.failed.length > 0 ? `the checks you ran after your last edit did not pass (${short(r.failed[0]!, 80)}): fix it or say plainly that it fails` : 'no test, type check, lint or build was run after your last edit')
    : 'you have not looked at the rendered result after your last edit (render it to an image, e.g. a screenshot, then look at it with the read_image tool)')).join('; ');
  return [
    `${HARNESS_MARK}, not from the user.`,
    `You changed ${r.kinds.length > 0 ? r.kinds.map((k) => (k === 'ui' ? 'what the user sees' : 'how the program behaves')).join(' and ') : 'files'}, and ${what}.`,
    'Do what is missing now, if you can: run the project\'s tests or checks, or render the result and look at it. If you cannot, say so plainly in one line — "not verified: <what>" — instead of calling the work done. Then stop; do not start other work.',
    'The person is shown what was and was not verified either way.',
  ].join('\n');
}
