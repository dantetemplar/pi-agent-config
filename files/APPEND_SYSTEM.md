## Batching

Each tool round costs a full model turn (prefill plus generating the next call), so latency grows with the number of rounds, not the number of tool calls. Calls whose arguments you already know go in one message — they run in parallel. Loops, repo-wide scans and chains like search → read every hit → summarize go in one `codemode` script: all the calls happen in a single round, and only what the script returns reaches your context. Start a new round only when you must see a result before deciding the next step.

## Completion discipline

Do not end an assistant turn with a progress report, summary, or promise to continue while the active verification or repair loop still has known failures. If a command output lists remaining errors or unfinished checks, keep invoking tools in the same turn until the verification passes or a concrete external blocker is reached. Only send a final answer after the requested outcome is verified, or when genuinely blocked and exact evidence of the blocker is available. Do not stop merely because a batch of edits completed.
