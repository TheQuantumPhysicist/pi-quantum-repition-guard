// Pure detection logic for pi-repetition-guard — no pi extension APIs here,
// so it is unit-testable in isolation (mirrors pi-todo's state.ts split).
//
// Fork of @capdiem/pi-repetition-guard (MIT). Fork changes:
// 1. English-only comments and steer messages.
// 2. Code-aware variation-loop detection: only PROSE segments count toward
//    near-repetition dominance, and the scan is suppressed while the message
//    tail sits inside an unclosed ``` code fence.
// 3. Tool-loop rule that does not block honest edit → test convergence runs.

// ── Tunable defaults (fixed, not user-configurable) ─────────────────────────
export const GUARD_STEER_MAX_RETRIES = 2;
/** Max auto-compact-and-continue cycles per logical user turn. After the retry
 *  budget is exhausted we compact the context and retry once more (cap=1), then
 *  give up. Hard-capped so the guard itself can never loop forever. */
export const MAX_COMPACTION_RETRIES = 1;
/** Rescan cadence — we re-scan only after this many new chars accumulate. */
const CHECKPOINT_CHARS = 200;
/** Smallest loop unit (chars) we treat as a runaway tape-loop. */
const MIN_PERIOD = 30;
/** Largest loop unit to scan for; capped by message length at runtime. */
const MAX_PERIOD = 3000;
/** A loop is "proven" when the last `copies × P` chars are P-periodic. */
const HARD_PERIOD_COPIES = 2;
/** Repeated-block sample length for the steer message. */
export const SAMPLE_MAX_CHARS = 200;
/** Tool-loop trigger (a): the same tool + same normalized input this many times
 *  CONSECUTIVELY → blocked as a tool-call loop. */
export const TOOL_LOOP_CONSECUTIVE = 3;
/** Tool-loop trigger (b): the same tool + input this many times within the
 *  sliding window (below) → blocked, even when the calls are not consecutive. */
export const TOOL_LOOP_WINDOW_REPEATS = 6;
/** Sliding window of recent tool calls used for tool-loop counting. */
const TOOL_LOOP_WINDOW = 12;
/** Two segments are "near-duplicates" when this fraction of their 5-gram
 *  shingles overlap (tolerates reworded copies). */
export const NEAR_DUP_OVERLAP_THRESH = 0.7;
/** A message is a variation-loop when this fraction of its PROSE segments are
 *  near-duplicates of another segment (within-message dominance). Calibrated on
 *  real data: clear degenerate loops 0.90-1.0, productive messages with a
 *  repetitive tail ~0.88 (kept quiet), normal messages median ~0.00. 0.9 (not
 *  0.85) cleanly separates clear loops from the productive+tail gray zone. */
export const NEAR_DUP_HARD_FRACTION = 0.9;
/** Only segments up to this length count toward variation-loop detection. This
 *  is what separates degenerate loops (dominated by short "Let me read X."
 *  restatements) from legitimate long thinking (built of long paragraphs that
 *  advance). Legit templated thinking has ~0 short segments → never fires. */
const NEAR_DUP_MAX_SEG_LEN = 100;
/** Need at least this many PROSE segments before the signal is meaningful.
 *  (The fork raised this from upstream's 3 — more evidence per abort.) */
const NEAR_DUP_MIN_PROSE_SEGS = 4;
/** Minimum message length to bother computing near-repetition dominance. */
const NEAR_DUP_MIN_CHARS = 200;
/** Minimum ratio of code punctuation (`{}()[]=<>;`) to segment length that
 *  marks a line as code. */
const CODE_CHAR_DENSITY = 0.2;

export interface DetectionResult {
  suspect: boolean;
  hard: boolean;
  /** Repeated unit, truncated to SAMPLE_MAX_CHARS, for the steer message. */
  sample: string;
}

/**
 * Find the smallest period P in [minP, cap] such that the trailing
 * `copies × P` characters of `text` are exactly P-periodic
 * (text[i] === text[i - P] for every i in the tail window).
 *
 * This is the tape-loop signature: a runaway re-emits the same block
 * contiguously, so the tail becomes a clean repetition of a fixed unit.
 *
 * Deliberately EXACT (no fuzzy tolerance): every measured "similarity" signal
 * (shingle novelty, block-repeat, fractional-period) was shown to false-trigger
 * on legitimate long structured thinking, while exact ≥2-copy contiguity never
 * does. A loop with minor noise may be missed — acceptable, since false
 * positives are the far worse failure here.
 *
 * Returns the period, or null when no period exists.
 */
export function findPeriod(
  text: string,
  copies = HARD_PERIOD_COPIES,
  minP = MIN_PERIOD,
  maxP = MAX_PERIOD,
): number | null {
  const cap = Math.min(maxP, Math.floor(text.length / copies));
  for (let P = minP; P <= cap; P++) {
    const start = text.length - Math.floor(copies * P);
    let ok = true;
    for (let i = start + P; i < text.length; i++) {
      if (text[i] !== text[i - P]) {
        ok = false;
        break;
      }
    }
    if (ok) return P;
  }
  return null;
}

/**
 * Within-message PROSE near-repetition dominance: the fraction of a message's
 * short PROSE segments (≤ NEAR_DUP_MAX_SEG_LEN chars) that are near-duplicates
 * (5-gram shingle overlap ≥ NEAR_DUP_OVERLAP_THRESH) of another PROSE segment
 * in the SAME message. Requires ≥ NEAR_DUP_MIN_PROSE_SEGS prose segments.
 *
 * Catches the "variation loop" class that exact tail periodicity misses: the
 * model rewording the same intent over and over ("Let me read L1000-1035" /
 * "Let me read the signature end" / ...) without advancing. Such loops are
 * DOMINATED by short near-identical restatements (real data: 0.90-1.0), while
 * genuine messages — including legitimately long, templated thinking — are
 * built of long paragraphs and have ~0 short near-duplicates (median ~0.00).
 *
 * Fork fix (v6): upstream counted ALL short segments, so code (test tables,
 * repeated calls, struct fields) — exactly near-identical short lines — was
 * misread as a variation loop and aborted agents mid-write. Now only segments
 * that do NOT look like code count (see `looksLikeCode`), the minimum evidence
 * is 4 prose segments (was 3), and the scan is suppressed entirely while the
 * message tail sits inside an unclosed ``` code fence.
 * Strictly within-message; never cross-message.
 */
export function nearDupDominance(text: string): { fraction: number; sample: string } {
  if (text.length < NEAR_DUP_MIN_CHARS) return { fraction: 0, sample: "" };
  if (isInsideUnclosedFence(text)) return { fraction: 0, sample: "" };
  const segs: string[] = [];
  for (const raw of text.split(/\n+/)) {
    const seg = raw.trim();
    if (seg.length <= 15 || seg.length > NEAR_DUP_MAX_SEG_LEN) continue;
    if (looksLikeCode(raw, seg)) continue;
    segs.push(seg);
  }
  const n = segs.length;
  if (n < NEAR_DUP_MIN_PROSE_SEGS) return { fraction: 0, sample: "" };
  // Greedy near-duplicate clustering by 5-gram shingle overlap.
  const reps: string[] = [];
  const sizes: number[] = [];
  for (const seg of segs) {
    let placed = false;
    for (let k = 0; k < reps.length; k++) {
      if (Math.abs(reps[k].length - seg.length) <= 12 && shingleOverlap(reps[k], seg) >= NEAR_DUP_OVERLAP_THRESH) {
        sizes[k] += 1;
        placed = true;
        break;
      }
    }
    if (!placed) {
      reps.push(seg);
      sizes.push(1);
    }
  }
  const fraction = 1 - sizes.filter((v) => v === 1).length / n;
  let bestIdx = -1;
  let bestSize = 1;
  for (let k = 0; k < sizes.length; k++) {
    if (sizes[k] > bestSize) {
      bestSize = sizes[k];
      bestIdx = k;
    }
  }
  return { fraction, sample: bestIdx >= 0 ? reps[bestIdx] : "" };
}

/** True when the message tail sits inside an unclosed ``` code fence (an odd
 *  number of fences). Repetition inside a code block is code being written, so
 *  the prose scan is suppressed until the block closes. */
function isInsideUnclosedFence(text: string): boolean {
  const fences = text.match(/```/g);
  return fences !== null && fences.length % 2 === 1;
}

/**
 * Does a segment look like code rather than prose? Code is full of
 * near-identical short lines, so it must stay out of the variation-loop
 * signal. Any ONE signal marks a line as code:
 * - ≥4 leading spaces of indentation;
 * - ends with `;`, `{`, `}`, `,`, `:`, `(`, or `)`;
 * - code-punctuation density ≥ CODE_CHAR_DENSITY;
 * - a doc-comment line (`///`, `//`, `#`) whose body does not read as a
 *   sentence.
 */
function looksLikeCode(raw: string, seg: string): boolean {
  if (/^[ \t]{4,}/.test(raw)) return true;
  const comment = /^(\/\/\/|\/\/|#)\s*(.*)$/.exec(seg);
  if (comment) return !readsAsSentence(comment[2].trim());
  if (/[;{},:()]$/.test(seg)) return true;
  const codeChars = seg.match(/[{}()[\]=<>;]/g)?.length ?? 0;
  return codeChars / seg.length >= CODE_CHAR_DENSITY;
}

/** A doc-comment body reads as a sentence when it is ordinary prose: several
 *  words, starting with a letter, not ending in code punctuation. */
function readsAsSentence(body: string): boolean {
  if (body.length === 0 || !/^[A-Za-z]/.test(body)) return false;
  if (/[;{},()]$/.test(body)) return false;
  return body.split(/\s+/).length >= 4;
}

/** Fraction of b's 5-char shingles that also appear in a (lowercased). */
function shingleOverlap(a: string, b: string): number {
  const n = 5;
  const set = new Set<string>();
  const ta = a.toLowerCase();
  for (let i = 0; i + n <= ta.length; i++) set.add(ta.slice(i, i + n));
  const tb = b.toLowerCase();
  let hit = 0;
  let total = 0;
  for (let i = 0; i + n <= tb.length; i++) {
    if (set.has(tb.slice(i, i + n))) hit++;
    total++;
  }
  return total > 0 ? hit / total : 0;
}

/**
 * Repetition-loop detector over the accumulated text of one assistant message
 * (thinking + final blocks concatenated).
 *
 * v6 (fork): TWO within-message signals, OR'd:
 * 1. Exact tail periodicity (≥2 exact contiguous copies) — catches tape-loops.
 *    Unchanged from upstream; this signal is sound.
 * 2. Prose near-repetition dominance (≥90% of the message's short PROSE
 *    segments are near-duplicates) — catches variation-loops (reworded copies)
 *    while ignoring code segments and unclosed code fences.
 * Both are strictly within one message; no cross-message comparison.
 * `suspect` mirrors `hard` for API compatibility.
 */
export class RepetitionDetector {
  private text = "";
  private lastChecked = 0;
  private lastResult: DetectionResult = { suspect: false, hard: false, sample: "" };

  /** Start a fresh message: call on assistant message_start. */
  reset(): void {
    this.text = "";
    this.lastChecked = 0;
    this.lastResult = { suspect: false, hard: false, sample: "" };
  }

  /** Feed the latest full accumulated text; returns the current verdict. */
  ingest(newText: string): DetectionResult {
    this.text = newText;
    if (this.text.length - this.lastChecked >= CHECKPOINT_CHARS) {
      this.lastChecked = this.text.length;
      this.lastResult = this.scan();
    }
    return this.lastResult;
  }

  private scan(): DetectionResult {
    // 1) Exact tail periodicity (tape-loop).
    const period = findPeriod(this.text);
    if (period !== null) {
      const sample = this.text.slice(this.text.length - period);
      return {
        suspect: true,
        hard: true,
        sample: sample.length > SAMPLE_MAX_CHARS
          ? `${sample.slice(0, SAMPLE_MAX_CHARS)}…`
          : sample,
      };
    }
    // 2) Within-message prose near-repetition dominance (variation-loop).
    const nd = nearDupDominance(this.text);
    if (nd.fraction >= NEAR_DUP_HARD_FRACTION) {
      return {
        suspect: true,
        hard: true,
        sample: nd.sample.length > SAMPLE_MAX_CHARS
          ? `${nd.sample.slice(0, SAMPLE_MAX_CHARS)}…`
          : nd.sample,
      };
    }
    return { suspect: false, hard: false, sample: "" };
  }
}

/** Concatenate text + thinking blocks of an assistant message for detection. */
export function extractText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: unknown; text?: unknown; thinking?: unknown };
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "thinking") {
      if (typeof block.thinking === "string") parts.push(block.thinking);
      else if (typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Tool-call-loop detector over one agent run (reset on agent_start).
 *
 * The real-world failure the user hit (and that pure text signals miss): the
 * model repeatedly invokes the SAME tool with the SAME input — e.g. checking
 * `git status` / reading CHANGES.md over and over — and never settles. The text
 * it emits is near-identical *variations*, not an exact periodic loop, so text
 * periodicity does not fire. Counting identical (toolName, inputKey) calls
 * catches it directly.
 *
 * Fork fix (v6): upstream fired when the same call appeared 4 times in the last
 * 8 calls, so an honest edit → test → edit → test convergence run was blocked
 * on the 4th test. The loop now fires only on:
 * (a) the same call CONSECUTIVELY ≥ TOOL_LOOP_CONSECUTIVE (3) times in a row, or
 * (b) ≥ TOOL_LOOP_WINDOW_REPEATS (6) occurrences within the last
 *     TOOL_LOOP_WINDOW (12) calls.
 * An edit/test alternation therefore never trips (a), and the common 4-round
 * convergence run stays below (b).
 */
export class ToolLoopTracker {
  private calls: string[] = [];

  /** Start a fresh agent run: call on agent_start. */
  reset(): void {
    this.calls = [];
  }

  /**
   * Record a tool call; returns true when the same (toolName, inputKey) has
   * looped by either rule above.
   */
  record(toolName: string, inputKey: string): boolean {
    const key = `${toolName}:${inputKey}`;
    this.calls.push(key);
    if (this.calls.length > TOOL_LOOP_WINDOW) this.calls.shift();
    let consecutive = 0;
    for (let i = this.calls.length - 1; i >= 0 && this.calls[i] === key; i--) consecutive++;
    if (consecutive >= TOOL_LOOP_CONSECUTIVE) return true;
    let occurrences = 0;
    for (const call of this.calls) {
      if (call === key) occurrences++;
    }
    return occurrences >= TOOL_LOOP_WINDOW_REPEATS;
  }
}

/** Build the tool-loop steer message; retryNum is 1-based (1 = first retry).
 * Action-oriented: stop re-invoking, finish the goal from existing info.
 * Escalates per retry number. */
export function buildToolLoopSteer(retryNum: number, toolName: string, inputKey: string): string {
  if (retryNum >= 3) {
    return (
      "[repetition-guard] This is tool-loop retry 3. Stop calling tools immediately. Finish the task goal " +
      "in the shortest possible form, or state clearly that you cannot complete it and why."
    );
  }
  if (retryNum >= 2) {
    return (
      "[repetition-guard] This is tool-loop retry 2. Stop calling `" + toolName +
      "` and finish the goal directly from the information you already have, then give a short result. " +
      "If you cannot finish, state exactly where you are stuck."
    );
  }
  const sample = inputKey.length > 80 ? `${inputKey.slice(0, 80)}…` : inputKey;
  return (
    "[repetition-guard] You are stuck in a tool-call loop: you have called `" + toolName + "` repeatedly " +
    "(args " + (sample || "none") + ") without completing the task. Stop re-calling the same tool. " +
    "Finish the goal directly from the information you already have and give the result. " +
    "Do not repeat operations you have already executed."
  );
}

/**
 * Retry budget shared by the text-loop and tool-loop paths, with a
 * deterministic "real user turn" reset.
 *
 * The budget must span one logical user turn (the original request + any number
 * of steer retries) and reset on the NEXT real user message. We identify our
 * own steer messages by their exact content (Pi delivers a queued steer as a
 * user message whose text matches what we sent — this is how Pi itself clears
 * its steering queue). Using a boolean "steer in flight" flag is fragile: if a
 * steer's message_start is missed in an abort/auto-continue race, the flag
 * sticks and the budget never resets — the bug reported as "after 3 retries the
 * count never resets".
 */
export class RetryBudget {
  private readonly max: number;
  private remaining: number;
  private sentSteers = new Set<string>();

  // Explicit field instead of a TS parameter property: Node's strip-only
  // TypeScript mode rejects parameter properties.
  constructor(max: number) {
    this.max = max;
    this.remaining = max;
  }

  /** Consume one retry slot; 1-based retry number and whether a steer is still
   *  allowed. Shared by the text and tool-loop paths. */
  consume(): { retryNum: number; allowSteer: boolean } {
    this.remaining -= 1;
    return { retryNum: this.max - this.remaining, allowSteer: this.remaining >= 0 };
  }

  /** Record the exact text of a steer we sent, so its user-message delivery can
   *  be recognized and NOT treated as a new user turn. */
  recordSentSteer(steerText: string): void {
    this.sentSteers.add(steerText);
  }

  /**
   * Handle a user message_start. Returns true when it was a REAL user turn
   * (budget reset to max); false when it was our own steer (budget kept).
   */
  onUserMessage(text: string): boolean {
    if (text && this.sentSteers.has(text)) {
      this.sentSteers.delete(text);
      return false;
    }
    this.reset();
    return true;
  }

  reset(): void {
    this.remaining = this.max;
  }

  get remainingCount(): number {
    return this.remaining;
  }
}

/** Build the corrective steer message; retryNum is 1-based (1 = first retry).
 *
 * Action-oriented wording (v4): the real-world loop this guard catches is often
 * "rehearsing the next action without doing it" (e.g. repeating "let me check
 * git status" without ever committing). Telling a stuck model to "give a final
 * answer" does not break that — it must be told to EXECUTE. Escalates per
 * retry number. */
export function buildSteer(retryNum: number, sample: string): string {
  if (retryNum >= 3) {
    return (
      "[repetition-guard] This is retry 3. You keep looping without finishing the goal. Finish the task " +
      "goal now in the shortest possible form, or state clearly that you cannot complete it and why. " +
      "Do not repeat anything you have already said."
    );
  }
  if (retryNum >= 2) {
    return (
      "[repetition-guard] This is repetition retry 2. You are still repeating instead of executing. Stop " +
      "all descriptive text now. Perform the next concrete action of the task directly and give a short " +
      "result. If you cannot finish, state exactly where you are stuck."
    );
  }
  return (
    "[repetition-guard] You are stuck in a loop: you keep restating the same action or content without " +
    "actually executing the next step. Stop restating now. Perform the action directly and give the " +
    "result — do not describe what you are about to do.\n\n" +
    "Repeated fragment (excerpt):\n" +
    (sample || "(no sample)")
  );
}

/** Build the post-compaction "continue" steer. Sent after the retry budget was
 *  exhausted and the context was auto-compacted: the conversation was shrunk,
 *  so the model gets a clean shot at finishing the original task instead of
 *  re-reading its own garbage. Action-oriented, same philosophy as buildSteer. */
export function buildPostCompactSteer(): string {
  return (
    "[repetition-guard] The previous attempts got stuck in a loop, so the context was automatically " +
    "compacted. Using the compacted context, finish the original task goal directly and give the final " +
    "result. If you still cannot finish, state exactly where you are stuck. Do not repeat the same " +
    "operations."
  );
}
