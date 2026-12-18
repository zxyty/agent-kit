// src/cli/evidence-gate.ts — the gate at the end of a turn that changed files (docs/46 §5).
//
// What it does: asks the judge what kind of change this was and which commands were checks, looks at the evidence log, and says what was
// and was not shown. If something is missing it asks the model ONCE (a synthetic turn from the harness) to produce it or to say plainly
// that it is not verified, then looks again and tells the person what there is. It never blocks and never repeats: no judge, no verdict, a
// failure, Esc — the turn is simply done, with nothing said that was not known.
import { evaluate, formatEvidence, nudgeText, type ChangeKind, type EvidenceLog, type EvidenceReport } from './evidence.ts';
import type { EvidenceJudge } from './judge.ts';
/** How many different commands of a turn are asked about (the last ones) when looking for a test or check run. */
const MAX_COMMANDS = 20;

export type EvidenceMode = 'off' | 'on';
/** `evidenceBeforeDone`: what the person set, else on for the interactive screen and off for one-shot runs and unattended stars (no extra model calls unasked). */
export function evidenceMode(settings: { evidenceBeforeDone?: unknown }, interactive: boolean): EvidenceMode {
  const v = settings.evidenceBeforeDone;
  if (v === 'off' || v === 'on') return v;
  return interactive ? 'on' : 'off';
}

export interface EvidenceGateDeps {
  log: EvidenceLog;
  judge: EvidenceJudge;
  /** Runs the nudge as a turn of the harness; resolves false when it did not run (stopped). */
  fix(prompt: string): Promise<boolean>;
  /** Says a line to the person. */
  note(text: string): void;
  /** Esc / stop: nothing more is asked. */
  signal?: AbortSignal;
}
export interface EvidenceGateResult { asked: boolean; nudged: boolean; report: EvidenceReport | null }

export async function runEvidenceGate(d: EvidenceGateDeps): Promise<EvidenceGateResult> {
  const none: EvidenceGateResult = { asked: false, nudged: false, report: null };
  const first = d.log.snapshot();
  if (first.edits.size === 0 || !d.judge.ready()) return none;
  const kinds: ChangeKind[] | null = await d.judge.kinds([...first.edits.keys()].map((file) => ({ file, lines: first.lines.get(file) ?? 0, sample: first.samples.get(file) ?? [] })), d.signal);
  if (!kinds || kinds.length === 0 || d.signal?.aborted) return { ...none, asked: true };
  const requires = d.judge.requires();
  const verdicts = new Map<string, boolean>();                          // command → was it a check (asked once)
  const look = async (): Promise<EvidenceReport | null> => {
    const snap = d.log.snapshot();
    const after = snap.lastEditAt ?? 0;          // only what ran after the last edit can be evidence: older calls must not crowd the window
    const recent = [...new Set(snap.runs.filter((r) => r.at >= after).map((r) => r.command))].slice(-MAX_COMMANDS);
    const unknown = recent.filter((c) => !verdicts.has(c));
    if (unknown.length > 0) {
      const got = await d.judge.checks(unknown, d.signal);
      if (!got) return null;                                            // no verdict on the commands: nothing can be said about checks
      for (const c of unknown) verdicts.set(c, got.has(c));
    }
    return evaluate(snap, kinds, new Set(recent.filter((c) => verdicts.get(c))), requires);
  };
  let report = await look();
  if (!report || d.signal?.aborted) return { asked: true, nudged: false, report };
  let nudged = false;
  if (report.missing.length > 0) {
    nudged = true;
    const ran = await d.fix(nudgeText(report));
    if (ran && !d.signal?.aborted) { const again = await look(); if (!again) return { asked: true, nudged, report };          // the second look gave no verdict: the first one is out of date, say nothing rather than that
      report = again; }
  }
  const text = formatEvidence(report);
  if (text) d.note(text);
  return { asked: true, nudged, report };
}
