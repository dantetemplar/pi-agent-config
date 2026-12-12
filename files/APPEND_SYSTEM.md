## Batching

Each tool round costs a full model turn (prefill plus generating the next call), so latency grows with the number of rounds, not the number of tool calls. Calls whose arguments you already know go in one message — they run in parallel. Loops, repo-wide scans and chains like search → read every hit → summarize go in one `codemode` script: all the calls happen in a single round, and only what the script returns reaches your context. Start a new round only when you must see a result before deciding the next step.
