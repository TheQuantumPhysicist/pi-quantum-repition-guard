# pi-quantum-repition-guard

A repetition-loop guard for the [Pi coding agent](https://pi.dev/): it detects
runaway text loops and repeated tool calls, then aborts, blocks, steers, and (if
needed) auto-compacts to get the model back on task.

This is an English fork of
[@capdiem/pi-repetition-guard](https://github.com/capdiem/pi-extensions/tree/master/extensions/pi-repetition-guard)
(MIT). Upstream behavior is preserved: same event wiring, same abort / steer /
compact mechanics, same retry budget, same `/runaway` command.

## Changes in this fork

1. **100% English.** Every comment and steer message is English. The
   action-oriented philosophy is kept: steers tell the model to execute, not to
   describe.
2. **Code-aware text detection.** The variation-loop signal now counts PROSE
   segments only — code is excluded by indentation, terminal punctuation, code
   punctuation density, and doc-comment heuristics — needs at least 4 prose
   segments (was 3), and is suppressed entirely while the message tail sits
   inside an unclosed ``` fence. The exact tail-periodicity signal is unchanged.
   This stops the guard from aborting agents mid code-write (test tables,
   repeated calls, struct fields are exactly near-identical short lines).
3. **Tool-loop fix.** The old "same call 4 times in the last 8 calls" rule
   blocked honest edit -> test -> edit -> test convergence runs on the 4th test.
   The guard now blocks only on the same call 3 times CONSECUTIVELY, or 6 times
   within a sliding window of 12 calls.

## Install

```bash
pi install git:github.com/TheQuantumPhysicist/pi-quantum-repition-guard
# or from a local checkout:
pi install /home/samer/Misc/pi-repetition-guard
```

## Usage

The guard is on by default and runs silently.

```
/runaway off   # disable
/runaway on    # re-enable
/runaway       # toggle
```

In the TUI the footer shows `guard:on` / `guard:off`.

## Tests

```bash
node --experimental-strip-types --test detector.test.ts
```

## License

MIT. Upstream copyright (c) 2026 capdiem; see [LICENSE](./LICENSE).
