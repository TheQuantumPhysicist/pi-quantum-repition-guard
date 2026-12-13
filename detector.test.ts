// Tests for the pure detector logic. Run with:
//   node --experimental-strip-types --test detector.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NEAR_DUP_HARD_FRACTION,
  RepetitionDetector,
  RetryBudget,
  ToolLoopTracker,
  buildPostCompactSteer,
  buildSteer,
  buildToolLoopSteer,
  extractText,
  findPeriod,
  nearDupDominance,
} from "./detector.ts";

/** Six short sentences that restate the same intent with different words. */
const PROSE_VARIATION_LOOP = [
  "Let me read the file and check the parser again.",
  "Let me read the file and check the parser once more.",
  "I will read the file and check the parser again.",
  "Let me read the file and check the parser one more time.",
  "Let me read the file and check the parser yet again.",
  "Let me read the file and check the parser once again.",
].join("\n");

// ── Change 2: code-aware variation-loop detection ──────────────────────────

test("50-row near-identical code table does not fire", () => {
  const table = Array.from({ length: 50 }, (_, i) => `assert_eq!(result[${i}], ${i});`).join("\n");
  assert.ok(nearDupDominance(table).fraction < NEAR_DUP_HARD_FRACTION);
  const detector = new RepetitionDetector();
  detector.reset();
  assert.equal(detector.ingest(table).hard, false);
});

test("exactly identical code lines are excluded from the prose signal", () => {
  // nearDupDominance only: the full detector's unchanged exact-periodicity
  // signal would fire on literally identical contiguous lines (by design).
  const table = Array.from({ length: 50 }, () => "store.insert_foo(&foo)?;").join("\n");
  assert.equal(nearDupDominance(table).fraction, 0);
});

test("every code signal keeps a repeated line out of the prose signal", () => {
  const codeLines = [
    "let parsed = parse_config_value(input);", // ends with ;
    "let parsed = parse_config_value(input),", // ends with ,
    "stage one processes the raw config input:", // ends with :
    "match parsed_value {", // ends with {
    "return parsed_value }", // ends with }
    "if (parsed_value) { return parsed_value }", // ends with }
    "    let parsed = parse_config_value(input)", // indented
    "x = y[0] = z[1] = w[2]", // dense code punctuation
    "// parse_config_value(input, options)", // doc comment that is not a sentence
  ];
  for (const line of codeLines) {
    const text = Array.from({ length: 6 }, () => line).join("\n");
    assert.equal(nearDupDominance(text).fraction, 0, `fired on code line: ${line}`);
  }
});

test("doc-comment lines that read as sentences still count as prose", () => {
  const line = "// This loader reads the config and validates every field.";
  const text = Array.from({ length: 6 }, () => line).join("\n");
  assert.ok(nearDupDominance(text).fraction >= NEAR_DUP_HARD_FRACTION);
});

test("prose variation loop fires", () => {
  const nd = nearDupDominance(PROSE_VARIATION_LOOP);
  assert.ok(nd.fraction >= NEAR_DUP_HARD_FRACTION, `fraction ${nd.fraction}`);
  assert.ok(nd.sample.length > 0);
  const detector = new RepetitionDetector();
  detector.reset();
  assert.equal(detector.ingest(PROSE_VARIATION_LOOP).hard, true);
});

test("normal long prose does not fire", () => {
  const text = [
    "The request comes in through the HTTP handler, which validates the payload and forwards it to the service layer.",
    "The service layer loads the account record from the database, applies the transfer rules, and writes an audit entry.",
    "I will inspect the config loader next.",
    "Then I need to update the changelog.",
    "The build uses esbuild for bundling.",
    "Tests run with the built-in runner.",
    "Finally the response is serialized back to the client with a request id for tracing.",
  ].join("\n");
  assert.ok(nearDupDominance(text).fraction < NEAR_DUP_HARD_FRACTION);
  const detector = new RepetitionDetector();
  detector.reset();
  assert.equal(detector.ingest(text).hard, false);
});

test("fewer than 4 prose segments stays quiet", () => {
  const prose = [
    "Let me check the parser output now.",
    "Let me check the parser output again.",
    "Let me check the parser output once more.",
  ];
  const code = Array.from({ length: 20 }, (_, i) => `    store.insert_foo(&foo_${i})?;`);
  const text = [...prose, ...code].join("\n");
  assert.equal(nearDupDominance(text).fraction, 0);
});

test("4+ near-duplicate prose segments still fire with code around them", () => {
  const code = Array.from({ length: 20 }, (_, i) => `    store.insert_foo(&foo_${i})?;`);
  const text = [PROSE_VARIATION_LOOP, ...code].join("\n");
  assert.ok(nearDupDominance(text).fraction >= NEAR_DUP_HARD_FRACTION);
});

test("an unclosed code fence suppresses the prose scan", () => {
  const repeated = Array.from({ length: 8 }, () => "Let me read the file and check the parser again.").join("\n");
  assert.ok(nearDupDominance(repeated).fraction >= NEAR_DUP_HARD_FRACTION);
  assert.equal(nearDupDominance("```ts\n" + repeated).fraction, 0);
  const closed =
    "```ts\n" + repeated +
    "\n```\nThis trailing paragraph is deliberately longer than one hundred characters so that it is not " +
    "treated as a short prose segment by the detector at all.";
  assert.ok(nearDupDominance(closed).fraction >= NEAR_DUP_HARD_FRACTION);
});

// ── Unchanged: exact tail periodicity (tape loop) ──────────────────────────

test("exact tape loop fires via tail periodicity", () => {
  const unit = "The parser keeps re-reading the same token over and over again. ";
  const text = unit.repeat(10);
  assert.equal(findPeriod(text), unit.length);
  const detector = new RepetitionDetector();
  detector.reset();
  const result = detector.ingest(text);
  assert.equal(result.hard, true);
  assert.equal(result.sample, unit);
});

// ── Change 3: tool-loop rule ───────────────────────────────────────────────

test("edit -> test alternation of 8 calls never blocks", () => {
  const tracker = new ToolLoopTracker();
  tracker.reset();
  const verdicts: boolean[] = [];
  for (let i = 0; i < 4; i++) {
    verdicts.push(tracker.record("edit", `file.ts:round-${i}`));
    verdicts.push(tracker.record("test", "cargo nextest run"));
  }
  assert.deepEqual(verdicts, Array(8).fill(false));
});

test("same tool + args 4 times consecutively blocks", () => {
  const tracker = new ToolLoopTracker();
  tracker.reset();
  assert.equal(tracker.record("read", "CHANGES.md"), false);
  assert.equal(tracker.record("read", "CHANGES.md"), false);
  assert.equal(tracker.record("read", "CHANGES.md"), true);
  assert.equal(tracker.record("read", "CHANGES.md"), true);
});

test("6 occurrences in a 12-call window block without 3 in a row", () => {
  const tracker = new ToolLoopTracker();
  tracker.reset();
  // A A B A A B A A B ... — never 3 consecutive, but the 6th A is in-window.
  const pattern = ["A", "A", "B", "A", "A", "B", "A", "A", "B", "A", "A", "B"];
  const verdicts = pattern.map((key) => tracker.record("check", key));
  assert.deepEqual(verdicts.slice(0, 7), Array(7).fill(false));
  assert.equal(verdicts[7], true);
});

test("old occurrences slide out of the window", () => {
  const tracker = new ToolLoopTracker();
  tracker.reset();
  for (let i = 0; i < 5; i++) tracker.record("read", "target");
  for (let i = 0; i < 8; i++) tracker.record("read", `other-${i}`);
  assert.equal(tracker.record("read", "target"), false);
});

// ── Change 1: English-only steers; unchanged budget and extraction ─────────

test("steer builders are English-only with the guard prefix", () => {
  const steers = [
    buildSteer(1, "sample fragment"),
    buildSteer(2, ""),
    buildSteer(3, ""),
    buildToolLoopSteer(1, "read", "CHANGES.md"),
    buildToolLoopSteer(2, "read", ""),
    buildToolLoopSteer(3, "read", ""),
    buildPostCompactSteer(),
  ];
  for (const steer of steers) {
    assert.ok(steer.startsWith("[repetition-guard]"), `missing prefix: ${steer}`);
    assert.ok(!/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(steer), `CJK found: ${steer}`);
  }
});

test("retry budget resets only on a real user turn", () => {
  const budget = new RetryBudget(2);
  const steer = buildSteer(1, "x");
  budget.recordSentSteer(steer);
  assert.equal(budget.consume().retryNum, 1);
  assert.equal(budget.onUserMessage(steer), false);
  assert.equal(budget.remainingCount, 1);
  assert.equal(budget.onUserMessage("do the thing"), true);
  assert.equal(budget.remainingCount, 2);
});

test("extractText concatenates text and thinking blocks", () => {
  assert.equal(
    extractText([{ type: "thinking", thinking: "plan" }, { type: "text", text: "answer" }]),
    "plan\nanswer",
  );
  assert.equal(extractText([{ type: "thinking", text: "fallback" }]), "fallback");
  assert.equal(extractText([{ type: "tool_use", name: "x" }]), "");
  assert.equal(extractText(null), "");
});
