import { LIMITS, MEMORY_ACTIONS } from './protocol.js';
import { BLUEPRINT_ACTIONS, BLUEPRINT_FACINGS, BLUEPRINT_ROOFS, BLUEPRINT_STYLES, BLUEPRINT_TEMPLATES } from './blueprints.js';
import { PLAYBOOK_IDS, normalizeRunScriptInvocation } from './playbooks.js';
import {
  normalizePlanBranch,
  normalizePlanLimits,
  normalizePlanObjective,
  normalizePlanTarget,
  validatePlanControlFlow,
  type PlanBranchSpec,
  type PlanControlFlowOptions,
  type PlanControlFlowStep,
  type PlanLoopLimits,
  type PlanObjectiveSpec,
} from './plan-branch-validation.js';
import { assertIntPos, assertIntRange, assertPlainObject, assertPropsMap, bad, isPlainObject, normalizeRegistryName, rejectUnknownKeys } from './validators.js';

const planId = { type: 'string' };
const stepId = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const refPattern = /^([a-zA-Z][a-zA-Z0-9_-]{0,31})\.(anchor|item)$/;
const choice = (...groups: string[][]) => groups.map(required => ({ required }));
const stepList = { type: 'array', maxItems: LIMITS.SCRIPT_PIPELINE_MAX_STEPS, items: { $ref: '#/$defs/step' } };
const pipelineSchema = {
  type: 'object', additionalProperties: false, required: ['op'],
  description: 'Plan ops.',
  properties: {
    op: { enum: ['start', 'append', 'revise', 'resume'] },
    steps: { ...stepList, minItems: 1 },
    tail: stepList,
    plan_id: planId,
    expected_rev: { type: 'integer', minimum: 1 },
    silent: { type: 'boolean' },
    strict_order: { type: 'boolean' },
    limits: { type: 'object' },
    objective: { type: 'object' },
  },
};

/**
 * Single source of truth for GeminiOVO MCP tool definitions.
 * Exposes strictly 9 resident tools.
 */
export const MCP_TOOLS = Object.freeze([
  {
    name: 'status',
    readOnly: true,
    description:
      'Inspect state, job or plan.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        job_id: { type: 'string' },
        plan_id: planId,
        metrics: { type: 'boolean', default: false },
        capabilities: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'connect',
    readOnly: false,
    description:
      'Connect a configured profile.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['profile'],
      properties: {
        profile: {
          type: 'string',
          minLength: 1,
        },
      },
    },
  },
  {
    name: 'disconnect',
    readOnly: false,
    description:
      'Disconnect and stop work & reconnects.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'say',
    readOnly: false,
    description:
      'Send one plain line per request_id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'request_id'],
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: LIMITS.SAY_MAX_CHARS,
        },
        request_id: {
          type: 'string',
          minLength: 1,
        },
        reply_to: {
          type: 'integer',
          minimum: 1,
        },
      },
    },
  },
  {
    name: 'get_events',
    readOnly: true,
    description:
      'Wait for events or only attention.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        after: { type: 'integer', minimum: 0 },
        wait_s: {
          type: 'integer',
          minimum: LIMITS.GET_EVENTS_MIN_WAIT_S,
          maximum: LIMITS.GET_EVENTS_MAX_WAIT_S,
          default: LIMITS.GET_EVENTS_DEFAULT_WAIT_S,
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: LIMITS.EVENT_LOG_CAPACITY,
          default: 50,
        },
        ack_job_id: { type: 'string', minLength: 1 },
        ack_final_seq: { type: 'integer', minimum: 1 },
        state_rev: { type: 'integer', minimum: 0 },
        full_state: { type: 'boolean', default: false },
        wait_mode: { type: 'string', enum: ['attention'] },
      },
    },
  },
  {
    name: 'run_script',
    readOnly: false,
    description:
      'Playbook/pipeline first. Await via get_events.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['request_id'],
      oneOf: choice(['playbook'], ['code'], ['pipeline'], ['queue']),
      properties: {
        playbook: { type: 'string', enum: PLAYBOOK_IDS },
        params: { type: 'object', additionalProperties: true },
        version: { type: 'integer', minimum: 1, default: 1 },
        code: { type: 'string', minLength: 1 },
        pipeline: pipelineSchema,
        queue: { type: 'string', enum: ['resume', 'clear'] },
        queue_mode: { type: 'string', enum: ['append', 'front', 'replace'] },
        replace_job_id: { type: 'string', minLength: 1 },
        sync_wait_ms: { type: 'integer', minimum: 0, maximum: LIMITS.RUN_SCRIPT_SYNC_WAIT_MS },
        intent: { type: 'string', maxLength: 120 },
        reason: { type: 'string', maxLength: 160 },
        processed_after: { type: 'integer', minimum: 0 },
        request_id: { type: 'string', minLength: 1 },
        state_rev: { type: 'integer', minimum: 0 },
        full_state: { type: 'boolean', default: false },
      },
      $defs: {
        step: {
          type: 'object', additionalProperties: false, required: ['id'],
          anyOf: choice(['playbook'], ['code', 'expect'], ['branch']),
          properties: {
            id: { type: 'string' },
            playbook: { $ref: '#/properties/playbook' },
            params: { type: 'object' },
            version: { const: 1 },
            code: { $ref: '#/properties/code' },
            expect: { type: 'object' },
            inputs: { type: 'object' },
            silent: { type: 'boolean' },
            strict_order: { type: 'boolean' },
            after: { type: 'array' },
            branch: { type: 'object' },
            next: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'stop',
    readOnly: false,
    description:
      'Stop a plan, a job, or globally.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        job_id: { type: 'string' },
        plan_id: planId,
      },
    },
  },
  {
    name: 'memory',
    readOnly: false,
    description:
      'Memory, milestones, waits & MC 1.20.1 guide.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: MEMORY_ACTIONS },
        scope: { type: 'string', enum: ['world', 'character', 'shared', 'all'] },
        query: { type: 'string' },
        category: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        id: { type: 'string' },
        key: { type: 'string' },
        kind: { type: 'string' },
        text: { type: 'string' },
        label: { type: 'string' },
        pos: { type: 'object' },
        dimension: { type: 'string' },
        meta: { type: 'object' },
        intent: { type: 'string' },
        reason: { type: 'string' },
        milestones: { type: 'array' },
        wait: { type: 'object' },
        clear: { type: 'boolean' },
        op: { type: 'string' },
        player: { type: 'string' },
        role: { type: 'string', enum: ['owner', 'friend', 'stranger'] },
        item: { type: 'string' },
        count: { type: 'integer', minimum: 1 },
        containerKey: { type: 'string' },
        evidence: { type: 'object' },
        world_key: { type: 'string' },
        profile: { type: 'string' },
      },
    },
  },
  {
    name: 'blueprint',
    readOnly: false,
    description:
      'Compile, inspect, BOM-check, clean up, or manage build blueprints.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: BLUEPRINT_ACTIONS },
        id: { type: 'string', minLength: 1, maxLength: 64 },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        template: { type: 'string', enum: BLUEPRINT_TEMPLATES },
        origin: { type: 'object' },
        size: { type: 'object' },
        floors: { type: 'integer', minimum: 1, maximum: 3 },
        roof: { type: 'string', enum: BLUEPRINT_ROOFS },
        facing: { type: 'string', enum: BLUEPRINT_FACINGS },
        style: { type: 'string', enum: BLUEPRINT_STYLES },
        materials: { type: 'object' },
        palette: { type: 'object' },
        layers: { type: 'array' },
        scaffoldBlock: { type: 'string' },
        world_key: { type: 'string' },
      },
    },
  },
]);

const MCP_TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));
export const MCP_TOOL_NAMES = Object.freeze(MCP_TOOLS.map((t) => t.name));

export function getMcpTool(name: unknown) {
  return typeof name === 'string' ? (MCP_TOOL_MAP.get(name) ?? null) : null;
}

// References are JSON values, never paths into an arbitrary worker return.
export function mapPipelineRefs<T = unknown>(value: T, resolve: (stepId: string, field: string) => unknown): T {
  if (Array.isArray(value)) return value.map(v => mapPipelineRefs(v, resolve)) as T;
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, '$ref')) {
    const ref = record.$ref;
    const match = typeof ref === 'string' && ref.match(refPattern);
    if (!match || Object.keys(record).length !== 1) bad('Use {$ref:"stepId.anchor"} or {$ref:"stepId.item"}.');
    return resolve(match[1], match[2]) as T;
  }
  return Object.fromEntries(Object.keys(record).sort().map(k => [k, mapPipelineRefs(record[k], resolve)])) as T;
}

export function normalizePipelineExpect(expect: unknown, allowRefs = false) {
  assertPlainObject(expect, 'expect');
  const field = <T>(key: string, check: (v: unknown, label: string) => T) => {
    const val = expect[key];
    return allowRefs && isPlainObject(val) && Boolean(val.$ref) ? val : check(val, `expect.${key}`);
  };
  if (Object.hasOwn(expect, 'block')) {
    rejectUnknownKeys(expect, ['block', 'pos', 'props'], 'expect');
    return { block: normalizeRegistryName(expect.block, 'expect.block'), pos: field('pos', assertIntPos),
      ...(expect.props !== undefined && { props: assertPropsMap(expect.props, 'expect.props') }) };
  }
  rejectUnknownKeys(expect, ['item', 'min'], 'expect');
  assertIntRange(expect.min, 'expect.min', 1, Number.MAX_SAFE_INTEGER);
  return { item: field('item', normalizeRegistryName), min: expect.min };
}

export function checkPipelineTail(
  prefix: ReadonlyArray<PlanControlFlowStep & { after?: ReadonlyArray<string> }>,
  tail: ReadonlyArray<PlanControlFlowStep & { after?: ReadonlyArray<string> }>,
  opts: PlanControlFlowOptions = {},
) {
  const ids = new Set(prefix.map((step) => step.id));
  if (prefix.length + tail.length > LIMITS.SCRIPT_PIPELINE_MAX_STEPS) bad('Pipeline exceeds its step limit.');
  for (const step of tail) {
    if (ids.has(step.id)) bad(`Duplicate or already started pipeline step "${step.id}".`);
    for (const id of step.refs ?? []) {
      if (!ids.has(id)) bad(`Step "${step.id}" references "${id}", which is not earlier in the pipeline.`);
    }
    for (const id of step.after ?? []) {
      if (!ids.has(id)) bad(`Step "${step.id}" depends on "${id}", which is not earlier in the pipeline.`);
    }
    ids.add(step.id);
  }
  validatePlanControlFlow(prefix, tail, opts);
}

export interface NormalizedPipelineStep {
  id: string;
  mode: 'code' | 'playbook' | 'branch';
  code?: string;
  playbook?: string;
  version?: number;
  params?: Record<string, unknown>;
  expect?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  branch?: PlanBranchSpec;
  next?: string;
  strict_order?: boolean;
  after?: string[];
  silent: boolean;
  refs: string[];
}

export interface NormalizedPipelineCommand {
  op: 'start' | 'append' | 'revise' | 'resume';
  silent?: boolean;
  strict_order?: boolean;
  plan_id?: string;
  expected_rev?: number;
  steps?: NormalizedPipelineStep[];
  tail?: NormalizedPipelineStep[];
  limits?: PlanLoopLimits;
  objective?: PlanObjectiveSpec;
}

export function normalizePipelineInvocation(args: Record<string, unknown>) {
  for (const key of ['code', 'playbook', 'params', 'version', 'queue']) {
    if (Object.hasOwn(args, key)) bad('pipeline is exclusive with code, playbook and queue arguments.');
  }
  const p = args.pipeline;
  assertPlainObject(p, 'pipeline');
  const opRaw = p.op;
  if (opRaw !== 'start' && opRaw !== 'append' && opRaw !== 'revise' && opRaw !== 'resume') bad('Unknown pipeline op.');
  const op = opRaw;
  const start = op === 'start', append = op === 'append', listKey = (start || append) ? 'steps' : 'tail';
  if (op === 'revise' && Object.hasOwn(p, 'steps')) bad('pipeline op="revise" expects "tail" (not "steps"); use op="start" or op="append" for "steps".');
  if (start && (Object.hasOwn(p, 'plan_id') || Object.hasOwn(p, 'tail'))) bad('pipeline op="start" expects "steps" (not "plan_id" or "tail"); use op="revise" or op="resume" for an existing plan.');
  if (op === 'resume' && (Object.hasOwn(p, 'steps') || Object.hasOwn(p, 'tail'))) bad('pipeline op="resume" accepts only "plan_id" and "expected_rev" (not "steps" or "tail").');
  rejectUnknownKeys(p, start ? ['op', 'steps', 'silent', 'strict_order', 'limits', 'objective'] :
    ['op', 'plan_id', 'expected_rev', ...(append ? ['steps'] : op === 'revise' ? ['tail', 'strict_order', 'limits', 'objective'] : [])], 'pipeline');
  let command: NormalizedPipelineCommand;
  if (!start) {
    if (typeof p.plan_id !== 'string' || !p.plan_id) bad('Invalid plan_id.');
    assertIntRange(p.expected_rev, 'expected_rev', 1, Number.MAX_SAFE_INTEGER);
    command = { op, plan_id: p.plan_id, expected_rev: p.expected_rev };
    if (op === 'revise' && p.strict_order !== undefined) {
      if (typeof p.strict_order !== 'boolean') bad('Invalid pipeline strict_order flag.');
      command.strict_order = p.strict_order;
    }
    if (op === 'revise' && p.limits !== undefined) command.limits = normalizePlanLimits(p.limits);
    if (op === 'revise' && p.objective !== undefined) command.objective = normalizePlanObjective(p.objective);
  } else {
    if (p.silent !== undefined && typeof p.silent !== 'boolean') bad('Invalid pipeline silent flag.');
    if (p.strict_order !== undefined && typeof p.strict_order !== 'boolean') bad('Invalid pipeline strict_order flag.');
    command = {
      op,
      silent: p.silent === true,
      ...(p.strict_order !== undefined ? { strict_order: p.strict_order } : {}),
      ...(p.limits !== undefined ? { limits: normalizePlanLimits(p.limits) } : {}),
      ...(p.objective !== undefined ? { objective: normalizePlanObjective(p.objective) } : {}),
    };
  }
  if (op !== 'resume') {
    const list = p[listKey];
    if (!Array.isArray(list) || list.length < Number(start || append) || list.length > LIMITS.SCRIPT_PIPELINE_MAX_STEPS)
      bad(`Invalid pipeline ${listKey} length.`);
    const normalizedSteps: NormalizedPipelineStep[] = list.map((raw): NormalizedPipelineStep => {
      assertPlainObject(raw, 'step');
      const { id, silent, strict_order, after, code, playbook, version } = raw;
      if (typeof id !== 'string' || !stepId.test(id)) bad('Invalid pipeline step id.');
      if (silent !== undefined && typeof silent !== 'boolean') bad('Invalid step silent flag.');
      if (strict_order !== undefined && typeof strict_order !== 'boolean') bad('Invalid step strict_order flag.');
      let normalizedAfter: string[] | undefined;
      if (after !== undefined) {
        if (!Array.isArray(after) || after.length < 1 || after.length > 8) bad(`Step "${id}".after must be an array of 1..8 step ids.`);
        normalizedAfter = [...new Set(after.map((dep) => {
          if (typeof dep !== 'string' || !stepId.test(dep)) bad(`Invalid step id in "${id}".after.`);
          return dep;
        }))];
      }
      const isCode = Object.hasOwn(raw, 'code');
      const isPlaybook = Object.hasOwn(raw, 'playbook');
      const hasBranch = Object.hasOwn(raw, 'branch');
      const hasNext = Object.hasOwn(raw, 'next');
      if (isCode && isPlaybook) bad('Pipeline step cannot specify both code and playbook.');
      if (hasBranch && hasNext) bad(`Step "${id}" cannot specify both "branch" and "next".`);
      const isDecision = !isCode && !isPlaybook && hasBranch;
      if (isDecision && Object.hasOwn(raw, 'expect')) {
        bad(`Decision step "${id}" cannot specify "expect"; keep outcome verification separate from branch routing.`);
      }
      rejectUnknownKeys(
        raw,
        isDecision
          ? ['id', 'silent', 'strict_order', 'after', 'branch']
          : ['id', 'silent', 'strict_order', 'after', 'expect', 'branch', 'next', ...(isCode ? ['code', 'inputs'] : ['playbook', 'params', 'version'])],
        'step',
      );
      const refs = new Set<string>();
      const canonical = <T>(value: T): T => mapPipelineRefs(value, (ref: string, key: string) => {
        refs.add(ref);
        return { $ref: `${ref}.${key}` };
      });
      let invocationBody: Omit<NormalizedPipelineStep, 'id' | 'expect' | 'inputs' | 'branch' | 'next' | 'silent' | 'refs'>;
      let inputs: Record<string, unknown> | undefined;
      if (isDecision) {
        invocationBody = { mode: 'branch' };
      } else if (isCode) {
        const inv = normalizeRunScriptInvocation({ code });
        const rawInputs = raw.inputs ?? {};
        assertPlainObject(rawInputs, 'inputs');
        inputs = canonical(rawInputs);
        invocationBody = { mode: 'code', code: inv.mode === 'code' ? inv.code : undefined };
      } else {
        if (typeof playbook !== 'string' || !(PLAYBOOK_IDS as readonly string[]).includes(playbook)) bad('Unknown pipeline playbook.');
        if (version !== undefined && version !== 1) bad('Unsupported pipeline playbook version.');
        const rawParams = raw.params ?? {};
        assertPlainObject(rawParams, 'params');
        const params = canonical(rawParams);
        if (refs.size) {
          invocationBody = { mode: 'playbook', playbook, version: 1, params };
        } else {
          const inv = normalizeRunScriptInvocation({ playbook, params, version });
          invocationBody = inv.mode === 'playbook'
            ? { mode: 'playbook', playbook: inv.playbook, version: inv.version, params: inv.params }
            : { mode: 'code', code: inv.code };
        }
      }
      const expect = !isDecision && (raw.expect !== undefined || isCode) ? canonical(normalizePipelineExpect(raw.expect, true)) : undefined;
      const branch = hasBranch ? normalizePlanBranch(raw.branch, canonical) : undefined;
      const next = hasNext ? normalizePlanTarget(raw.next, `step "${id}".next`) : undefined;
      return {
        id,
        ...invocationBody,
        ...(expect && { expect }),
        ...(inputs && { inputs }),
        ...(branch && { branch }),
        ...(next !== undefined && { next }),
        ...(strict_order !== undefined && { strict_order }),
        ...(normalizedAfter && { after: normalizedAfter }),
        silent: silent === true,
        refs: [...refs],
      };
    });
    if (listKey === 'steps') command.steps = normalizedSteps;
    else command.tail = normalizedSteps;
    if (start && command.steps) {
      checkPipelineTail([], command.steps, { limits: command.limits, objective: command.objective });
    }
  }
  return { mode: 'pipeline' as const, command, keyParts: ['pipeline', command] };
}
