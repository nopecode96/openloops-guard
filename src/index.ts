import {
  AgentLoop,
  type AgentLoopNode,
  type Author,
  type Harness,
  type RunContext
} from 'openloops';

export interface WorkspaceSaveInput {
  name: string;
  content: unknown;
  kind?: string;
  description?: string;
  taskId?: string;
  source?: string;
  truncated?: boolean;
}

export interface WorkspaceFilters {
  taskId?: string;
  kind?: string;
  limit?: number;
}

export interface GuardedWorkspaceStore {
  save: (input: WorkspaceSaveInput) => Promise<unknown>;
  get: (
    name: string,
    opts?: { taskId?: string; includeContent?: boolean }
  ) => Promise<unknown | null>;
  list: (filters?: WorkspaceFilters) => Promise<unknown[]>;
  search: (query: string, filters?: WorkspaceFilters) => Promise<unknown[]>;
  remove: (name: string, opts?: { taskId?: string }) => Promise<number>;
}

export type GuardViolationReason =
  | 'MAX_NODE_VISITS'
  | 'MAX_TOOL_CALLS'
  | 'DUPLICATE_ACTION_LOOP'
  | 'WORKSPACE_PAYLOAD_TOO_LARGE'
  | 'WORKSPACE_KEY_PROTECTED';

export class LoopGuardError extends Error {
  readonly reason: GuardViolationReason;
  readonly details: Record<string, unknown>;

  constructor(
    reason: GuardViolationReason,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'LoopGuardError';
    this.reason = reason;
    this.details = details;
  }
}

export interface StepTrace {
  node: string;
  visitCount: number;
  toolCallsInStep: number;
  durationMs: number;
}

export interface GuardedLoopOptions {
  /** Maximum total node executions allowed in a single loop instance. Default: 25 */
  maxNodeVisits?: number;
  /** Maximum total `harness.runAction` calls allowed. Default: 40 */
  maxToolCalls?: number;
  /** Stop if the exact same action signature repeats N times in a row. Default: 3 */
  maxConsecutiveDuplicates?: number;
  /** Optional callback invoked after each node finishes. */
  onStep?: (trace: StepTrace) => void;
}

function fingerprintAction(action: unknown): string {
  if (!action || typeof action !== 'object') {
    return String(action);
  }
  const record = action as Record<string, unknown>;
  const toolName =
    record.toolName ?? record.name ?? record.tool ?? record.type ?? 'unknown';
  const args = record.input ?? record.args ?? record.params ?? {};

  try {
    return `${String(toolName)}:${JSON.stringify(args)}`;
  } catch {
    return `${String(toolName)}:[unserializable]`;
  }
}

/**
 * Wraps any `openloops` AgentLoop with hard step budgets, tool-call caps,
 * and consecutive duplicate-action detection.
 */
export class GuardedAgentLoop extends AgentLoop {
  private readonly inner: AgentLoop;
  private readonly maxNodeVisits: number;
  private readonly maxToolCalls: number;
  private readonly maxConsecutiveDuplicates: number;
  private readonly onStep?: (trace: StepTrace) => void;

  private nodeVisits = 0;
  private toolCalls = 0;
  private lastActionFingerprint: string | null = null;
  private consecutiveDuplicates = 0;
  private readonly traces: StepTrace[] = [];

  constructor(inner: AgentLoop, options: GuardedLoopOptions = {}) {
    super();
    this.inner = inner;
    this.maxNodeVisits = options.maxNodeVisits ?? 25;
    this.maxToolCalls = options.maxToolCalls ?? 40;
    this.maxConsecutiveDuplicates = options.maxConsecutiveDuplicates ?? 3;
    this.onStep = options.onStep;
  }

  get initialNode(): string | AgentLoopNode {
    const entry = this.inner.initialNode;
    return typeof entry === 'function' ? this.wrapNode('initial', entry) : entry;
  }

  get nodes(): Record<string, AgentLoopNode> {
    const wrapped: Record<string, AgentLoopNode> = {};
    for (const [nodeName, nodeFn] of Object.entries(this.inner.nodes)) {
      wrapped[nodeName] = this.wrapNode(nodeName, nodeFn);
    }
    return wrapped;
  }

  get name(): string {
    return `${this.inner.name}-guarded`;
  }

  get version(): string {
    return this.inner.version;
  }

  get author(): Author {
    return this.inner.author;
  }

  get stats() {
    return {
      nodeVisits: this.nodeVisits,
      toolCalls: this.toolCalls,
      traces: [...this.traces]
    };
  }

  reset(): void {
    this.nodeVisits = 0;
    this.toolCalls = 0;
    this.lastActionFingerprint = null;
    this.consecutiveDuplicates = 0;
    this.traces.length = 0;
  }

  private wrapNode(nodeName: string, fn: AgentLoopNode): AgentLoopNode {
    return async (ctx: RunContext, harness: Harness): Promise<void> => {
      this.nodeVisits += 1;
      if (this.nodeVisits > this.maxNodeVisits) {
        throw new LoopGuardError(
          'MAX_NODE_VISITS',
          `Loop exceeded maxNodeVisits (${this.maxNodeVisits}) at node "${nodeName}".`,
          { node: nodeName, maxNodeVisits: this.maxNodeVisits }
        );
      }

      const callsBefore = this.toolCalls;
      const startedAt = Date.now();
      const guardedHarness = this.wrapHarness(harness);

      await fn(ctx, guardedHarness);

      const trace: StepTrace = {
        node: nodeName,
        visitCount: this.nodeVisits,
        toolCallsInStep: this.toolCalls - callsBefore,
        durationMs: Date.now() - startedAt
      };
      this.traces.push(trace);
      this.onStep?.(trace);
    };
  }

  private wrapHarness(harness: Harness): Harness {
    return {
      ...harness,
      runAction: async (action, opts) => {
        this.toolCalls += 1;
        if (this.toolCalls > this.maxToolCalls) {
          throw new LoopGuardError(
            'MAX_TOOL_CALLS',
            `Loop exceeded maxToolCalls (${this.maxToolCalls}).`,
            { maxToolCalls: this.maxToolCalls }
          );
        }

        const sig = fingerprintAction(action);
        if (sig === this.lastActionFingerprint) {
          this.consecutiveDuplicates += 1;
        } else {
          this.lastActionFingerprint = sig;
          this.consecutiveDuplicates = 1;
        }

        if (this.consecutiveDuplicates >= this.maxConsecutiveDuplicates) {
          throw new LoopGuardError(
            'DUPLICATE_ACTION_LOOP',
            `Detected repeated action "${sig}" (${this.consecutiveDuplicates} times in a row).`,
            {
              signature: sig,
              consecutiveDuplicates: this.consecutiveDuplicates
            }
          );
        }

        return harness.runAction(action, opts);
      },
      setNextNode: (next) => {
        if (typeof next === 'function') {
          harness.setNextNode(this.wrapNode('dynamic', next));
          return;
        }
        harness.setNextNode(next);
      }
    };
  }
}

export interface GuardedWorkspaceOptions {
  /** Reject entries whose serialized JSON size exceeds this limit. Default: 256 KB */
  maxItemBytes?: number;
  /** Prevent writes or deletions on keys starting with any of these prefixes. */
  protectedPrefixes?: string[];
}

/**
 * Decorator around an `openloops` Workspace that enforces payload size caps
 * and protects system-owned key prefixes from mutation.
 */
export class GuardedWorkspace implements GuardedWorkspaceStore {
  private readonly inner: GuardedWorkspaceStore;
  private readonly maxItemBytes: number;
  private readonly protectedPrefixes: string[];

  constructor(inner: GuardedWorkspaceStore, options: GuardedWorkspaceOptions = {}) {
    this.inner = inner;
    this.maxItemBytes = options.maxItemBytes ?? 256 * 1024;
    this.protectedPrefixes = options.protectedPrefixes ?? ['system:'];
  }

  async save(input: WorkspaceSaveInput) {
    this.assertWritable(input.name);

    const bytes = Buffer.byteLength(JSON.stringify(input.content ?? null), 'utf8');
    if (bytes > this.maxItemBytes) {
      throw new LoopGuardError(
        'WORKSPACE_PAYLOAD_TOO_LARGE',
        `Workspace item "${input.name}" (${bytes} bytes) exceeds limit of ${this.maxItemBytes} bytes.`,
        { name: input.name, bytes, maxItemBytes: this.maxItemBytes }
      );
    }

    return this.inner.save(input);
  }

  get(name: string, opts?: { taskId?: string; includeContent?: boolean }) {
    return this.inner.get(name, opts);
  }

  list(filters?: WorkspaceFilters) {
    return this.inner.list(filters);
  }

  search(query: string, filters?: WorkspaceFilters) {
    return this.inner.search(query, filters);
  }

  remove(name: string, opts?: { taskId?: string }) {
    this.assertWritable(name);
    return this.inner.remove(name, opts);
  }

  private assertWritable(name: string): void {
    const blocked = this.protectedPrefixes.find((prefix) => name.startsWith(prefix));
    if (blocked) {
      throw new LoopGuardError(
        'WORKSPACE_KEY_PROTECTED',
        `Workspace key "${name}" is protected by prefix "${blocked}".`,
        { name, prefix: blocked }
      );
    }
  }
}
