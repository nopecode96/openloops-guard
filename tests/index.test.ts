import { describe, expect, it, vi } from 'vitest';
import {
  AgentLoop,
  type AgentLoopNode,
  type Author,
  type Harness,
  type RunContext,
  type Workspace
} from 'openloops';
import {
  GuardedAgentLoop,
  GuardedWorkspace,
  LoopGuardError
} from '../src/index.js';

class DemoLoop extends AgentLoop {
  constructor(private readonly customNodes: Record<string, AgentLoopNode>) {
    super();
  }

  get initialNode(): string {
    return 'start';
  }

  get nodes(): Record<string, AgentLoopNode> {
    return this.customNodes;
  }

  get name(): string {
    return 'demo-loop';
  }

  get version(): string {
    return '1.0.0';
  }

  get author(): Author {
    return { name: 'Novy Lavanda', email: 'nopecode96@gmail.com' };
  }
}

function createMockHarness(runActionImpl?: Harness['runAction']): Harness {
  return {
    executionMode: 'autonomous' as Harness['executionMode'],
    answerQuestion: vi.fn().mockResolvedValue('yes'),
    ensureTools: vi.fn().mockResolvedValue([]),
    searchTools: vi.fn().mockResolvedValue([]),
    toolCatalog: vi.fn().mockResolvedValue({ tools: [], context: {} }),
    workspace: {} as Workspace,
    runAction: runActionImpl ?? vi.fn(async (action) => action),
    requiresApproval: vi.fn().mockReturnValue(false),
    requestApproval: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn(),
    setNextNode: vi.fn()
  };
}

const mockContext = {
  currentMessage: 'run task',
  answerId: 'ans-1',
  tools: []
} as unknown as RunContext;

describe('GuardedAgentLoop', () => {
  it('runs a normal node within budget and records step traces', async () => {
    const base = new DemoLoop({
      start: async (_ctx, harness) => {
        await harness.runAction({ name: 'fetch_weather', input: { city: 'Bandung' } } as never);
        harness.reply('Done');
      }
    });

    const traces: string[] = [];
    const guarded = new GuardedAgentLoop(base, {
      maxNodeVisits: 5,
      onStep: (t) => traces.push(t.node)
    });

    const harness = createMockHarness();
    await guarded.nodes.start!(mockContext, harness);

    expect(guarded.name).toBe('demo-loop-guarded');
    expect(guarded.stats.nodeVisits).toBe(1);
    expect(guarded.stats.toolCalls).toBe(1);
    expect(traces).toEqual(['start']);
  });

  it('throws MAX_NODE_VISITS when a loop runs past its node budget', async () => {
    const base = new DemoLoop({
      start: async () => {}
    });

    const guarded = new GuardedAgentLoop(base, { maxNodeVisits: 2 });
    const harness = createMockHarness();

    await guarded.nodes.start!(mockContext, harness);
    await guarded.nodes.start!(mockContext, harness);

    await expect(guarded.nodes.start!(mockContext, harness)).rejects.toMatchObject({
      name: 'LoopGuardError',
      reason: 'MAX_NODE_VISITS'
    });
  });

  it('stops consecutive identical tool calls with DUPLICATE_ACTION_LOOP', async () => {
    const base = new DemoLoop({
      start: async (_ctx, harness) => {
        const stuckAction = { name: 'search_docs', input: { query: 'same query' } } as never;
        await harness.runAction(stuckAction);
        await harness.runAction(stuckAction);
        await harness.runAction(stuckAction);
      }
    });

    const guarded = new GuardedAgentLoop(base, { maxConsecutiveDuplicates: 3 });
    const harness = createMockHarness();

    await expect(guarded.nodes.start!(mockContext, harness)).rejects.toThrow(LoopGuardError);
    try {
      guarded.reset();
      await guarded.nodes.start!(mockContext, harness);
    } catch (err) {
      expect((err as LoopGuardError).reason).toBe('DUPLICATE_ACTION_LOOP');
    }
  });
});

describe('GuardedWorkspace', () => {
  it('blocks writes to protected prefixes and oversized items', async () => {
    const inner: Workspace = {
      save: vi.fn(async (input) => ({ name: input.name } as never)),
      get: vi.fn().mockResolvedValue(null),
      list: vi.fn().mockResolvedValue([]),
      search: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue(1)
    };

    const workspace = new GuardedWorkspace(inner, {
      maxItemBytes: 32,
      protectedPrefixes: ['system:']
    });

    await expect(
      workspace.save({ name: 'system:prompt', content: 'secret' })
    ).rejects.toMatchObject({ reason: 'WORKSPACE_KEY_PROTECTED' });

    await expect(
      workspace.save({ name: 'notes', content: 'x'.repeat(100) })
    ).rejects.toMatchObject({ reason: 'WORKSPACE_PAYLOAD_TOO_LARGE' });

    await workspace.save({ name: 'notes', content: 'ok' });
    expect(inner.save).toHaveBeenCalledTimes(1);
  });
});
