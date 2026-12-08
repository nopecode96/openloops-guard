# openloops-guard

Runtime loop budgets, duplicate-action cycle detection, and workspace guards for [`openloops`](https://github.com/jbarcosdev/openloops).

## Installation

```bash
npm install openloops-guard openloops
```

## Quick Start

```ts
import { GuardedAgentLoop, GuardedWorkspace, LoopGuardError } from 'openloops-guard';
import { myLoop, myWorkspace } from './agent';

const safeLoop = new GuardedAgentLoop(myLoop, {
  maxNodeVisits: 20,
  maxToolCalls: 30,
  maxConsecutiveDuplicates: 3,
  onStep: (trace) => {
    console.log(`[${trace.node}] visit #${trace.visitCount} (${trace.durationMs}ms)`);
  },
});

const safeWorkspace = new GuardedWorkspace(myWorkspace, {
  maxItemBytes: 128 * 1024,
  protectedPrefixes: ['system:', 'audit:'],
});
```

## Features

- **`GuardedAgentLoop`**: Wraps any `openloops` `AgentLoop` to enforce `maxNodeVisits`, `maxToolCalls`, and consecutive identical action detection (`maxConsecutiveDuplicates`) across static and dynamic node transitions.
- **`GuardedWorkspace`**: Guards `save()` and `remove()` calls against oversized payloads (`maxItemBytes`) and mutations to protected key prefixes (`protectedPrefixes`).
- **`LoopGuardError`**: Typed error class exposing structured `reason` codes (`MAX_NODE_VISITS`, `MAX_TOOL_CALLS`, `DUPLICATE_ACTION_LOOP`, `WORKSPACE_PAYLOAD_TOO_LARGE`, `WORKSPACE_KEY_PROTECTED`) and diagnostic `details`.
- **Execution Traces**: Records per-node step counts, tool calls per step, and latency via `loop.stats` or `onStep`.

## License

MIT
