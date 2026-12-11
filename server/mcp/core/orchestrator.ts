import { randomUUID } from 'node:crypto';
import type { CortexToolResult, CortexWorkflowRun, CortexWorkflowStep } from '../../../shared/types.ts';
import {
  coreState,
  createApprovalRequest,
  createOperation,
  finishOperation,
  incMetric,
  makeErrorObject,
  makeToolResult,
  recordAuditEvent,
  recordLog,
  redactSecrets,
  startSpan,
} from './contracts.ts';
import { discoverRuntimeCapabilities } from './runtime-qa-debug.ts';

interface OrchestratorGlobalState {
  workflows: Map<string, CortexWorkflowRun>;
  workflowArgs: Map<string, { args: Record<string, unknown>; uid: string; fbIdToken?: string | null; clientSessionId?: string }>;
}

const g = globalThis as unknown as { __cortexOrchestratorState?: OrchestratorGlobalState };
if (!g.__cortexOrchestratorState) {
  g.__cortexOrchestratorState = {
    workflows: new Map(),
    workflowArgs: new Map(),
  };
}
export const coreWorkflows = g.__cortexOrchestratorState.workflows;
const workflowArgsStore = g.__cortexOrchestratorState.workflowArgs;

export const HIGH_LEVEL_WORKFLOW_TEMPLATES: Record<string, Array<{ tool: string; title: string; requiresApproval?: boolean }>> = {
  create_and_preview: [
    { tool: 'create_project', title: 'Create project workspace' },
    { tool: 'inspect_project', title: 'Inspect framework and dependencies' },
    { tool: 'install_dependencies', title: 'Verify dependency install plan' },
    { tool: 'run_build', title: 'Run project build check' },
    { tool: 'start_dev_server', title: 'Start preview server' },
    { tool: 'get_preview_url', title: 'Resolve preview URL' },
  ],
  build_test_and_deploy: [
    { tool: 'inspect_project', title: 'Inspect framework and build configuration' },
    { tool: 'scan_env_requirements', title: 'Scan required environment variables' },
    { tool: 'get_env_status', title: 'Check configured environment status' },
    { tool: 'run_build', title: 'Run production build check' },
    { tool: 'run_tests', title: 'Execute workspace test suite' },
    { tool: 'prepare_deployment', title: 'Prepare normalized deployment configuration' },
    { tool: 'validate_deployment_config', title: 'Validate deployment settings' },
    { tool: 'deploy_project', title: 'Deploy to hosting provider', requiresApproval: true },
    { tool: 'get_deployment_status', title: 'Confirm deployment readiness' },
    { tool: 'verify_deployment_url', title: 'Verify live deployment HTTP health' },
  ],
  github_publish: [
    { tool: 'get_project_tree', title: 'Inspect project file tree' },
    { tool: 'secret_scan', title: 'Scan project for leaked secrets' },
    { tool: 'create_repository', title: 'Create or verify GitHub repository' },
    { tool: 'push_changes', title: 'Commit and push safe project files' },
  ],
  diagnose_and_repair: [
    { tool: 'diagnose_error', title: 'Analyze error trace and root cause' },
    { tool: 'trace_error_to_source', title: 'Map error trace to source files' },
    { tool: 'run_typecheck', title: 'Verify TypeScript syntax and types' },
    { tool: 'run_tests', title: 'Run project tests' },
    { tool: 'run_build', title: 'Verify clean build' },
  ],
  post_deployment_qa: [
    { tool: 'verify_deployment_url', title: 'Verify HTTP reachability' },
    { tool: 'inspect_page', title: 'Inspect HTML metadata, links, and headings' },
    { tool: 'check_broken_links', title: 'Check outbound links' },
    { tool: 'check_broken_images', title: 'Check image assets & alt text' },
    { tool: 'generate_debug_report', title: 'Compile post-deployment QA report' },
  ],
};

export interface WorkflowToolInvokerResult {
  isError?: boolean;
  text: string;
  parsed?: unknown;
}

export type WorkflowToolInvoker = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: {
    correlation_id: string;
    operation_id: string;
    approval_token?: string;
  },
) => Promise<WorkflowToolInvokerResult>;

const APPROVAL_SENSITIVE_TOOLS = new Set([
  'deploy_production',
  'delete_project_file',
  'delete_env_variable',
  'apply_database_migration',
  'configure_deployment_domain',
]);

function isStepApprovalRequired(
  toolName: string,
  baseArgs: Record<string, unknown>,
): boolean {
  if (APPROVAL_SENSITIVE_TOOLS.has(toolName)) return true;
  if (toolName === 'deploy_project') {
    const target = String(baseArgs.deployment_target ?? baseArgs.target ?? 'production');
    return target === 'production';
  }
  return false;
}

export function planWorkflow(params: {
  uid: string;
  workflow_name?: string;
  project_id?: string;
  custom_steps?: Array<{ tool: string; title?: string; args?: Record<string, unknown> }>;
  base_args?: Record<string, unknown>;
}): CortexWorkflowRun {
  const workflowId = `wf_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const op = createOperation(params.uid, `workflow.plan:${params.workflow_name || 'custom'}`, `Planned workflow ${params.workflow_name || 'custom'}`, {
    project_id: params.project_id,
  });

  const templateSteps = params.custom_steps?.length
    ? params.custom_steps.map((s) => ({
        tool: s.tool,
        title: s.title || s.tool,
        requiresApproval: isStepApprovalRequired(s.tool, { ...(params.base_args ?? {}), ...(s.args ?? {}) }),
      }))
    : (HIGH_LEVEL_WORKFLOW_TEMPLATES[params.workflow_name || 'build_test_and_deploy'] ??
        HIGH_LEVEL_WORKFLOW_TEMPLATES.build_test_and_deploy);

  const steps: CortexWorkflowStep[] = templateSteps.map((s, idx) => ({
    index: idx,
    tool: s.tool,
    title: s.title,
    status: 'pending',
    requiresApproval: Boolean(s.requiresApproval) || isStepApprovalRequired(s.tool, params.base_args ?? {}),
  }));

  const run: CortexWorkflowRun = {
    workflow_id: workflowId,
    operation_id: op.operation_id,
    correlation_id: op.correlation_id,
    name: params.workflow_name || 'custom_workflow',
    project_id: params.project_id,
    status: 'planned',
    dry_run: true,
    steps,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  coreWorkflows.set(workflowId, run);
  workflowArgsStore.set(workflowId, {
    args: { ...(params.base_args ?? {}), ...(params.project_id ? { project_id: params.project_id, appId: params.project_id } : {}) },
    uid: params.uid,
  });
  finishOperation(op.operation_id, 'completed', `Dry-run plan ready (${steps.length} steps)`, run);
  return run;
}

async function runWorkflowStepsFrom(
  run: CortexWorkflowRun,
  uid: string,
  baseArgs: Record<string, unknown>,
  startIdx: number,
  invokeTool: WorkflowToolInvoker,
  approvalToken?: string,
): Promise<CortexWorkflowRun> {
  const wfStart = Date.now();
  const spanEnd = startSpan('workflow.execute', run.correlation_id, run.operation_id, {
    workflow_id: run.workflow_id,
    workflow_name: run.name,
  });
  run.status = 'running';
  run.dry_run = false;
  run.updatedAt = Date.now();
  incMetric('workflow_runs_total', 1);

  let workingArgs: Record<string, unknown> = { ...baseArgs };
  let capturedDeploymentId: string | undefined;
  let capturedDeploymentUrl: string | undefined;

  for (let i = startIdx; i < run.steps.length; i++) {
    const latest = coreWorkflows.get(run.workflow_id);
    if (latest?.status === 'cancelled') {
      run.status = 'cancelled';
      spanEnd('error');
      finishOperation(run.operation_id, 'cancelled', `Workflow ${run.name} cancelled`, run);
      return run;
    }

    const step = run.steps[i];
    step.status = 'running';
    step.startedAt = Date.now();
    run.updatedAt = Date.now();

    const stepArgs: Record<string, unknown> = {
      ...workingArgs,
      ...(capturedDeploymentId ? { deployment_id: capturedDeploymentId } : {}),
      ...(capturedDeploymentUrl ? { url: capturedDeploymentUrl } : {}),
      ...(approvalToken && i === startIdx ? { approval_token: approvalToken } : {}),
    };

    try {
      const outcome = await invokeTool(step.tool, stepArgs, {
        correlation_id: run.correlation_id,
        operation_id: run.operation_id,
        approval_token: approvalToken && i === startIdx ? approvalToken : undefined,
      });
      step.endedAt = Date.now();
      step.durationMs = Math.max(0, step.endedAt - (step.startedAt ?? step.endedAt));

      const parsedObj =
        outcome.parsed && typeof outcome.parsed === 'object'
          ? (outcome.parsed as Record<string, unknown>)
          : null;
      const errorsArr = Array.isArray(parsedObj?.errors)
        ? (parsedObj.errors as Array<{ code?: string; message?: string }>)
        : [];
      const firstErr = errorsArr[0];

      if (outcome.isError && firstErr?.code === 'APPROVAL_REQUIRED') {
        const target = String(workingArgs.project_id || workingArgs.appId || run.project_id || 'workspace');
        const env = String(workingArgs.deployment_target || workingArgs.environment || 'production');
        const approval = createApprovalRequest({
          uid,
          action: step.tool,
          target,
          environment: env,
          expected_impact: `Workflow "${run.name}" step ${i + 1}: ${step.title} (${step.tool}) on ${target}`,
        });
        step.status = 'awaiting_approval';
        step.error = firstErr.message || 'Approval required before continuing.';
        run.status = 'awaiting_approval';
        run.approval_id = approval.approval_token;
        run.updatedAt = Date.now();
        recordLog('warn', `Workflow paused awaiting approval for ${step.tool}`, {
          operation_id: run.operation_id,
          correlation_id: run.correlation_id,
          uid,
          span: 'workflow.execute',
        });
        finishOperation(run.operation_id, 'awaiting_approval', `Awaiting approval (${approval.approval_token})`, run);
        spanEnd('ok');
        return run;
      }

      if (outcome.isError) {
        step.status = 'failed';
        step.error =
          firstErr?.message ||
          (typeof parsedObj?.error === 'string' ? parsedObj.error : undefined) ||
          outcome.text.slice(0, 240);
        run.status = i > 0 ? 'partial' : 'failed';
        run.updatedAt = Date.now();
        spanEnd('error');
        incMetric('workflow_duration_ms', Date.now() - wfStart);
        finishOperation(run.operation_id, 'failed', `Step "${step.tool}" failed: ${step.error}`, run);
        return run;
      }

      step.status = 'completed';
      step.summary =
        typeof parsedObj?.summary === 'string'
          ? parsedObj.summary
          : `Completed ${step.tool}`;

      const dataObj =
        parsedObj?.data && typeof parsedObj.data === 'object'
          ? (parsedObj.data as Record<string, unknown>)
          : parsedObj;
      if (dataObj) {
        if (typeof dataObj.project_id === 'string') {
          workingArgs = { ...workingArgs, project_id: dataObj.project_id, appId: dataObj.project_id };
          run.project_id = dataObj.project_id;
        }
        if (typeof dataObj.appId === 'string') {
          workingArgs = { ...workingArgs, project_id: dataObj.appId, appId: dataObj.appId };
          run.project_id = dataObj.appId;
        }
        if (typeof dataObj.deployment_id === 'string') {
          capturedDeploymentId = dataObj.deployment_id;
        }
        if (typeof dataObj.deployment_url === 'string') {
          capturedDeploymentUrl = dataObj.deployment_url;
        } else if (typeof dataObj.deploymentUrl === 'string') {
          capturedDeploymentUrl = dataObj.deploymentUrl;
        }
      }
    } catch (err) {
      step.endedAt = Date.now();
      step.durationMs = Math.max(0, step.endedAt - (step.startedAt ?? step.endedAt));
      step.status = 'failed';
      step.error = err instanceof Error ? err.message : String(err);
      run.status = i > 0 ? 'partial' : 'failed';
      run.updatedAt = Date.now();
      spanEnd('error');
      incMetric('workflow_duration_ms', Date.now() - wfStart);
      finishOperation(run.operation_id, 'failed', `Step "${step.tool}" threw: ${step.error}`, run);
      return run;
    }
  }

  run.status = 'completed';
  run.updatedAt = Date.now();
  spanEnd('ok');
  incMetric('workflow_duration_ms', Date.now() - wfStart);
  finishOperation(run.operation_id, 'completed', `Workflow ${run.name} completed (${run.steps.length} steps)`, run);
  return run;
}

export async function executeWorkflow(
  params: {
    uid: string;
    workflow_name: string;
    project_id?: string;
    args?: Record<string, unknown>;
    approval_token?: string;
    dry_run?: boolean;
    custom_steps?: Array<{ tool: string; title?: string; args?: Record<string, unknown> }>;
  },
  invokeTool: WorkflowToolInvoker,
): Promise<CortexWorkflowRun> {
  const plan = planWorkflow({
    uid: params.uid,
    workflow_name: params.workflow_name,
    project_id: params.project_id,
    custom_steps: params.custom_steps,
    base_args: params.args,
  });

  if (params.dry_run) {
    return plan;
  }

  const baseArgs = {
    ...(params.args ?? {}),
    ...(params.project_id ? { project_id: params.project_id, appId: params.project_id } : {}),
  };
  workflowArgsStore.set(plan.workflow_id, { args: baseArgs, uid: params.uid });

  recordAuditEvent(params.uid, 'workflow.executed', `${params.workflow_name}:${params.project_id || 'workspace'}`, 'success', {
    detail: `workflow_id=${plan.workflow_id}; correlation_id=${plan.correlation_id}`,
  });

  return runWorkflowStepsFrom(plan, params.uid, baseArgs, 0, invokeTool, params.approval_token);
}

export async function resumeWorkflow(
  workflowId: string,
  uid: string,
  approvalToken: string | undefined,
  invokeTool: WorkflowToolInvoker,
): Promise<CortexToolResult<CortexWorkflowRun>> {
  const run = coreWorkflows.get(workflowId);
  const stored = workflowArgsStore.get(workflowId);
  if (!run || !stored || stored.uid !== uid) {
    return makeToolResult('error', `Workflow "${workflowId}" not found for account.`, {
      errors: [makeErrorObject('WORKFLOW_NOT_FOUND', `Workflow "${workflowId}" not found.`, 'not_found')],
    });
  }
  const resumeIdx = run.steps.findIndex((s) => s.status === 'awaiting_approval' || s.status === 'failed' || s.status === 'pending');
  if (resumeIdx < 0) {
    return makeToolResult('success', `Workflow "${workflowId}" already completed.`, {
      data: run,
      operation_id: run.operation_id,
    });
  }
  const updated = await runWorkflowStepsFrom(
    run,
    uid,
    stored.args,
    resumeIdx,
    invokeTool,
    approvalToken || run.approval_id,
  );
  return makeToolResult(
    updated.status === 'completed' ? 'success' : updated.status === 'awaiting_approval' ? 'pending' : 'partial',
    `Workflow "${updated.name}" status: ${updated.status}`,
    {
      data: updated,
      operation_id: updated.operation_id,
    },
  );
}

export function cancelWorkflow(workflowId: string, uid: string): boolean {
  const run = coreWorkflows.get(workflowId);
  const stored = workflowArgsStore.get(workflowId);
  if (!run || !stored || stored.uid !== uid) return false;
  run.status = 'cancelled';
  run.updatedAt = Date.now();
  finishOperation(run.operation_id, 'cancelled', `Workflow ${run.name} cancelled by user`, run);
  recordAuditEvent(uid, 'workflow.cancelled', workflowId, 'success');
  return true;
}

export function getWorkflowRun(workflowId: string, uid?: string): CortexWorkflowRun | null {
  const run = coreWorkflows.get(workflowId);
  if (!run) return null;
  if (uid) {
    const stored = workflowArgsStore.get(workflowId);
    if (stored && stored.uid !== uid) return null;
  }
  return run;
}

export function listWorkflowRuns(uid: string): CortexWorkflowRun[] {
  const list: CortexWorkflowRun[] = [];
  for (const [id, run] of coreWorkflows.entries()) {
    const meta = workflowArgsStore.get(id);
    if (!meta || meta.uid === uid) list.push(run);
  }
  return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);
}

export function getWorkflowLogs(workflowId: string, uid?: string) {
  const run = getWorkflowRun(workflowId, uid);
  if (!run) return null;
  const op = coreState.operations.get(run.operation_id);
  const logs = coreState.logs.filter(
    (l) => l.operation_id === run.operation_id || l.correlation_id === run.correlation_id,
  );
  return redactSecrets({
    workflow: run,
    operation_timeline: op?.timeline ?? [],
    logs,
  });
}

export function getCortexCapabilitiesPayload(toolCount: number, modules: string[]) {
  const runtime = discoverRuntimeCapabilities();
  return {
    name: 'Cortex MCP Core Platform',
    codename: 'Cortex Core',
    version: '2.0.0',
    protocolVersion: '2024-11-05',
    registeredTools: toolCount,
    modules,
    workflows: Object.keys(HIGH_LEVEL_WORKFLOW_TEMPLATES),
    runtime,
    providers: {
      deployment: ['vercel'],
      git: ['github'],
      backend: ['firebase-firestore', 'supabase (interface only - credentials/SDK not configured)'],
      browser_qa: ['http-html-inspector', 'playwright-chromium (blocked: Chromium binary not installed)'],
      ai_byok_endpoints: ['gemini', 'openai', 'claude', 'custom'],
    },
    metrics_snapshot: coreState.metrics,
  };
}
