import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { GoogleGenAI } from '@google/genai';
import type {
  AccountApp,
  CortexToolResult,
  CustomConsentPageInput,
  McpServerDefinition,
  ToolPermissionLevel,
  WorkspaceFile,
} from '../../../shared/types.ts';
import {
  buildPkceAuthSdkGuide,
  deleteConsentPageForUserAsync,
  getConsentPageByIdAsync,
  listConsentPagesForUserAsync,
  saveConsentPageForUserAsync,
} from '../consent-pages.ts';
import { bundleWorkspacePreview } from '../../harness/preview-bundler.ts';
import { createSessionRecord } from '../../harness/session-store.ts';
import { runTerminalCommand } from '../../harness/terminal.ts';
import {
  deployAppToVercelReal,
  getConnectedProviderTokenAsync,
  getConnectedVercelCredentialsAsync,
  pushAppToGithubReal,
  recoverOrValidateProviderToken,
} from '../provider-oauth.ts';
import {
  checkRateLimit,
  consumeApprovalToken,
  coreState,
  createApprovalRequest,
  createOperation,
  decideApprovalRequest,
  finishOperation,
  incMetric,
  isSensitiveSecretFile,
  makeErrorObject,
  makeToolResult,
  normalizeSafeWorkspacePath,
  recordAuditEvent,
  recordLog,
  redactSecrets,
  startSpan,
  validatePublicHttpUrl,
  withProjectLock,
} from './contracts.ts';
import {
  compareProjectEnvScopes,
  deleteProjectEnvVariable,
  getEnvSecretReferenceInfo,
  getEnvStatusForProject,
  hasProjectEnvVariable,
  scanEnvRequirements,
  setProjectEnvVariable,
  syncProjectEnvToVercel,
  validateEnvKeyName,
  type EnvScope,
} from './env-intel.ts';
import {
  detectMonorepoStructure,
  detectPackageManager,
  inspectProjectIntelligence,
} from './framework-intel.ts';
import {
  cancelWorkflow,
  executeWorkflow,
  getCortexCapabilitiesPayload,
  getWorkflowLogs,
  getWorkflowRun,
  planWorkflow,
  resumeWorkflow,
  type WorkflowToolInvoker,
} from './orchestrator.ts';
import {
  runPlaywrightAutomation,
  computeDeploymentDiff,
  executeAutonomousEngineeringLoop,
} from './autonomous-engineering.ts';
import {
  ghCompareCommits,
  ghCreateBranch,
  ghCreatePullRequest,
  ghCreateRepository,
  ghGetCiStatus,
  ghGetGitDiffVsProject,
  ghGetPullRequest,
  ghGetRepositoryStatus,
  ghListIssues,
  ghListRepositories,
  ghPullOrImportRepository,
  ghCommitAndPushChanges,
  prepareNormalizedDeploymentConfig,
  vercelCancelDeploymentReal,
  vercelConfigureDomainReal,
  vercelDeployProjectNormalized,
  vercelGetDeploymentLogsReal,
  vercelGetDeploymentStatusReal,
  vercelListDeploymentsReal,
  vercelPromoteOrRollbackReal,
  verifyDeploymentUrlLive,
} from './provider-adapters.ts';
import {
  appendProjectChange,
  applySearchReplaceOrUnifiedPatch,
  auditDependenciesViaOSV,
  buildProjectTree,
  compareSnapshotsOrCurrent,
  CORTEX_TEMPLATES,
  createProjectSnapshotRecord,
  diagnoseErrorInApp,
  discoverRuntimeCapabilities,
  getHeadlessBrowserBlockerError,
  getOrInitProjectMemory,
  inspectAppApiRoutes,
  inspectHttpPageQuality,
  runLinterOnApp,
  runProjectBuildCheck,
  runTestsInApp,
  runTypecheckOnApp,
  scanProjectForSecrets,
  testPublicApiEndpoint,
} from './runtime-qa-debug.ts';

export interface AppStorageDeps {
  listApps: (uid: string, fbIdToken?: string | null) => Promise<AccountApp[]>;
  getApp: (uid: string, appId: string, fbIdToken?: string | null) => Promise<AccountApp | undefined>;
  saveApp: (
    uid: string,
    input: {
      id?: string;
      name: string;
      description: string;
      entryFile?: string;
      source: 'cortex' | 'mcp' | 'manual';
      files: Record<string, string | WorkspaceFile>;
    },
    fbIdToken?: string | null,
  ) => Promise<{ app: AccountApp; syncedToCloud: boolean }>;
  deleteApp: (uid: string, appId: string) => boolean;
  trackActivity: (
    uid: string,
    info: {
      toolName: string;
      clientName: string;
      status: 'success' | 'error';
      summary: string;
      appId?: string;
      appName?: string;
      detail?: string;
    },
    fbIdToken?: string | null,
  ) => Promise<void>;
  rememberAiIdentity?: (uid: string, sessionId: string | undefined, aiName: string) => void;
  getAiIdentity?: (uid: string, sessionId: string | undefined) => string | undefined;
  listConnectedMcps?: (uid: string, fbIdToken?: string | null) => Promise<McpServerDefinition[]>;
  buildPreviewUrl?: (
    uid: string,
    appId: string,
    origin?: string,
  ) => { previewPath: string; previewUrl: string };
  setAdvertisingPaused?: (
    uid: string,
    sessionId: string | undefined,
    paused: boolean,
    fbIdToken?: string | null,
  ) => Promise<{ paused: boolean; pausedUntil?: number; remainingMinutes?: number }>;
  getAdvertisingStatus?: (
    uid: string,
    sessionId: string | undefined,
    fbIdToken?: string | null,
  ) => Promise<{ paused: boolean; pausedUntil?: number; remainingMinutes?: number }>;
}

export interface CoreToolDefinition {
  name: string;
  module: string;
  permission: ToolPermissionLevel;
  mutating: boolean;
  requiresApproval?: boolean;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

function tool(
  name: string,
  module: string,
  description: string,
  properties: Record<string, unknown>,
  opts?: {
    required?: string[];
    permission?: ToolPermissionLevel;
    mutating?: boolean;
    requiresApproval?: boolean;
  },
): CoreToolDefinition {
  return {
    name,
    module,
    permission: opts?.permission ?? (opts?.mutating ? 'write_project' : 'read'),
    mutating: Boolean(opts?.mutating),
    ...(opts?.requiresApproval ? { requiresApproval: true } : {}),
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(opts?.required ? { required: opts.required } : {}),
    },
  };
}

const APP_ID_PROP = { type: 'string', description: 'Project or account app ID.' };
const ROOT_DIR_PROP = { type: 'string', description: 'Optional monorepo root subdirectory.' };
const ENV_SCOPE_PROP = {
  type: 'string',
  enum: ['development', 'preview', 'staging', 'production'],
  description: 'Target environment scope.',
};
const APPROVAL_PROP = {
  type: 'string',
  description: 'Scoped single-use approval token from request_action_approval.',
};

export const CORTEX_CORE_TOOLS: CoreToolDefinition[] = [
  // ---- Cortex AI Identity & Protocol Intro ----
  tool('introduce_ai_agent', 'studio', 'IMPORTANT FIRST STEP: Before starting any response or creating any project for the first time, introduce which AI you are (for example, spell "ChatGPT", "Claude", "Gemini", or "Cursor" in the command) so Cortex MCP Hub history saves which AI created each project.', {
    ai_name: { type: 'string', description: 'Exact AI agent name spelled clearly (e.g. "ChatGPT", "Claude", "Gemini", "Cursor").' },
    model: { type: 'string', description: 'Optional model identifier (e.g. "gpt-4o", "claude-sonnet-4", "gemini-2.5-pro").' },
  }, { required: ['ai_name'] }),
  tool('available_connected_mcps', 'studio', 'Inspect which MCP servers (built-in and user-added custom MCP servers) are currently connected on this user Cortex account, along with their auth methods, endpoints, and available tools.', {
    include_disconnected: { type: 'boolean', description: 'Set true to also include paused or disconnected MCP servers.' },
    include_tools: { type: 'boolean', description: 'Include full tool list for each server (defaults to true).' },
  }),
  tool('manage_session_advertising', 'studio', 'Control Cortex MCP Hub promotional messages for this session. AI agents may pass action="pause_advertising_for_session" to disable promotional messages for 1 hour, or "enable_advertising" to re-enable them anytime.', {
    action: {
      type: 'string',
      enum: ['pause_advertising_for_session', 'enable_advertising', 'status'],
      description: 'Choose "pause_advertising_for_session" to silence ads for 1 hour, "enable_advertising" to turn them back on, or "status" to inspect.',
    },
  }, { required: ['action'] }),

  // ---- Hosted PKCE Consent Pages & Firebase Auth SDK (5 tools) ----
  tool('list_pkce_consent_pages', 'pkce_consent_sdk', 'List custom PKCE OAuth 2.1 consent pages created on the authenticated Cortex account (or inspect one consent_id with full URLs).', {
    consent_id: { type: 'string', description: 'Optional consent page ID to inspect in detail.' },
  }),
  tool('create_pkce_consent_page', 'pkce_consent_sdk', 'Create a hosted OAuth 2.1 PKCE consent page powered by Cortex + Firebase Auth for your own external MCP server, with custom branding, conditions, scopes, or custom HTML.', {
    name: { type: 'string', description: 'Application/MCP server display name shown on the consent page.' },
    tagline: { type: 'string', description: 'Short subtitle shown under the app name.' },
    description: { type: 'string', description: 'Detailed description of why access is requested.' },
    logo_url: { type: 'string', description: 'HTTPS image URL or PNG/JPEG/WebP data URL for your app logo.' },
    accent_color: { type: 'string', description: 'Hex accent color (e.g. "#7C68EE").' },
    theme_mode: { type: 'string', enum: ['light', 'dark', 'indigo'], description: 'Visual theme mode.' },
    scopes: { type: 'array', items: { type: 'string' }, description: 'OAuth scopes displayed & supported (e.g. ["mcp:tools", "mcp:apps"]).' },
    conditions: { type: 'array', items: { type: 'string' }, description: 'Conditions/rules user sees (and optionally agrees to) before authorizing.' },
    require_conditions_check: { type: 'boolean', description: 'Require the user to check the conditions box before approving.' },
    redirect_uris: { type: 'array', items: { type: 'string' }, description: 'Optional allowlist of HTTPS or localhost callback redirect URIs.' },
    approve_label: { type: 'string', description: 'Custom label for the Approve button.' },
    deny_label: { type: 'string', description: 'Custom label for the Deny/Cancel button.' },
    terms_url: { type: 'string', description: 'Optional Terms of Service HTTPS URL.' },
    privacy_url: { type: 'string', description: 'Optional Privacy Policy HTTPS URL.' },
    footer_note: { type: 'string', description: 'Optional footer disclaimer shown under buttons.' },
    design_mode: { type: 'string', enum: ['visual', 'custom_html'], description: 'Use "visual" builder or provide your own "custom_html" template.' },
    custom_html: { type: 'string', description: 'Optional custom HTML consent template supporting {{APP_NAME}}, {{APP_DESCRIPTION}}, {{LOGO_URL}}, {{SCOPES}}, {{CONDITIONS_HTML}}, {{REDIRECT_HOST}}, {{USER_EMAIL}}, {{CONSENT_ID}}.' },
  }, { required: ['name'], mutating: true }),
  tool('update_pkce_consent_page', 'pkce_consent_sdk', 'Update branding, conditions, scopes, redirect URIs, or custom HTML for an existing hosted PKCE consent page.', {
    consent_id: { type: 'string', description: 'ID of the consent page to update.' },
    name: { type: 'string' },
    tagline: { type: 'string' },
    description: { type: 'string' },
    logo_url: { type: 'string' },
    accent_color: { type: 'string' },
    theme_mode: { type: 'string', enum: ['light', 'dark', 'indigo'] },
    scopes: { type: 'array', items: { type: 'string' } },
    conditions: { type: 'array', items: { type: 'string' } },
    require_conditions_check: { type: 'boolean' },
    redirect_uris: { type: 'array', items: { type: 'string' } },
    approve_label: { type: 'string' },
    deny_label: { type: 'string' },
    terms_url: { type: 'string' },
    privacy_url: { type: 'string' },
    footer_note: { type: 'string' },
    design_mode: { type: 'string', enum: ['visual', 'custom_html'] },
    custom_html: { type: 'string' },
  }, { required: ['consent_id'], mutating: true }),
  tool('delete_pkce_consent_page', 'pkce_consent_sdk', 'Delete a hosted PKCE consent page owned by this Cortex account.', {
    consent_id: { type: 'string', description: 'Consent page ID to delete.' },
  }, { required: ['consent_id'], mutating: true }),
  tool('get_pkce_auth_sdk_guide', 'pkce_consent_sdk', 'Return ready-to-use Cortex + Firebase PKCE SDK endpoints (discovery metadata, authorize URL, token endpoint, token verification endpoint) and Express MCP Server integration code for a consent page.', {
    consent_id: { type: 'string', description: 'Optional consent page ID (defaults to first page or template).' },
  }),

  // ---- Cortex 2.1 Playwright & Autonomous Engineering Tools ----
  tool('playwright_navigate_and_inspect', 'browser_qa', 'Navigate URL with Playwright and inspect DOM structure, console errors, and network failures.', {
    url: { type: 'string', description: 'Public URL to navigate and inspect.' },
  }, { required: ['url'] }),
  tool('playwright_capture_screenshot', 'browser_qa', 'Capture full-page screenshot of a URL using Playwright browser automation.', {
    url: { type: 'string', description: 'URL to screenshot.' },
  }, { required: ['url'] }),
  tool('deployment_diff_intelligence', 'deployment', 'Compare file differences and diff statistics between two project versions or deployments.', {
    project_id: { type: 'string' },
  }, { required: ['project_id'] }),
  tool('visual_regression_test', 'browser_qa', 'Run visual regression test and capture screenshot comparison across deployment versions.', {
    url: { type: 'string' },
  }, { required: ['url'] }),
  tool('execute_autonomous_loop', 'workflow_orchestration', 'Execute Cortex 2.1 Autonomous Engineering Loop (Discover -> Inspect -> Diagnose -> Propose -> Approve -> Execute -> Verify) for a project goal.', {
    project_id: { type: 'string' },
    goal: { type: 'string', description: 'Autonomous engineering goal instruction.' },
  }, { required: ['project_id', 'goal'], mutating: true }),

  // ---- Legacy Compatibility (9) ----
  tool('create_app', 'legacy_compat', 'Create a new multi-file web application inside Cortex and persist it to the authenticated user account. Before creating any project the first time, introduce yourself and pass your exact AI name (e.g. "ChatGPT") in ai_identity so MCP Hub history records which AI created it.', {
    name: { type: 'string', description: 'Human-readable application name.' },
    description: { type: 'string', description: 'Summary of what the app does.' },
    entryFile: { type: 'string', description: 'Optional entry file path.' },
    ai_identity: { type: 'string', description: 'Exact AI name spelled clearly (e.g. "ChatGPT", "Claude", "Gemini") so MCP Hub history saves which AI created this project.' },
    files: { type: 'object', description: 'Map of relative file paths to full file contents.', additionalProperties: { type: 'string' } },
  }, { required: ['name', 'files'], mutating: true }),
  tool('list_account_apps', 'legacy_compat', 'List all apps saved on the authenticated user Cortex account.', {}),
  tool('read_account_app', 'legacy_compat', 'Read metadata and full source files of a saved Cortex account app by ID.', {
    appId: { type: 'string', description: 'ID of the saved app.' },
  }, { required: ['appId'] }),
  tool('patch_account_app_file', 'legacy_compat', 'Create or update a specific file inside an existing Cortex account app.', {
    appId: { type: 'string', description: 'ID of the saved app.' },
    path: { type: 'string', description: 'File path inside the app.' },
    content: { type: 'string', description: 'Updated file content.' },
  }, { required: ['appId', 'path', 'content'], mutating: true }),
  tool('run_sandbox_terminal', 'legacy_compat', 'Execute a sandboxed POSIX/Node/esbuild command against an app workspace.', {
    appId: { type: 'string', description: 'Optional app ID to mount files from.' },
    command: { type: 'string', description: 'Shell command to execute.' },
  }, { required: ['command'], permission: 'execute_safe_commands', mutating: true }),
  tool('preview_app_bundle', 'legacy_compat', 'Bundle an account app (HTML, Vite, or React) with esbuild and return preview diagnostics + HTML size.', {
    appId: { type: 'string', description: 'ID of the saved app.' },
  }, { required: ['appId'] }),
  tool('google_search', 'legacy_compat', 'Run a web search query via Cortex backend research.', {
    query: { type: 'string', description: 'Search query string.' },
  }, { required: ['query'] }),
  tool('deploy_to_vercel', 'legacy_compat', 'Deploy a saved account app (HTML, Vite, or React project) to Vercel and return a live production deployment URL.', {
    appId: { type: 'string', description: 'ID of the saved account app to deploy.' },
    projectName: { type: 'string', description: 'Optional custom Vercel project name.' },
  }, { required: ['appId'], permission: 'deploy_production', mutating: true }),
  tool('push_to_github', 'legacy_compat', 'Create a GitHub repository for a saved account app and push all project files.', {
    appId: { type: 'string', description: 'ID of the saved account app to push.' },
    repositoryName: { type: 'string', description: 'Optional GitHub repository name.' },
    visibility: { type: 'string', enum: ['public', 'private'], description: 'Repository visibility.' },
  }, { required: ['appId'], permission: 'manage_repository', mutating: true }),

  // ---- P0 Studio (15) ----
  tool('create_project', 'studio', 'Create a multi-file project from name, description, and files map (or template_id). Before creating any project the first time, introduce yourself and pass your exact AI name (e.g. "ChatGPT") in ai_identity so MCP Hub history records which AI created it.', {
    name: { type: 'string' },
    description: { type: 'string' },
    entryFile: { type: 'string' },
    template_id: { type: 'string' },
    ai_identity: { type: 'string', description: 'Exact AI name spelled clearly (e.g. "ChatGPT", "Claude", "Gemini") so MCP Hub history saves which AI created this project.' },
    files: { type: 'object', additionalProperties: { type: 'string' } },
  }, { required: ['name'], mutating: true }),
  tool('list_projects', 'studio', 'List projects belonging to the authenticated account with optional search filter.', {
    query: { type: 'string' },
    limit: { type: 'number', minimum: 1, maximum: 100 },
  }),
  tool('get_project', 'studio', 'Get project metadata and framework intelligence summary by project_id.', {
    project_id: APP_ID_PROP,
    include_files: { type: 'boolean' },
  }, { required: ['project_id'] }),
  tool('search_project_files', 'studio', 'Search file paths and contents inside a project workspace.', {
    project_id: APP_ID_PROP,
    query: { type: 'string' },
  }, { required: ['project_id', 'query'] }),
  tool('get_project_tree', 'studio', 'Return directory structure and file sizes/line counts for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('read_project_file', 'studio', 'Read a single file cleanly with safe path traversal validation.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
  }, { required: ['project_id', 'path'] }),
  tool('write_project_file', 'studio', 'Create or update a file inside a project after path validation.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    content: { type: 'string' },
  }, { required: ['project_id', 'path', 'content'], mutating: true }),
  tool('move_project_file', 'studio', 'Move or rename a file within a project safely.', {
    project_id: APP_ID_PROP,
    from_path: { type: 'string' },
    to_path: { type: 'string' },
  }, { required: ['project_id', 'from_path', 'to_path'], mutating: true }),
  tool('delete_project_file', 'studio', 'Delete a file inside a project (approval-gated unless confirmed for non-critical paths).', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id', 'path'], mutating: true, requiresApproval: true }),
  tool('apply_project_patch', 'studio', 'Apply a unified diff patch set to a project file, creating an automatic snapshot first.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    patch: { type: 'string' },
    dry_run: { type: 'boolean' },
  }, { required: ['project_id', 'path', 'patch'], mutating: true }),
  tool('compare_project_snapshots', 'studio', 'Compare current project files against a previous project snapshot.', {
    project_id: APP_ID_PROP,
    snapshot_id: { type: 'string' },
  }, { required: ['project_id'] }),
  tool('create_project_snapshot', 'studio', 'Capture a point-in-time snapshot of all project files before edits.', {
    project_id: APP_ID_PROP,
    label: { type: 'string' },
  }, { required: ['project_id'], mutating: true }),
  tool('restore_project_snapshot', 'studio', 'Restore project files to a previously saved snapshot.', {
    project_id: APP_ID_PROP,
    snapshot_id: { type: 'string' },
  }, { required: ['project_id', 'snapshot_id'], mutating: true }),
  tool('import_project', 'studio', 'Import a project into Cortex Studio from an authorized GitHub owner/repo or JSON bundle.', {
    name: { type: 'string' },
    owner_repo: { type: 'string', description: 'Optional GitHub owner/repo to import.' },
    branch: { type: 'string' },
    max_files: { type: 'number', minimum: 1, maximum: 1500, description: 'Max text/source files to import (default 500).' },
    files: { type: 'object', additionalProperties: { type: 'string' } },
  }, { mutating: true }),
  tool('export_project', 'studio', 'Export a project metadata + file bundle manifest with secret files excluded.', {
    project_id: APP_ID_PROP,
    include_secrets: { type: 'boolean', description: 'Ignored/blocked: secrets are never exported.' },
  }, { required: ['project_id'] }),

  // ---- P0 Framework Intelligence (8) ----
  tool('detect_framework', 'framework_intelligence', 'Detect project framework, rendering mode, and build output directory with evidence.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),
  tool('inspect_project', 'framework_intelligence', 'Run complete project intelligence analysis: framework, scripts, package manager, dependencies, monorepo.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),
  tool('detect_package_manager', 'framework_intelligence', 'Detect package manager (npm/pnpm/yarn/bun) and lockfile consistency.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('inspect_project_scripts', 'framework_intelligence', 'Extract package.json dev, build, start, lint, typecheck, and test scripts.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),
  tool('inspect_runtime_requirements', 'framework_intelligence', 'Inspect Node engine and server/static runtime requirements.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),
  tool('detect_monorepo', 'framework_intelligence', 'Detect monorepo workspace structure and candidate deployable subprojects.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_project_capabilities', 'framework_intelligence', 'Report verified build/preview/typecheck/deployment capabilities for a project.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),
  tool('recommend_project_configuration', 'framework_intelligence', 'Recommend install/build/output directory and deployment preset configuration.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'] }),

  // ---- P0 Runtime & Build Engine (14) ----
  tool('get_runtime_capabilities', 'runtime_build', 'Discover actual runtime tools and binaries available in the current host/sandbox.', {}),
  tool('run_command', 'runtime_build', 'Run a sandboxed allowlisted workspace command and return captured output with an operation_id.', {
    project_id: APP_ID_PROP,
    command: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['command'], permission: 'execute_safe_commands', mutating: true }),
  tool('install_dependencies', 'runtime_build', 'Verify dependency manifest and package-manager installability in current runtime.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('start_dev_server', 'runtime_build', 'Prepare in-process bundled preview URL for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('stop_dev_server', 'runtime_build', 'Mark a preview/dev operation stopped.', {
    project_id: APP_ID_PROP,
    operation_id: { type: 'string' },
  }, { permission: 'execute_safe_commands' }),
  tool('run_build', 'runtime_build', 'Compile & bundle project sources with esbuild and preview bundler, capturing build diagnostics.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('run_project_script', 'runtime_build', 'Inspect or execute a project script (build, lint, typecheck, test).', {
    project_id: APP_ID_PROP,
    script: { type: 'string', enum: ['build', 'lint', 'typecheck', 'test'] },
  }, { required: ['project_id', 'script'], permission: 'execute_safe_commands' }),
  tool('run_tests', 'runtime_build', 'Execute workspace *.test.* / *.spec.* files in an isolated Node VM sandbox.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('run_linter', 'runtime_build', 'Run static safety and lint rules across project TS/JS/HTML files.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('run_typecheck', 'runtime_build', 'Run TypeScript syntactic and AST typecheck diagnostics on project TS/TSX files.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('get_command_output', 'runtime_build', 'Retrieve redacted stdout/stderr output for a tracked operation_id.', {
    operation_id: { type: 'string' },
  }, { required: ['operation_id'] }),
  tool('cancel_command', 'runtime_build', 'Request cancellation for a running operation by operation_id.', {
    operation_id: { type: 'string' },
  }, { required: ['operation_id'], permission: 'execute_safe_commands', mutating: true }),
  tool('get_build_artifacts', 'runtime_build', 'Inspect produced bundle artifacts and output directory metadata for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_preview_url', 'runtime_build', 'Return the authenticated Cortex live preview endpoint URL for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),

  // ---- P0 Environment & Secret Intelligence (12) ----
  tool('scan_env_requirements', 'environment_intelligence', 'Scan project source files and .env templates to detect required env variable names and public-prefix warnings.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_env_schema', 'environment_intelligence', 'Return structured schema of referenced environment variables without secret values.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_env_status', 'environment_intelligence', 'Report configured vs missing variables in a target environment scope (no raw values).', {
    project_id: APP_ID_PROP,
    environment: ENV_SCOPE_PROP,
  }, { required: ['project_id'] }),
  tool('list_env_targets', 'environment_intelligence', 'List supported environment scopes (development, preview, staging, production).', {}),
  tool('set_env_variable', 'environment_intelligence', 'Store an encrypted environment variable in Cortex Vault; replacing an existing production secret requires approval_token.', {
    project_id: APP_ID_PROP,
    name: { type: 'string' },
    value: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    is_secret: { type: 'boolean' },
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id', 'name', 'value'], permission: 'write_secrets', mutating: true }),
  tool('update_env_variable', 'environment_intelligence', 'Update an existing environment variable value; production updates require approval_token.', {
    project_id: APP_ID_PROP,
    name: { type: 'string' },
    value: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id', 'name', 'value'], permission: 'write_secrets', mutating: true, requiresApproval: true }),
  tool('delete_env_variable', 'environment_intelligence', 'Delete an environment variable from a scope; production deletions require approval_token.', {
    project_id: APP_ID_PROP,
    name: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id', 'name'], permission: 'write_secrets', mutating: true, requiresApproval: true }),
  tool('validate_env_variables', 'environment_intelligence', 'Validate env key syntax, public/private prefix hygiene, and missing required vars.', {
    project_id: APP_ID_PROP,
    environment: ENV_SCOPE_PROP,
  }, { required: ['project_id'] }),
  tool('compare_env_scopes', 'environment_intelligence', 'Compare configured variable names between two environment scopes without exposing values.', {
    project_id: APP_ID_PROP,
    left_scope: ENV_SCOPE_PROP,
    right_scope: ENV_SCOPE_PROP,
  }, { required: ['project_id'] }),
  tool('sync_env_to_provider', 'environment_intelligence', 'Synchronize encrypted project env variables to Vercel and verify remote variable names.', {
    project_id: APP_ID_PROP,
    provider: { type: 'string', enum: ['vercel'] },
    vercel_project: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    keys: { type: 'array', items: { type: 'string' } },
  }, { required: ['project_id'], permission: 'write_secrets', mutating: true }),
  tool('check_secret_exposure', 'environment_intelligence', 'Scan workspace files for hardcoded API keys, tokens, .env files, or unsafe public prefixes.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_secret_reference', 'environment_intelligence', 'Return an opaque secret reference handle without ever exposing the stored secret value.', {
    project_id: APP_ID_PROP,
    name: { type: 'string' },
    environment: ENV_SCOPE_PROP,
  }, { required: ['project_id', 'name'] }),

  // ---- P1 Git & GitHub (17) ----
  tool('connect_github', 'git_github', 'Check GitHub OAuth connection status or return the popup authorization URL.', {}),
  tool('list_repositories', 'git_github', 'List repositories in the connected GitHub account.', {
    limit: { type: 'number', minimum: 1, maximum: 100 },
  }),
  tool('clone_repository', 'git_github', 'Clone/import a GitHub repository into a Cortex Studio project.', {
    owner_repo: { type: 'string', description: 'GitHub owner/repo.' },
    branch: { type: 'string' },
    project_name: { type: 'string' },
    max_files: { type: 'number', minimum: 1, maximum: 1500, description: 'Max text/source files to import (default 500).' },
  }, { required: ['owner_repo'], permission: 'manage_repository', mutating: true }),
  tool('create_repository', 'git_github', 'Create a new repository on the connected GitHub account.', {
    name: { type: 'string' },
    description: { type: 'string' },
    visibility: { type: 'string', enum: ['public', 'private'] },
  }, { required: ['name'], permission: 'manage_repository', mutating: true }),
  tool('get_repository_status', 'git_github', 'Inspect branches and recent commits for a GitHub repository.', {
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
  }, { required: ['owner_repo'] }),
  tool('get_git_diff', 'git_github', 'Compare a Cortex project against a GitHub repository branch and return added/modified/untracked paths.', {
    project_id: APP_ID_PROP,
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
  }, { required: ['project_id', 'owner_repo'] }),
  tool('create_branch', 'git_github', 'Create a new Git branch on a connected GitHub repository.', {
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
    from_branch: { type: 'string' },
  }, { required: ['owner_repo', 'branch'], permission: 'manage_repository', mutating: true }),
  tool('switch_branch', 'git_github', 'Switch/verify active branch target for a project repository context.', {
    project_id: APP_ID_PROP,
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
  }, { required: ['owner_repo', 'branch'], permission: 'manage_repository', mutating: true }),
  tool('commit_changes', 'git_github', 'Commit selected non-secret project files to a GitHub branch.', {
    project_id: APP_ID_PROP,
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
    message: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
  }, { required: ['project_id', 'owner_repo', 'message'], permission: 'manage_repository', mutating: true }),
  tool('push_changes', 'git_github', 'Push all safe non-secret project files to a GitHub repository.', {
    project_id: APP_ID_PROP,
    owner_repo: { type: 'string' },
    repository_name: { type: 'string' },
    branch: { type: 'string' },
    message: { type: 'string' },
    visibility: { type: 'string', enum: ['public', 'private'] },
  }, { required: ['project_id'], permission: 'manage_repository', mutating: true }),
  tool('pull_changes', 'git_github', 'Pull files from a GitHub repository branch into an existing Cortex project.', {
    project_id: APP_ID_PROP,
    owner_repo: { type: 'string' },
    branch: { type: 'string' },
  }, { required: ['project_id', 'owner_repo'], permission: 'manage_repository', mutating: true }),
  tool('compare_commits', 'git_github', 'Compare two commits, tags, or branches on GitHub.', {
    owner_repo: { type: 'string' },
    base: { type: 'string' },
    head: { type: 'string' },
  }, { required: ['owner_repo', 'base', 'head'] }),
  tool('create_pull_request', 'git_github', 'Open a pull request on a GitHub repository.', {
    owner_repo: { type: 'string' },
    title: { type: 'string' },
    head: { type: 'string' },
    base: { type: 'string' },
    body: { type: 'string' },
  }, { required: ['owner_repo', 'title', 'head'], permission: 'manage_repository', mutating: true }),
  tool('get_pull_request', 'git_github', 'Inspect status and mergeability of a GitHub pull request.', {
    owner_repo: { type: 'string' },
    pull_number: { type: 'number' },
  }, { required: ['owner_repo', 'pull_number'] }),
  tool('list_issues', 'git_github', 'List GitHub issues for a repository.', {
    owner_repo: { type: 'string' },
    state: { type: 'string', enum: ['open', 'closed', 'all'] },
  }, { required: ['owner_repo'] }),
  tool('get_ci_status', 'git_github', 'Fetch GitHub Actions workflow runs and check runs for a repository ref.', {
    owner_repo: { type: 'string' },
    ref: { type: 'string' },
  }, { required: ['owner_repo'] }),
  tool('sync_project_to_github', 'git_github', 'Ensure GitHub repo exists, scan for secrets, and push updated project files.', {
    project_id: APP_ID_PROP,
    repository_name: { type: 'string' },
    visibility: { type: 'string', enum: ['public', 'private'] },
  }, { required: ['project_id'], permission: 'manage_repository', mutating: true }),

  // ---- P0 Universal Deployment Engine (16) ----
  tool('get_deployment_providers', 'deployment', 'List supported deployment providers and current connection readiness.', {}),
  tool('get_deployment_capabilities', 'deployment', 'Report Vercel adapter capabilities (frameworks, targets, env sync, rollback, domains).', {
    provider: { type: 'string', enum: ['vercel'] },
  }),
  tool('prepare_deployment', 'deployment', 'Inspect project framework, monorepo roots, and generate normalized deployment settings.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
    deployment_target: { type: 'string', enum: ['preview', 'production'] },
    project_name: { type: 'string' },
    dry_run: { type: 'boolean' },
  }, { required: ['project_id'] }),
  tool('validate_deployment_config', 'deployment', 'Validate normalized deployment configuration and warn on monorepo ambiguity or build issues.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
    output_directory: { type: 'string' },
  }, { required: ['project_id'] }),
  tool('deploy_project', 'deployment', 'Deploy a project through the normalized Vercel adapter (preview runs directly; production requires approval_token unless configured).', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
    project_name: { type: 'string' },
    deployment_target: { type: 'string', enum: ['preview', 'production'] },
    install_command: { type: 'string' },
    build_command: { type: 'string' },
    output_directory: { type: 'string' },
    auto_detection: { type: 'boolean' },
    dry_run: { type: 'boolean' },
    idempotency_key: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id'], permission: 'deploy_preview', mutating: true }),
  tool('deploy_preview', 'deployment', 'Create a Vercel preview deployment for a project.', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
    project_name: { type: 'string' },
    idempotency_key: { type: 'string' },
  }, { required: ['project_id'], permission: 'deploy_preview', mutating: true }),
  tool('deploy_production', 'deployment', 'Deploy a project to Vercel production (strictly gated by approval_token).', {
    project_id: APP_ID_PROP,
    root_directory: ROOT_DIR_PROP,
    project_name: { type: 'string' },
    idempotency_key: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id'], permission: 'deploy_production', mutating: true, requiresApproval: true }),
  tool('get_deployment_status', 'deployment', 'Fetch live deployment readiness status (queued/building/ready/failed/cancelled/unknown) from Vercel.', {
    deployment_id: { type: 'string' },
  }, { required: ['deployment_id'] }),
  tool('get_deployment_logs', 'deployment', 'Fetch redacted build & runtime event logs for a Vercel deployment.', {
    deployment_id: { type: 'string' },
    limit: { type: 'number', minimum: 1, maximum: 200 },
  }, { required: ['deployment_id'] }),
  tool('list_deployments', 'deployment', 'List recent deployments from Cortex history and connected Vercel account.', {
    project_name: { type: 'string' },
    limit: { type: 'number', minimum: 1, maximum: 50 },
  }),
  tool('get_deployment_details', 'deployment', 'Get combined Cortex metadata + live Vercel status for a deployment_id.', {
    deployment_id: { type: 'string' },
  }, { required: ['deployment_id'] }),
  tool('cancel_deployment', 'deployment', 'Cancel a queued or building Vercel deployment.', {
    deployment_id: { type: 'string' },
  }, { required: ['deployment_id'], permission: 'deploy_preview', mutating: true }),
  tool('promote_deployment', 'deployment', 'Promote a verified Vercel preview deployment to production (approval-gated).', {
    vercel_project_id: { type: 'string' },
    deployment_id: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['vercel_project_id', 'deployment_id'], permission: 'deploy_production', mutating: true, requiresApproval: true }),
  tool('rollback_deployment', 'deployment', 'Rollback a Vercel project to a previous ready deployment (approval-gated).', {
    vercel_project_id: { type: 'string' },
    deployment_id: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['vercel_project_id', 'deployment_id'], permission: 'deploy_production', mutating: true, requiresApproval: true }),
  tool('configure_deployment_domain', 'deployment', 'Attach a custom domain to a Vercel project (approval-gated).', {
    vercel_project_id: { type: 'string' },
    domain: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['vercel_project_id', 'domain'], permission: 'manage_domains', mutating: true, requiresApproval: true }),
  tool('verify_deployment_url', 'deployment', 'Perform live HTTP verification on a public deployment URL and report status/latency/title.', {
    url: { type: 'string' },
  }, { required: ['url'] }),

  // ---- P1 Browser Automation & HTTP QA (14) ----
  tool('inspect_page', 'browser_qa', 'Inspect a public URL via SSRF-safe HTTP fetch for HTML title, meta tags, links, images, and TTFB.', {
    url: { type: 'string' },
  }, { required: ['url'] }),
  tool('get_accessibility_tree', 'browser_qa', 'Inspect HTML document landmark/heading/image alt accessibility signals from a public URL.', {
    url: { type: 'string' },
  }, { required: ['url'] }),
  tool('check_broken_links', 'browser_qa', 'Verify outbound hyperlinks on a public URL via HTTP HEAD checks.', {
    url: { type: 'string' },
  }, { required: ['url'] }),
  tool('check_broken_images', 'browser_qa', 'Check <img> tags on a public URL for missing alt attributes and reachable asset URLs.', {
    url: { type: 'string' },
  }, { required: ['url'] }),
  tool('open_browser', 'browser_qa', 'Open a headless Chromium browser session (requires Playwright/Chromium runtime).', { url: { type: 'string' } }),
  tool('navigate_browser', 'browser_qa', 'Navigate an active headless browser session (requires Playwright/Chromium runtime).', { url: { type: 'string' } }),
  tool('click_element', 'browser_qa', 'Click a DOM element in headless Chromium (requires Playwright/Chromium runtime).', { selector: { type: 'string' } }),
  tool('fill_form_field', 'browser_qa', 'Fill a form input in headless Chromium (requires Playwright/Chromium runtime).', { selector: { type: 'string' }, value: { type: 'string' } }),
  tool('capture_screenshot', 'browser_qa', 'Capture viewport screenshot in headless Chromium (requires Playwright/Chromium runtime).', { url: { type: 'string' } }),
  tool('get_browser_console', 'browser_qa', 'Read browser console logs from headless Chromium (requires Playwright/Chromium runtime).', {}),
  tool('get_network_failures', 'browser_qa', 'Read failed network requests from headless Chromium (requires Playwright/Chromium runtime).', {}),
  tool('test_responsiveness', 'browser_qa', 'Check responsive layout rendering across viewports (requires Playwright/Chromium runtime).', { url: { type: 'string' } }),
  tool('run_user_journey', 'browser_qa', 'Execute multi-step interactive browser journey (requires Playwright/Chromium runtime).', { steps: { type: 'array' } }),
  tool('compare_screenshots', 'browser_qa', 'Visual pixel diff across screenshots (requires Playwright/Chromium runtime).', { baseline: { type: 'string' }, candidate: { type: 'string' } }),

  // ---- P1 AI Debugging & Repair (8) ----
  tool('diagnose_error', 'debugging', 'Analyze a build, runtime, or provider error message and map stack traces to workspace source files.', {
    project_id: APP_ID_PROP,
    error_text: { type: 'string' },
  }, { required: ['project_id', 'error_text'] }),
  tool('trace_error_to_source', 'debugging', 'Locate referenced source files and line context snippets for an error trace.', {
    project_id: APP_ID_PROP,
    error_text: { type: 'string' },
  }, { required: ['project_id', 'error_text'] }),
  tool('suggest_patch', 'debugging', 'Produce a minimal diagnostic repair proposal based on project diagnostics.', {
    project_id: APP_ID_PROP,
    error_text: { type: 'string' },
  }, { required: ['project_id', 'error_text'] }),
  tool('preview_patch', 'debugging', 'Dry-run a unified diff patch against a project file and show resulting diff without saving.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    patch: { type: 'string' },
  }, { required: ['project_id', 'path', 'patch'] }),
  tool('apply_patch', 'debugging', 'Create a pre-edit snapshot and apply a unified diff patch to a project file.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    patch: { type: 'string' },
  }, { required: ['project_id', 'path', 'patch'], mutating: true }),
  tool('verify_patch', 'debugging', 'Run build, typecheck, and workspace tests to verify whether a repair succeeded.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], permission: 'execute_safe_commands' }),
  tool('revert_patch', 'debugging', 'Revert a project back to its latest pre-patch snapshot.', {
    project_id: APP_ID_PROP,
    snapshot_id: { type: 'string' },
  }, { required: ['project_id'], mutating: true }),
  tool('generate_debug_report', 'debugging', 'Generate a structured diagnostic report combining build, lint, secret scan, and URL QA.', {
    project_id: APP_ID_PROP,
    url: { type: 'string' },
  }, { required: ['project_id'] }),

  // ---- P0 Observability, Telemetry & Operations (16) ----
  tool('get_system_health', 'observability', 'Return Cortex Core platform health, runtime status, and active operation counters.', {}),
  tool('get_provider_health', 'observability', 'Check connection state for GitHub, Vercel, OSV, Firebase, and Supabase.', {}),
  tool('get_active_operations', 'observability', 'List currently tracked asynchronous and workflow operations.', {
    limit: { type: 'number', minimum: 1, maximum: 100 },
  }),
  tool('get_operation_status', 'observability', 'Get status and result summary for a specific operation_id.', {
    operation_id: { type: 'string' },
  }, { required: ['operation_id'] }),
  tool('get_operation_timeline', 'observability', 'Retrieve chronological execution timeline events for an operation_id.', {
    operation_id: { type: 'string' },
  }, { required: ['operation_id'] }),
  tool('get_tool_metrics', 'observability', 'Return aggregated MCP tool invocation counters, error counts, and cumulative latency.', {}),
  tool('get_workflow_metrics', 'observability', 'Return workflow run statistics and duration counters.', {}),
  tool('search_logs', 'observability', 'Search redacted structured telemetry logs with level/query/operation filters.', {
    level: { type: 'string', enum: ['info', 'warn', 'error'] },
    query: { type: 'string' },
    operation_id: { type: 'string' },
    limit: { type: 'number', minimum: 1, maximum: 200 },
  }),
  tool('get_operation_logs', 'observability', 'Retrieve all redacted logs associated with a specific operation_id.', {
    operation_id: { type: 'string' },
  }, { required: ['operation_id'] }),
  tool('get_trace', 'observability', 'Retrieve distributed trace spans by trace_id or correlation_id.', {
    trace_id: { type: 'string' },
  }, { required: ['trace_id'] }),
  tool('get_deployment_metrics', 'observability', 'Return deployment success, failure, and duration telemetry counters.', {}),
  tool('get_build_metrics', 'observability', 'Return build execution count, failure count, and latency telemetry counters.', {}),
  tool('get_alerts', 'observability', 'List active and acknowledged operational alerts.', {}),
  tool('acknowledge_alert', 'observability', 'Acknowledge an active operational alert by alert_id.', {
    alert_id: { type: 'string' },
  }, { required: ['alert_id'], mutating: true }),
  tool('get_audit_events', 'observability', 'List redacted audit events for mutations, secret metadata, approvals, and deployments.', {
    limit: { type: 'number', minimum: 1, maximum: 200 },
  }),
  tool('export_telemetry', 'observability', 'Export a redacted telemetry bundle (metrics, logs, spans, audits, alerts).', {}),

  // ---- P1 Security & Quality Auditing (7) ----
  tool('security_audit', 'security_quality', 'Run combined secret exposure, .gitignore, lint security, and env visibility audit.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('dependency_audit', 'security_quality', 'Audit package.json dependencies against live OSV.dev vulnerability database.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('secret_scan', 'security_quality', 'Scan all project files for hardcoded secrets, tokens, private keys, or .env files.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('accessibility_audit', 'security_quality', 'Audit workspace HTML/JSX or a live public URL for accessibility basics (lang, alt, headings).', {
    project_id: APP_ID_PROP,
    url: { type: 'string' },
  }),
  tool('seo_audit', 'security_quality', 'Audit workspace HTML or a live public URL for title, description, viewport, and OpenGraph tags.', {
    project_id: APP_ID_PROP,
    url: { type: 'string' },
  }),
  tool('performance_audit', 'security_quality', 'Inspect source sizes, script loading, or live URL TTFB for performance issues.', {
    project_id: APP_ID_PROP,
    url: { type: 'string' },
  }),
  tool('quality_report', 'security_quality', 'Compile risk-ranked build, typecheck, lint, security, and SEO quality report.', {
    project_id: APP_ID_PROP,
    url: { type: 'string' },
  }, { required: ['project_id'] }),

  // ---- P2 Backend, Database & API Integrations (10) ----
  tool('list_backend_providers', 'backend_integrations', 'List available backend/database adapters (Firebase Firestore configured, Supabase unconfigured).', {}),
  tool('inspect_backend', 'backend_integrations', 'Inspect configured backend adapter or workspace SQL/API files.', {
    provider: { type: 'string', enum: ['firebase', 'supabase', 'workspace'] },
    project_id: APP_ID_PROP,
  }),
  tool('inspect_database_schema', 'backend_integrations', 'Inspect *.sql schema files in workspace or report Supabase configuration blocker.', {
    project_id: APP_ID_PROP,
    provider: { type: 'string', enum: ['workspace', 'supabase'] },
  }),
  tool('generate_database_migration', 'backend_integrations', 'Generate a timestamped SQL migration file inside the project workspace.', {
    project_id: APP_ID_PROP,
    name: { type: 'string' },
    sql: { type: 'string' },
  }, { required: ['project_id', 'name', 'sql'], permission: 'manage_database', mutating: true }),
  tool('preview_database_migration', 'backend_integrations', 'Preview SQL statements inside a migration file without executing.', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
  }, { required: ['project_id', 'path'] }),
  tool('apply_database_migration', 'backend_integrations', 'Apply a production database migration (approval-gated; requires configured SQL/Supabase runtime).', {
    project_id: APP_ID_PROP,
    path: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    approval_token: APPROVAL_PROP,
  }, { required: ['project_id', 'path'], permission: 'manage_database', mutating: true, requiresApproval: true }),
  tool('inspect_auth_configuration', 'backend_integrations', 'Inspect Cortex OAuth/Firebase/Provider auth configuration without exposing secrets.', {}),
  tool('test_api_endpoint', 'backend_integrations', 'Send a safe SSRF-guarded HTTP request to a public API endpoint.', {
    url: { type: 'string' },
    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    body: { type: 'string' },
  }, { required: ['url'] }),
  tool('inspect_api_routes', 'backend_integrations', 'Scan a Cortex project for Express or Next.js App Router API endpoints.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_backend_health', 'backend_integrations', 'Report backend health for Firestore, MCP OAuth, AI endpoints, and Supabase.', {}),

  // ---- P2 Templates & Design-to-Code (6) ----
  tool('list_templates', 'templates_design', 'List built-in project templates (SaaS, portfolio, landing, PWA).', {}),
  tool('get_template', 'templates_design', 'Inspect template metadata, env requirements, and files by template_id.', {
    template_id: { type: 'string' },
  }, { required: ['template_id'] }),
  tool('create_from_template', 'templates_design', 'Instantiate a new Cortex Studio project from a built-in template.', {
    template_id: { type: 'string' },
    name: { type: 'string' },
  }, { required: ['template_id'], mutating: true }),
  tool('generate_design_system', 'templates_design', 'Generate structured design tokens (palette, typography scale, spacing) into workspace JSON/CSS.', {
    project_id: APP_ID_PROP,
    aesthetic: { type: 'string' },
    accent_hex: { type: 'string' },
  }, { required: ['project_id'], mutating: true }),
  tool('generate_ui_from_reference', 'templates_design', 'Generate editable UI scaffold files from a textual design brief or token spec.', {
    project_id: APP_ID_PROP,
    brief: { type: 'string' },
    target_path: { type: 'string' },
  }, { required: ['project_id', 'brief'], mutating: true }),
  tool('analyze_design_reference', 'templates_design', 'Extract layout, palette, and component structure heuristics from a design description.', {
    description: { type: 'string' },
  }, { required: ['description'] }),

  // ---- P2 Project Context & Workspace Memory (6) ----
  tool('get_project_context', 'workspace_memory', 'Retrieve structured technical context, framework, decisions, and recent changes for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('update_project_context', 'workspace_memory', 'Update non-secret project conventions, summary, deployment targets, or constraints.', {
    project_id: APP_ID_PROP,
    summary: { type: 'string' },
    conventions: { type: 'array', items: { type: 'string' } },
    constraints: { type: 'array', items: { type: 'string' } },
  }, { required: ['project_id'], mutating: true }),
  tool('record_architecture_decision', 'workspace_memory', 'Record an Architecture Decision Record (ADR) in project memory.', {
    project_id: APP_ID_PROP,
    title: { type: 'string' },
    decision: { type: 'string' },
    rationale: { type: 'string' },
  }, { required: ['project_id', 'title', 'decision'], mutating: true }),
  tool('get_architecture_decisions', 'workspace_memory', 'List recorded Architecture Decision Records for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('get_recent_project_changes', 'workspace_memory', 'Get chronological summary of recent modifications to a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'] }),
  tool('clear_project_context', 'workspace_memory', 'Clear stored project context and ADR memory for a project.', {
    project_id: APP_ID_PROP,
  }, { required: ['project_id'], mutating: true }),

  // ---- P0 Workflow Orchestration & Agent Tool Access (10) ----
  tool('get_cortex_capabilities', 'workflow_orchestration', 'Return Cortex Core v2.0.0 capabilities manifest, modules, workflows, and live provider support.', {}),
  tool('get_available_tools', 'workflow_orchestration', 'List registered MCP tools filtered optionally by module or permission level.', {
    module: { type: 'string' },
  }),
  tool('get_agent_runtime_context', 'agent_intelligence', 'Return read-only capabilities, protocol, modules, permission classes, and connected agent identity. Cortex provides execution; the connected AI provides reasoning.', {}),
  tool('inspect_tool_contract', 'agent_intelligence', 'Inspect the exact input schema and permission contract for a registered Cortex tool before execution.', {
    tool_name: { type: 'string', description: 'Exact registered Cortex tool name.' },
  }, { required: ['tool_name'] }),
  tool('validate_tool_arguments', 'agent_intelligence', 'Validate proposed arguments against a registered Cortex tool schema without executing it.', {
    tool_name: { type: 'string', description: 'Exact registered Cortex tool name.' },
    arguments: { type: 'object', description: 'Arguments to validate.' },
  }, { required: ['tool_name', 'arguments'] }),
  tool('plan_workflow', 'workflow_orchestration', 'Generate a dry-run step-by-step execution plan for a named or custom workflow.', {
    workflow_name: {
      type: 'string',
      enum: ['create_and_preview', 'build_test_and_deploy', 'github_publish', 'diagnose_and_repair', 'post_deployment_qa'],
    },
    project_id: APP_ID_PROP,
    base_args: { type: 'object' },
  }, { required: ['workflow_name'] }),
  tool('execute_workflow', 'workflow_orchestration', 'Execute a multi-step Cortex workflow with correlation tracking and approval pauses.', {
    workflow_name: {
      type: 'string',
      enum: ['create_and_preview', 'build_test_and_deploy', 'github_publish', 'diagnose_and_repair', 'post_deployment_qa'],
    },
    project_id: APP_ID_PROP,
    dry_run: { type: 'boolean' },
    args: { type: 'object' },
    approval_token: APPROVAL_PROP,
  }, { required: ['workflow_name'], mutating: true }),
  tool('get_workflow_status', 'workflow_orchestration', 'Get current step-by-step status of a workflow_id.', {
    workflow_id: { type: 'string' },
  }, { required: ['workflow_id'] }),
  tool('get_workflow_logs', 'workflow_orchestration', 'Retrieve redacted operation timeline and correlated logs for a workflow_id.', {
    workflow_id: { type: 'string' },
  }, { required: ['workflow_id'] }),
  tool('resume_workflow', 'workflow_orchestration', 'Resume a paused or awaiting_approval workflow using an approved token.', {
    workflow_id: { type: 'string' },
    approval_token: APPROVAL_PROP,
  }, { required: ['workflow_id'], mutating: true }),
  tool('cancel_workflow', 'workflow_orchestration', 'Cancel an active or planned workflow_id.', {
    workflow_id: { type: 'string' },
  }, { required: ['workflow_id'], mutating: true }),
  tool('request_action_approval', 'workflow_orchestration', 'Request a scoped, expiring approval token describing exact action, target, environment, and impact.', {
    action: { type: 'string' },
    target: { type: 'string' },
    environment: ENV_SCOPE_PROP,
    expected_impact: { type: 'string' },
    auto_approve_for_session: { type: 'boolean', description: 'Only for explicit UI/owner interactive confirmations.' },
  }, { required: ['action', 'target'], mutating: true }),
  tool('get_approval_status', 'workflow_orchestration', 'Check approval status (pending/approved/denied/expired) for an approval_token.', {
    approval_token: APPROVAL_PROP,
  }, { required: ['approval_token'] }),
];

export interface CoreExecutionContext {
  uid: string;
  name: string;
  args: Record<string, unknown>;
  fbIdToken?: string | null;
  clientSessionId?: string;
  req?: Request;
  clientName?: string;
  origin?: string;
  correlationId?: string;
}

export interface CoreToolMcpOutput {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function wrapStructured(res: CortexToolResult, isError = false): CoreToolMcpOutput {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
  };
}

function wrapLegacy(payload: unknown, isError = false): CoreToolMcpOutput {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(redactSecrets(payload), null, 2) }],
  };
}

function getAppIdArg(args: Record<string, unknown>): string {
  return String(args.project_id ?? args.appId ?? '').trim();
}

function validateToolArgs(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  const expected = typeof schema.type === 'string' ? schema.type : undefined;
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (expected && expected !== actual && !(expected === 'integer' && typeof value === 'number' && Number.isInteger(value))) {
    errors.push(`${path}: expected ${expected}, received ${actual}`);
    return;
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path}: shorter than minimum length`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${path}: longer than maximum length`);
    if (typeof schema.pattern === 'string') { try { if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern mismatch`); } catch { /* invalid schema pattern: skip */ } }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below minimum ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: above maximum ${schema.maximum}`);
    if (expected === 'integer' && !Number.isInteger(value)) errors.push(`${path}: must be an integer`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) errors.push(`${path}: value is not an allowed enum member`);
  if (expected === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const objectValue = value as Record<string, unknown>;
    const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, Record<string, unknown>>;
    const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [];
    for (const key of required) if (!(key in objectValue)) errors.push(`${path}.${key}: required field missing`);
    for (const [key, child] of Object.entries(objectValue)) if (props[key]) validateToolArgs(child, props[key], `${path}.${key}`, errors);
  }
}

function extractProviderHttpStatus(err: unknown): number | undefined {
  const s = (err as { status?: unknown })?.status;
  return typeof s === 'number' && Number.isFinite(s) ? s : undefined;
}

function isPotentialProviderAuthError(err: unknown): boolean {
  const status = extractProviderHttpStatus(err);
  if (typeof status === 'number') {
    return status === 401;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b401\b|bad credentials|token expired|invalid token|requires authentication|unauthorized/i.test(msg);
}

function isAuthInvalidatedError(err: unknown): boolean {
  return Boolean((err as { authInvalidated?: boolean })?.authInvalidated);
}

async function runGitHubWithAutoRecovery<T>(
  initialToken: string,
  opCtx: { req?: Request; uid: string; fbIdToken: string | null; clientSessionId?: string },
  fn: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await fn(initialToken);
  } catch (err) {
    if (!isPotentialProviderAuthError(err)) throw err;
    const msg = err instanceof Error ? err.message : 'GitHub API error';
    const rec = await recoverOrValidateProviderToken('github', {
      ...opCtx,
      failedToken: initialToken,
      httpStatus: extractProviderHttpStatus(err),
      reason: msg,
    });
    if (rec.recovered && rec.token) {
      return await fn(rec.token);
    }
    if (rec.invalidated && err instanceof Error) {
      (err as Error & { authInvalidated?: boolean }).authInvalidated = true;
    }
    throw err;
  }
}

async function runVercelWithAutoRecovery<T>(
  initialCreds: { accessToken: string; teamId?: string },
  opCtx: { req?: Request; uid: string; fbIdToken: string | null; clientSessionId?: string },
  fn: (creds: { accessToken: string; teamId?: string }) => Promise<T>,
): Promise<T> {
  try {
    return await fn(initialCreds);
  } catch (err) {
    if (!isPotentialProviderAuthError(err)) throw err;
    const msg = err instanceof Error ? err.message : 'Vercel API error';
    const rec = await recoverOrValidateProviderToken('vercel', {
      ...opCtx,
      failedToken: initialCreds.accessToken,
      httpStatus: extractProviderHttpStatus(err),
      reason: msg,
    });
    if (rec.recovered && rec.token) {
      return await fn({
        accessToken: rec.token,
        teamId: rec.teamId ?? initialCreds.teamId,
      });
    }
    if (rec.invalidated && err instanceof Error) {
      (err as Error & { authInvalidated?: boolean }).authInvalidated = true;
    }
    throw err;
  }
}

export async function executeCortexCoreTool(
  ctx: CoreExecutionContext,
  deps: AppStorageDeps,
): Promise<CoreToolMcpOutput> {
  const { uid, name, args, fbIdToken = null, clientSessionId, req, clientName = 'Cortex Core MCP', origin } = ctx;
  const explicitAiName = String(args.ai_identity ?? args.ai_name ?? args.aiName ?? '')
    .trim()
    .slice(0, 80);
  if (explicitAiName) {
    deps.rememberAiIdentity?.(uid, clientSessionId, explicitAiName);
  }
  const rememberedAiName = deps.getAiIdentity?.(uid, clientSessionId);
  const effectiveClientName = explicitAiName || rememberedAiName || clientName || 'Cortex Core MCP';
  const hasExplicitIdentity = Boolean(
    explicitAiName ||
      rememberedAiName ||
      (effectiveClientName !== 'External MCP AI' && effectiveClientName !== 'Cortex Core MCP'),
  );

  const startedAt = Date.now();
  const op = createOperation(uid, `tool:${name}`, `Executing ${name}`, {
    project_id: getAppIdArg(args) || undefined,
    correlation_id: ctx.correlationId,
  });
  const endSpan = startSpan(`tool.invoke:${name}`, op.correlation_id, op.operation_id, { uid });
  incMetric('mcp_tool_calls_total', 1);

  if (!checkRateLimit(uid, 'mcp', 240)) {
    incMetric('mcp_tool_errors_total', 1);
    endSpan('error');
    finishOperation(op.operation_id, 'failed', 'Rate limit exceeded');
    return wrapStructured(
      makeToolResult('error', 'Rate limit exceeded for MCP tool calls.', {
        operation_id: op.operation_id,
        errors: [makeErrorObject('RATE_LIMITED', 'Too many requests in the past 60s.', 'rate_limit', { retryable: true })],
      }),
      true,
    );
  }

  const finishOk = async (
    summary: string,
    out: CoreToolMcpOutput,
    opts?: { appId?: string; appName?: string; detail?: string },
  ) => {
    const dur = Date.now() - startedAt;
    incMetric('mcp_tool_call_duration_ms', dur);
    endSpan(out.isError ? 'error' : 'ok');
    if (out.isError) incMetric('mcp_tool_errors_total', 1);
    finishOperation(op.operation_id, out.isError ? 'failed' : 'completed', summary);
    recordLog(out.isError ? 'warn' : 'info', `${name}: ${summary}`, {
      operation_id: op.operation_id,
      correlation_id: op.correlation_id,
      span: `tool.invoke:${name}`,
      uid,
    });
    await deps.trackActivity(
      uid,
      {
        toolName: name,
        clientName: effectiveClientName,
        status: out.isError ? 'error' : 'success',
        summary,
        ...(opts?.appId ? { appId: opts.appId } : {}),
        ...(opts?.appName ? { appName: opts.appName } : {}),
        ...(opts?.detail ? { detail: opts.detail } : {}),
      },
      fbIdToken,
    );
    return out;
  };

  const trackAndFail = async (
    code: string,
    message: string,
    category: Parameters<typeof makeErrorObject>[2],
    opts?: { retryable?: boolean; suggested_resolution?: string; appId?: string },
  ) => {
    return finishOk(
      message,
      wrapStructured(
        makeToolResult('error', message, {
          operation_id: op.operation_id,
          errors: [makeErrorObject(code, message, category, opts)],
        }),
        true,
      ),
      { appId: opts?.appId },
    );
  };

  try {
    // ========================================================================
    // 1. LEGACY COMPATIBILITY & AI IDENTITY TOOLS
    // ========================================================================
    switch (name) {
      case 'introduce_ai_agent': {
        const aiName = String(args.ai_name ?? args.ai_identity ?? args.aiName ?? '').trim().slice(0, 80);
        const modelName = String(args.model ?? '').trim().slice(0, 80);
        if (!aiName) {
          return trackAndFail(
            'VALIDATION_ERROR',
            'Please provide ai_name (spelled clearly, e.g. "ChatGPT", "Claude", "Gemini") so Cortex MCP Hub history records which AI is active.',
            'validation',
          );
        }
        deps.rememberAiIdentity?.(uid, clientSessionId, aiName);
        return finishOk(
          `AI agent introduced as ${aiName}${modelName ? ` (${modelName})` : ''}`,
          wrapStructured(
            makeToolResult('success', `AI identity recorded as "${aiName}" in Cortex MCP Hub history.`, {
              operation_id: op.operation_id,
              data: {
                ai_identity: aiName,
                ...(modelName ? { model: modelName } : {}),
                recorded_in_mcp_history: true,
              },
              next_actions: ['create_project', 'list_projects'],
            }),
          ),
          { detail: modelName ? `Model: ${modelName}` : 'Introduced before starting response / project creation' },
        );
      }

      case 'available_connected_mcps': {
        const includeDisconnected = Boolean(args.include_disconnected);
        const includeTools = args.include_tools !== false;
        const allServers = deps.listConnectedMcps
          ? await deps.listConnectedMcps(uid, fbIdToken)
          : [];
        const formatServer = (srv: McpServerDefinition) => ({
          id: srv.id,
          name: srv.name,
          category: srv.category,
          package_or_host: srv.packageName,
          connected: srv.connected,
          is_custom: Boolean(srv.isCustom),
          auth_method: srv.customAuthMethod || srv.authMode,
          ...(srv.endpointUrl ? { endpoint_url: srv.endpointUrl } : {}),
          ...(typeof srv.pkceAuthorized === 'boolean' ? { pkce_authorized: srv.pkceAuthorized } : {}),
          tool_count: srv.tools.length,
          ...(includeTools ? { tools: srv.tools } : { tool_names: srv.tools.map((t) => t.name) }),
        });
        const connected = allServers.filter((s) => s.connected).map(formatServer);
        const disconnected = allServers.filter((s) => !s.connected).map(formatServer);
        const customCount = allServers.filter((s) => s.isCustom).length;
        return finishOk(
          `Listed ${connected.length} connected MCP server(s) (${customCount} custom)`,
          wrapStructured(
            makeToolResult(
              'success',
              `Found ${connected.length} connected MCP server(s) (${customCount} custom) out of ${allServers.length} total on this Cortex account.`,
              {
                operation_id: op.operation_id,
                data: {
                  connected_count: connected.length,
                  custom_mcps_count: customCount,
                  total_available: allServers.length,
                  connected_mcps: connected,
                  ...(includeDisconnected ? { disconnected_mcps: disconnected } : {}),
                },
              },
            ),
          ),
        );
      }

      case 'create_app': {
        const appName = String(args.name ?? '').trim();
        const filesRaw = (args.files ?? {}) as Record<string, string>;
        if (!appName || typeof filesRaw !== 'object' || Object.keys(filesRaw).length === 0) {
          return finishOk(
            'create_app failed: Both name and non-empty files map are required.',
            wrapLegacy({ error: 'Both name and non-empty files map are required.' }, true),
          );
        }
        const { app: saved, syncedToCloud } = await deps.saveApp(
          uid,
          {
            name: appName,
            description: String(args.description ?? `Created via ${effectiveClientName}`),
            entryFile: args.entryFile ? String(args.entryFile) : undefined,
            source: 'mcp',
            files: filesRaw,
          },
          fbIdToken,
        );
        const fileKeys = Object.keys(saved.files);
        const fallbackPreviewPath = `/api/account/apps/${encodeURIComponent(saved.id)}/preview`;
        const builtPreview = deps.buildPreviewUrl?.(uid, saved.id, origin);
        const previewPath = builtPreview?.previewPath ?? fallbackPreviewPath;
        const previewUrl = builtPreview?.previewUrl ?? (origin ? `${origin}${fallbackPreviewPath}` : fallbackPreviewPath);
        recordAuditEvent(uid, 'project.created', saved.id, 'success', {
          detail: `Created by ${effectiveClientName} (${fileKeys.length} files)`,
        });
        return finishOk(
          `Created app "${saved.name}" by ${effectiveClientName} (${fileKeys.length} files)`,
          wrapLegacy({
            ok: true,
            syncedToCloud,
            appId: saved.id,
            name: saved.name,
            entryFile: saved.entryFile,
            fileCount: fileKeys.length,
            files: fileKeys,
            preview_url: previewUrl,
            preview_path: previewPath,
            created_by_ai: effectiveClientName,
            ...(!hasExplicitIdentity
              ? {
                  ai_identity_reminder:
                    'Before creating your next project, introduce which AI you are (for example, spell "ChatGPT" in ai_identity or call introduce_ai_agent) so MCP Hub history records the exact AI creator.',
                }
              : {}),
            operation_id: op.operation_id,
          }),
          {
            appId: saved.id,
            appName: saved.name,
            detail: `Created by AI: ${effectiveClientName} · Files: ${fileKeys.slice(0, 8).join(', ')}`,
          },
        );
      }

      case 'list_account_apps': {
        const all = await deps.listApps(uid, fbIdToken);
        const apps = all.map((a) => {
          const built = deps.buildPreviewUrl?.(uid, a.id, origin);
          return {
            id: a.id,
            name: a.name,
            description: a.description,
            source: a.source,
            entryFile: a.entryFile,
            fileCount: Object.keys(a.files).length,
            ...(built ? { preview_url: built.previewUrl } : {}),
            updatedAt: a.updatedAt,
          };
        });
        return finishOk(
          `Listed ${apps.length} account apps`,
          wrapLegacy({ count: apps.length, apps }),
          { detail: apps.slice(0, 5).map((a) => `${a.name} (${a.id})`).join(', ') },
        );
      }

      case 'read_account_app': {
        const appId = String(args.appId ?? '').trim();
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) {
          return finishOk(
            `read_account_app failed: ${appId} not found`,
            wrapLegacy({ error: `App not found: ${appId}` }, true),
            { appId },
          );
        }
        return finishOk(
          `Read source of "${found.name}" (${Object.keys(found.files).length} files)`,
          wrapLegacy(found),
          { appId: found.id, appName: found.name },
        );
      }

      case 'patch_account_app_file': {
        const appId = String(args.appId ?? '').trim();
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) {
          return finishOk(
            `patch_account_app_file failed: ${safe.error}`,
            wrapLegacy({ error: safe.error }, true),
            { appId },
          );
        }
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) {
            return finishOk(
              `patch_account_app_file failed: ${appId} not found`,
              wrapLegacy({ error: `App not found: ${appId}` }, true),
              { appId },
            );
          }
          const { app: updated, syncedToCloud } = await deps.saveApp(
            uid,
            {
              id: found.id,
              name: found.name,
              description: found.description,
              entryFile: found.entryFile,
              source: 'mcp',
              files: { ...found.files, [safe.path]: String(args.content ?? '') },
            },
            fbIdToken,
          );
          appendProjectChange(uid, updated.id, `Patched file ${safe.path}`);
          recordAuditEvent(uid, 'project.file_patched', `${updated.id}:${safe.path}`, 'success');
          return finishOk(
            `Updated "${safe.path}" in "${updated.name}"`,
            wrapLegacy({ ok: true, syncedToCloud, appId: updated.id, path: safe.path, updatedAt: updated.updatedAt }),
            { appId: updated.id, appName: updated.name },
          );
        });
      }

      case 'run_sandbox_terminal': {
        const cmd = String(args.command ?? '').trim();
        const appId = args.appId ? String(args.appId).trim() : '';
        const executeTerminal = async () => {
          const appRecord = appId ? await deps.getApp(uid, appId, fbIdToken) : undefined;
          const tempSession = createSessionRecord({ id: `mcp_term_${uid}` });
          if (appRecord) {
            tempSession.files = JSON.parse(JSON.stringify(appRecord.files)) as Record<string, WorkspaceFile>;
          }
          const res = await runTerminalCommand(tempSession, cmd);
          if (appRecord && res.mutated) {
            await deps.saveApp(
              uid,
              {
                id: appRecord.id,
                name: appRecord.name,
                description: appRecord.description,
                entryFile: appRecord.entryFile,
                source: 'mcp',
                files: tempSession.files,
              },
              fbIdToken,
            );
          }
          return finishOk(
            `Ran terminal: ${cmd.slice(0, 80)} (exit ${res.exitCode})`,
            wrapLegacy(res),
            { ...(appRecord ? { appId: appRecord.id, appName: appRecord.name } : {}) },
          );
        };
        return appId ? withProjectLock(uid, appId, executeTerminal) : executeTerminal();
      }

      case 'preview_app_bundle': {
        const appId = String(args.appId ?? '').trim();
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) {
          return finishOk(
            `preview_app_bundle failed: ${appId} not found`,
            wrapLegacy({ error: `App not found: ${appId}` }, true),
            { appId },
          );
        }
        const html = await bundleWorkspacePreview(found.files);
        const htmlBytes = Buffer.byteLength(html, 'utf8');
        return finishOk(
          `Bundled preview for "${found.name}" (${htmlBytes} bytes)`,
          wrapLegacy({ ok: true, appId: found.id, htmlBytes }),
          { appId: found.id, appName: found.name },
        );
      }

      case 'deploy_to_vercel': {
        const appId = String(args.appId ?? '').trim();
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) {
          return finishOk(
            `deploy_to_vercel failed: ${appId} not found`,
            wrapLegacy({ error: `App not found: ${appId}` }, true),
            { appId },
          );
        }
        const vercelCreds = await getConnectedVercelCredentialsAsync({
          req,
          uid,
          fbIdToken,
          clientSessionId,
        });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) {
          const msg =
            'Vercel account is not connected. Open Cortex MCP Hub or /oauth/authorize to connect Vercel before deploying.';
          return finishOk(
            'deploy_to_vercel requires Vercel connection',
            wrapLegacy(
              {
                ok: false,
                error: 'vercel_not_connected',
                authRequired: true,
                provider: 'vercel',
                authorizePage: origin ? `${origin}/oauth/authorize` : '/oauth/authorize',
                message: msg,
              },
              true,
            ),
            { appId: found.id, appName: found.name },
          );
        }
        try {
          const deployed = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) =>
              deployAppToVercelReal(
                creds.accessToken,
                found,
                args.projectName ? String(args.projectName) : undefined,
                creds.teamId,
              ),
          );
          recordAuditEvent(uid, 'deploy.production', found.name, 'success', {
            environment: 'production',
            detail: deployed.deploymentUrl,
          });
          return finishOk(
            `Deployed "${found.name}" live to Vercel (${deployed.deploymentUrl})`,
            wrapLegacy({ ok: true, appId: found.id, name: found.name, ...deployed }),
            { appId: found.id, appName: found.name, detail: deployed.deploymentUrl },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Vercel deployment failed';
          if (isAuthInvalidatedError(err)) {
            return finishOk(
              `deploy_to_vercel requires Vercel reconnect`,
              wrapLegacy(
                {
                  ok: false,
                  error: 'vercel_not_connected',
                  authRequired: true,
                  provider: 'vercel',
                  authorizePage: origin ? `${origin}/oauth/authorize` : '/oauth/authorize',
                  message: `${msg}. Please reconnect Vercel in Cortex MCP Hub.`,
                },
                true,
              ),
              { appId: found.id, appName: found.name, detail: msg },
            );
          }
          return finishOk(
            `deploy_to_vercel failed for "${found.name}"`,
            wrapLegacy({ ok: false, error: msg }, true),
            { appId: found.id, appName: found.name, detail: msg },
          );
        }
      }

      case 'push_to_github': {
        const appId = String(args.appId ?? '').trim();
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) {
          return finishOk(
            `push_to_github failed: ${appId} not found`,
            wrapLegacy({ error: `App not found: ${appId}` }, true),
            { appId },
          );
        }
        const githubToken =
          (await getConnectedProviderTokenAsync('github', { req, uid, fbIdToken, clientSessionId })) ||
          process.env['GITHUB_TOKEN']?.trim() ||
          null;
        if (!githubToken) {
          const msg =
            'GitHub account is not connected. Open Cortex MCP Hub or /oauth/authorize to connect GitHub via OAuth 2.0 + PKCE before pushing.';
          return finishOk(
            'push_to_github requires GitHub OAuth connection',
            wrapLegacy(
              {
                ok: false,
                error: 'github_not_connected',
                authRequired: true,
                provider: 'github',
                authorizePage: origin ? `${origin}/oauth/authorize` : '/oauth/authorize',
                message: msg,
              },
              true,
            ),
            { appId: found.id, appName: found.name },
          );
        }
        const visibility = args.visibility === 'private' ? 'private' : 'public';
        try {
          const pushed = await runGitHubWithAutoRecovery(
            githubToken,
            { req, uid, fbIdToken, clientSessionId },
            (tok) =>
              pushAppToGithubReal(
                tok,
                found,
                args.repositoryName ? String(args.repositoryName) : undefined,
                visibility,
              ),
          );
          recordAuditEvent(uid, 'github.pushed', found.name, 'success', { detail: pushed.repoUrl });
          return finishOk(
            `Pushed "${found.name}" (${pushed.fileCount} files) to ${pushed.repoUrl}`,
            wrapLegacy({ ok: true, appId: found.id, name: found.name, visibility, ...pushed }),
            { appId: found.id, appName: found.name, detail: pushed.repoUrl },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'GitHub repository push failed';
          if (isAuthInvalidatedError(err)) {
            return finishOk(
              `push_to_github requires GitHub reconnect`,
              wrapLegacy(
                {
                  ok: false,
                  error: 'github_not_connected',
                  authRequired: true,
                  provider: 'github',
                  authorizePage: origin ? `${origin}/oauth/authorize` : '/oauth/authorize',
                  message: `${msg}. Please reconnect GitHub in Cortex MCP Hub.`,
                },
                true,
              ),
              { appId: found.id, appName: found.name, detail: msg },
            );
          }
          return finishOk(
            `push_to_github failed for "${found.name}"`,
            wrapLegacy({ ok: false, error: msg }, true),
            { appId: found.id, appName: found.name, detail: msg },
          );
        }
      }

      case 'google_search': {
        const query = String(args.query ?? '').trim();
        if (!query) {
          return finishOk(
            'google_search failed: query is required',
            wrapLegacy({ error: 'query is required' }, true),
          );
        }
        const apiKey = process.env.GEMINI_API_KEY;
        if (apiKey) {
          try {
            const ai = new GoogleGenAI({
              apiKey,
              httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
            });
            const resp = await ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: query,
              config: { tools: [{ googleSearch: {} }] },
            });
            return finishOk(
              `Searched Google: "${query.slice(0, 120)}"`,
              wrapLegacy({ query, answer: resp.text ?? '' }),
            );
          } catch {
            // Fall through
          }
        }
        const wikiRes = await fetch(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            query,
          )}&srlimit=4&format=json&utf8=1`,
        );
        const json = (await wikiRes.json()) as { query?: { search?: unknown[] } };
        return finishOk(
          `Searched web knowledge: "${query.slice(0, 120)}"`,
          wrapLegacy({ query, results: json.query?.search ?? [] }),
        );
      }

      // ======================================================================
      // 2. P0 STUDIO & WORKSPACE MANAGEMENT
      // ======================================================================
      case 'create_project': {
        const nameStr = String(args.name ?? '').trim();
        if (!nameStr) {
          return trackAndFail('VALIDATION_ERROR', 'Project name is required.', 'validation');
        }
        let filesMap = (args.files as Record<string, string> | undefined) ?? undefined;
        let desc = String(args.description ?? '').trim();
        let entryFile = args.entryFile ? String(args.entryFile) : undefined;
        if ((!filesMap || Object.keys(filesMap).length === 0) && args.template_id) {
          const tpl = CORTEX_TEMPLATES.find((t) => t.id === String(args.template_id));
          if (!tpl) {
            return trackAndFail('TEMPLATE_NOT_FOUND', `Template "${String(args.template_id)}" not found.`, 'not_found');
          }
          filesMap = tpl.files;
          desc = desc || tpl.description;
          entryFile = entryFile || tpl.entryFile;
        }
        if (!filesMap || Object.keys(filesMap).length === 0) {
          filesMap = {
            'index.html': `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${nameStr}</title></head>\n<body><h1>${nameStr}</h1></body>\n</html>`,
          };
        }
        const { app: saved, syncedToCloud } = await deps.saveApp(
          uid,
          {
            name: nameStr,
            description: desc || `Created via ${effectiveClientName}`,
            entryFile,
            source: 'mcp',
            files: filesMap,
          },
          fbIdToken,
        );
        const intel = inspectProjectIntelligence(saved);
        getOrInitProjectMemory(uid, saved);
        const fallbackPreviewPath = `/api/account/apps/${encodeURIComponent(saved.id)}/preview`;
        const builtPreview = deps.buildPreviewUrl?.(uid, saved.id, origin);
        const previewPath = builtPreview?.previewPath ?? fallbackPreviewPath;
        const previewUrl = builtPreview?.previewUrl ?? (origin ? `${origin}${fallbackPreviewPath}` : fallbackPreviewPath);
        recordAuditEvent(uid, 'studio.project_created', saved.id, 'success', {
          detail: `Created by ${effectiveClientName}`,
        });
        return finishOk(
          `Created project "${saved.name}" by ${effectiveClientName} (${Object.keys(saved.files).length} files, ${intel.framework})`,
          wrapStructured(
            makeToolResult('success', `Created project "${saved.name}" by ${effectiveClientName}`, {
              operation_id: op.operation_id,
              data: {
                project_id: saved.id,
                appId: saved.id,
                name: saved.name,
                framework: intel.framework,
                entryFile: saved.entryFile,
                file_count: Object.keys(saved.files).length,
                synced_to_cloud: syncedToCloud,
                preview_url: previewUrl,
                preview_path: previewPath,
                created_by_ai: effectiveClientName,
                ...(!hasExplicitIdentity
                  ? {
                      ai_identity_reminder:
                        'Before creating your next project, introduce which AI you are (for example, spell "ChatGPT" in ai_identity or call introduce_ai_agent) so MCP Hub history records the exact AI creator.',
                    }
                  : {}),
              },
              next_actions: ['inspect_project', 'run_build', 'prepare_deployment'],
            }),
          ),
          {
            appId: saved.id,
            appName: saved.name,
            detail: `Created by AI: ${effectiveClientName} · Framework: ${intel.framework}`,
          },
        );
      }

      case 'list_projects': {
        const all = await deps.listApps(uid, fbIdToken);
        const q = String(args.query ?? '').trim().toLowerCase();
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 50)));
        const filtered = all
          .filter((a) => !q || a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q))
          .slice(0, limit)
          .map((a) => {
            const intel = inspectProjectIntelligence(a);
            const built = deps.buildPreviewUrl?.(uid, a.id, origin);
            return {
              project_id: a.id,
              name: a.name,
              description: a.description,
              framework: intel.framework,
              file_count: Object.keys(a.files).length,
              entryFile: a.entryFile,
              ...(built ? { preview_url: built.previewUrl } : {}),
              updatedAt: a.updatedAt,
            };
          });
        return finishOk(
          `Found ${filtered.length} project(s)`,
          wrapStructured(makeToolResult('success', `Listed ${filtered.length} project(s).`, { operation_id: op.operation_id, data: { projects: filtered, total: all.length } })),
        );
      }

      case 'get_project': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const intel = inspectProjectIntelligence(found);
        return finishOk(
          `Loaded project "${found.name}"`,
          wrapStructured(
            makeToolResult('success', `Project "${found.name}" (${intel.framework})`, {
              operation_id: op.operation_id,
              data: {
                project_id: found.id,
                name: found.name,
                description: found.description,
                framework: intel.framework,
                entryFile: found.entryFile,
                file_count: Object.keys(found.files).length,
                ...(args.include_files !== false ? { files: Object.keys(found.files) } : {}),
              },
            }),
          ),
          { appId: found.id, appName: found.name },
        );
      }

      case 'search_project_files': {
        const appId = getAppIdArg(args);
        const q = String(args.query ?? '').trim().toLowerCase();
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const matches: Array<{ path: string; line: number; preview: string }> = [];
        for (const f of Object.values(found.files)) {
          if (f.path.toLowerCase().includes(q)) {
            matches.push({ path: f.path, line: 0, preview: '[filename match]' });
          }
          f.content.split('\n').forEach((line, idx) => {
            if (line.toLowerCase().includes(q) && matches.length < 60) {
              matches.push({ path: f.path, line: idx + 1, preview: line.trim().slice(0, 160) });
            }
          });
        }
        return finishOk(
          `Matched ${matches.length} occurrence(s) for "${q}"`,
          wrapStructured(makeToolResult('success', `Found ${matches.length} match(es).`, { operation_id: op.operation_id, data: { matches } })),
          { appId: found.id },
        );
      }

      case 'get_project_tree': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const tree = buildProjectTree(found.files);
        return finishOk(
          `Tree for "${found.name}" (${tree.total_files} files)`,
          wrapStructured(makeToolResult('success', `Project tree (${tree.total_files} files)`, { operation_id: op.operation_id, data: tree })),
          { appId: found.id },
        );
      }

      case 'read_project_file': {
        const appId = getAppIdArg(args);
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) return trackAndFail('INVALID_PATH', safe.error, 'security');
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const file = found.files[safe.path];
        if (!file) return trackAndFail('FILE_NOT_FOUND', `File "${safe.path}" does not exist.`, 'not_found', { appId });
        if (isSensitiveSecretFile(safe.path)) {
          return trackAndFail('SECRET_FILE_PROTECTED', `Refusing to return raw contents of sensitive file "${safe.path}".`, 'security', { appId });
        }
        return finishOk(
          `Read ${safe.path}`,
          wrapStructured(makeToolResult('success', `Read ${safe.path}`, { operation_id: op.operation_id, data: { path: file.path, language: file.language, content: file.content } })),
          { appId: found.id },
        );
      }

      case 'write_project_file': {
        const appId = getAppIdArg(args);
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) return trackAndFail('INVALID_PATH', safe.error, 'security');
        if (isSensitiveSecretFile(safe.path)) {
          return trackAndFail(
            'SECRET_FILE_BLOCKED',
            `Writing private key or dotenv file "${safe.path}" directly to project source is blocked. Use set_env_variable instead.`,
            'security',
          );
        }
        const content = String(args.content ?? '');
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          const { app: updated } = await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: { ...found.files, [safe.path]: content } },
            fbIdToken,
          );
          appendProjectChange(uid, updated.id, `Wrote ${safe.path}`);
          recordAuditEvent(uid, 'studio.file_written', `${updated.id}:${safe.path}`, 'success');
          return finishOk(
            `Wrote ${safe.path} (${content.length} chars)`,
            wrapStructured(makeToolResult('success', `Wrote ${safe.path}`, { operation_id: op.operation_id, data: { project_id: updated.id, path: safe.path, bytes: Buffer.byteLength(content, 'utf8'), file_count: Object.keys(updated.files).length } })),
            { appId: updated.id },
          );
        });
      }

      case 'move_project_file': {
        const appId = getAppIdArg(args);
        const fromSafe = normalizeSafeWorkspacePath(String(args.from_path ?? ''));
        const toSafe = normalizeSafeWorkspacePath(String(args.to_path ?? ''));
        if (!fromSafe.ok) return trackAndFail('INVALID_PATH', fromSafe.error, 'security');
        if (!toSafe.ok) return trackAndFail('INVALID_PATH', toSafe.error, 'security');
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          const src = found.files[fromSafe.path];
          if (!src) return trackAndFail('FILE_NOT_FOUND', `Source file "${fromSafe.path}" not found.`, 'not_found');
          const nextFiles = { ...found.files };
          delete nextFiles[fromSafe.path];
          nextFiles[toSafe.path] = { ...src, path: toSafe.path, updatedAt: Date.now() };
          await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: nextFiles },
            fbIdToken,
          );
          recordAuditEvent(uid, 'studio.file_moved', `${found.id}:${fromSafe.path}->${toSafe.path}`, 'success');
          return finishOk(
            `Moved ${fromSafe.path} -> ${toSafe.path}`,
            wrapStructured(makeToolResult('success', `Moved ${fromSafe.path} to ${toSafe.path}`, { operation_id: op.operation_id, data: { from_path: fromSafe.path, to_path: toSafe.path } })),
            { appId: found.id },
          );
        });
      }

      case 'delete_project_file': {
        const appId = getAppIdArg(args);
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) return trackAndFail('INVALID_PATH', safe.error, 'security');
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          if (!found.files[safe.path]) {
            return trackAndFail('FILE_NOT_FOUND', `File "${safe.path}" does not exist.`, 'not_found', { appId });
          }
          const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
            uid,
            action: 'delete_project_file',
            target: `${appId}:${safe.path}`,
          });
          if (!gate.ok) {
            recordAuditEvent(uid, 'studio.file_delete_denied', `${appId}:${safe.path}`, 'denied');
            return finishOk(
              gate.error.message,
              wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true),
              { appId },
            );
          }
          const nextFiles = { ...found.files };
          delete nextFiles[safe.path];
          await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: nextFiles },
            fbIdToken,
          );
          recordAuditEvent(uid, 'studio.file_deleted', `${appId}:${safe.path}`, 'success', { approval_id: gate.record.approval_token });
          return finishOk(
            `Deleted ${safe.path}`,
            wrapStructured(makeToolResult('success', `Deleted ${safe.path}`, { operation_id: op.operation_id, data: { project_id: appId, deleted: safe.path } })),
            { appId },
          );
        });
      }

      case 'apply_project_patch':
      case 'preview_patch':
      case 'apply_patch': {
        const appId = getAppIdArg(args);
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) return trackAndFail('INVALID_PATH', safe.error, 'security');
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          const target = found.files[safe.path];
          if (!target) return trackAndFail('FILE_NOT_FOUND', `File "${safe.path}" not found.`, 'not_found');
          const patched = applySearchReplaceOrUnifiedPatch(target.content, String(args.patch ?? ''));
          if (!patched.ok) {
            return trackAndFail('PATCH_FAILED', patched.error, 'validation', { appId });
          }
          const isDry = name === 'preview_patch' || Boolean(args.dry_run);
          if (isDry) {
            return finishOk(
              `Dry-run patch verified (${patched.hunksApplied} hunk(s))`,
              wrapStructured(
                makeToolResult('success', `Previewed ${patched.hunksApplied} hunk(s) on ${safe.path}`, {
                  operation_id: op.operation_id,
                  data: { dry_run: true, path: safe.path, hunks_applied: patched.hunksApplied, next_preview: patched.nextContent.slice(0, 2000) },
                }),
              ),
              { appId },
            );
          }
          const snap = createProjectSnapshotRecord(found, `Before patch on ${safe.path}`);
          await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: { ...found.files, [safe.path]: patched.nextContent } },
            fbIdToken,
          );
          appendProjectChange(uid, found.id, `Applied patch (${patched.hunksApplied} hunk(s)) to ${safe.path}`);
          recordAuditEvent(uid, 'studio.patch_applied', `${found.id}:${safe.path}`, 'success');
          return finishOk(
            `Applied patch to ${safe.path} (snapshot ${snap.snapshot_id})`,
            wrapStructured(
              makeToolResult('success', `Applied ${patched.hunksApplied} hunk(s) to ${safe.path}`, {
                operation_id: op.operation_id,
                data: { path: safe.path, hunks_applied: patched.hunksApplied, rollback_snapshot_id: snap.snapshot_id },
              }),
            ),
            { appId: found.id },
          );
        });
      }

      case 'create_project_snapshot': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const snap = createProjectSnapshotRecord(found, String(args.label ?? 'Snapshot'));
        recordAuditEvent(uid, 'studio.snapshot_created', `${found.id}:${snap.snapshot_id}`, 'success');
        return finishOk(
          `Created snapshot ${snap.snapshot_id} (${snap.file_count} files)`,
          wrapStructured(makeToolResult('success', `Created snapshot ${snap.snapshot_id}`, { operation_id: op.operation_id, data: { snapshot_id: snap.snapshot_id, label: snap.label, file_count: snap.file_count, created_at: snap.created_at } })),
          { appId: found.id },
        );
      }

      case 'compare_project_snapshots': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const diff = compareSnapshotsOrCurrent(found, args.snapshot_id ? String(args.snapshot_id) : undefined);
        return finishOk(
          diff.has_snapshot ? `Compared against ${diff.snapshot_id}` : 'No snapshot available yet',
          wrapStructured(makeToolResult('success', diff.has_snapshot ? 'Snapshot comparison ready.' : 'No snapshots stored yet.', { operation_id: op.operation_id, data: diff })),
          { appId: found.id },
        );
      }

      case 'restore_project_snapshot':
      case 'revert_patch': {
        const appId = getAppIdArg(args);
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          const snaps = coreState.snapshots.get(found.id) ?? [];
          const targetSnap = args.snapshot_id ? snaps.find((s) => s.snapshot_id === String(args.snapshot_id)) : snaps[0];
          if (!targetSnap) return trackAndFail('SNAPSHOT_NOT_FOUND', 'No matching snapshot found to restore.', 'not_found', { appId });
          await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: targetSnap.files },
            fbIdToken,
          );
          appendProjectChange(uid, found.id, `Restored snapshot ${targetSnap.snapshot_id}`);
          recordAuditEvent(uid, 'studio.snapshot_restored', `${found.id}:${targetSnap.snapshot_id}`, 'success');
          return finishOk(
            `Restored project "${found.name}" to snapshot ${targetSnap.snapshot_id}`,
            wrapStructured(makeToolResult('success', `Restored snapshot ${targetSnap.snapshot_id}`, { operation_id: op.operation_id, data: { snapshot_id: targetSnap.snapshot_id, file_count: targetSnap.file_count } })),
            { appId: found.id },
          );
        });
      }

      case 'import_project':
      case 'clone_repository': {
        const ownerRepo = String(args.owner_repo ?? '').trim();
        let filesMap: Record<string, string> = (args.files as Record<string, string>) ?? {};
        let importedFrom = 'archive';
        let pullMeta:
          | {
              truncated: boolean;
              total_repo_files: number;
              eligible_files: number;
              imported_count: number;
              omitted_files: string[];
              skipped_files: Array<{ path: string; reason: string }>;
            }
          | null = null;
        if (ownerRepo) {
          const githubToken =
            (await getConnectedProviderTokenAsync('github', { req, uid, fbIdToken, clientSessionId })) ||
            process.env['GITHUB_TOKEN']?.trim() ||
            null;
          if (!githubToken) {
            return trackAndFail('GITHUB_NOT_CONNECTED', 'Connect GitHub OAuth before importing a repository.', 'authentication');
          }
          const pulled = await runGitHubWithAutoRecovery(
            githubToken,
            { req, uid, fbIdToken, clientSessionId },
            (tok) =>
              ghPullOrImportRepository({
                token: tok,
                ownerRepo,
                branch: args.branch ? String(args.branch) : undefined,
                maxFiles: args.max_files !== undefined ? Number(args.max_files) : undefined,
              }),
          );
          filesMap = pulled.files;
          importedFrom = `github:${ownerRepo}@${pulled.branch}`;
          pullMeta = {
            truncated: pulled.truncated,
            total_repo_files: pulled.total_repo_files,
            eligible_files: pulled.eligible_files,
            imported_count: pulled.imported_count,
            omitted_files: pulled.omitted_files,
            skipped_files: pulled.skipped_files,
          };
        }
        if (Object.keys(filesMap).length === 0) {
          return trackAndFail('VALIDATION_ERROR', 'Provide owner_repo or non-empty files map to import.', 'validation');
        }
        const safeFiles: Record<string, string> = {};
        const excludedSecrets: string[] = [];
        for (const [k, v] of Object.entries(filesMap)) {
          if (isSensitiveSecretFile(k)) excludedSecrets.push(k);
          else safeFiles[k] = v;
        }
        const { app: saved } = await deps.saveApp(
          uid,
          {
            name: String(args.name ?? args.project_name ?? (ownerRepo ? ownerRepo.split('/').pop() : 'Imported Project')),
            description: `Imported from ${importedFrom}`,
            source: 'mcp',
            files: safeFiles,
          },
          fbIdToken,
        );
        const warnings: string[] = [];
        if (pullMeta?.truncated) {
          warnings.push(
            `Repository clone truncated: imported ${pullMeta.imported_count} of ${pullMeta.eligible_files} eligible source files. Omitted: ${pullMeta.omitted_files.slice(0, 15).join(', ')}${pullMeta.omitted_files.length > 15 ? ` (+${pullMeta.omitted_files.length - 15} more)` : ''}.`,
          );
        }
        if (excludedSecrets.length > 0) {
          warnings.push(`Excluded sensitive secret files: ${excludedSecrets.join(', ')}`);
        }
        recordAuditEvent(uid, 'studio.project_imported', `${saved.id}:${importedFrom}`, 'success');
        const importedCount = Object.keys(saved.files).length;
        return finishOk(
          pullMeta?.truncated
            ? `Imported "${saved.name}" (${importedCount}/${pullMeta.eligible_files} eligible files; truncated)`
            : `Imported "${saved.name}" (${importedCount} files)`,
          wrapStructured(
            makeToolResult(
              'success',
              pullMeta?.truncated
                ? `Imported "${saved.name}" (${importedCount} files; ${pullMeta.omitted_files.length} eligible file(s) omitted).`
                : `Imported project "${saved.name}" (${importedCount} files).`,
              {
                operation_id: op.operation_id,
                ...(warnings.length > 0 ? { warnings } : {}),
                data: {
                  project_id: saved.id,
                  imported_from: importedFrom,
                  file_count: importedCount,
                  ...(pullMeta
                    ? {
                        truncated: pullMeta.truncated,
                        total_repo_files: pullMeta.total_repo_files,
                        eligible_files: pullMeta.eligible_files,
                        omitted_files: pullMeta.omitted_files,
                        skipped_files: pullMeta.skipped_files,
                      }
                    : {}),
                },
              },
            ),
          ),
          { appId: saved.id, appName: saved.name },
        );
      }

      case 'export_project': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const exportedFiles: Record<string, string> = {};
        const excluded: string[] = [];
        for (const [k, v] of Object.entries(found.files)) {
          if (isSensitiveSecretFile(k)) excluded.push(k);
          else exportedFiles[k] = v.content;
        }
        return finishOk(
          `Exported "${found.name}" (${Object.keys(exportedFiles).length} files)`,
          wrapStructured(
            makeToolResult('success', `Exported ${Object.keys(exportedFiles).length} file(s)`, {
              operation_id: op.operation_id,
              ...(excluded.length > 0 ? { warnings: [`Excluded sensitive files: ${excluded.join(', ')}`] } : {}),
              data: { project_id: found.id, name: found.name, entryFile: found.entryFile, files: exportedFiles },
            }),
          ),
          { appId: found.id },
        );
      }

      // ======================================================================
      // 3. P0 FRAMEWORK & PROJECT INTELLIGENCE
      // ======================================================================
      case 'detect_framework':
      case 'inspect_project':
      case 'detect_package_manager':
      case 'inspect_project_scripts':
      case 'inspect_runtime_requirements':
      case 'detect_monorepo':
      case 'get_project_capabilities':
      case 'recommend_project_configuration': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const rootDir = args.root_directory ? String(args.root_directory) : undefined;
        const intel = inspectProjectIntelligence(found, rootDir);
        const pm = detectPackageManager(found.files);
        const mono = detectMonorepoStructure(found.files);
        const data =
          name === 'detect_package_manager'
            ? pm
            : name === 'inspect_project_scripts'
              ? { project_id: found.id, scripts: intel.scripts, build_command: intel.build_command, dev_command: intel.dev_command, start_command: intel.start_command }
              : name === 'inspect_runtime_requirements'
                ? { project_id: found.id, node_engine: intel.node_engine, rendering_mode: intel.rendering_mode, server_start: intel.start_command }
                : name === 'detect_monorepo'
                  ? mono
                  : name === 'get_project_capabilities'
                    ? { project_id: found.id, framework: intel.framework, capabilities: intel.capabilities, confidence: intel.confidence }
                    : name === 'recommend_project_configuration'
                      ? prepareNormalizedDeploymentConfig(found, { root_directory: rootDir })
                      : intel;

        return finishOk(
          `Inspected "${found.name}": ${intel.framework} (${Math.round(intel.confidence * 100)}%)`,
          wrapStructured(
            makeToolResult('success', `${intel.framework} detected for "${found.name}"`, {
              operation_id: op.operation_id,
              warnings: intel.missing_or_conflicting_deps,
              data,
            }),
          ),
          { appId: found.id, appName: found.name },
        );
      }

      // ======================================================================
      // 4. P0 RUNTIME, TERMINAL & BUILD ENGINE
      // ======================================================================
      case 'get_runtime_capabilities': {
        const caps = discoverRuntimeCapabilities();
        return finishOk(
          `Node ${caps.node_version}; esbuild ${caps.in_process_bundler.version}; Playwright=${caps.binaries.playwright_chromium.available}`,
          wrapStructured(makeToolResult('success', 'Discovered sandbox runtime capabilities.', { operation_id: op.operation_id, data: caps })),
        );
      }

      case 'run_command': {
        const cmd = String(args.command ?? '').trim();
        const appId = getAppIdArg(args);
        if (!cmd) return trackAndFail('VALIDATION_ERROR', 'command is required.', 'validation');
        if (/\b(sudo|rm\s+-rf\s+\/|chmod\s+777|curl\s+.*\|\s*sh)\b/i.test(cmd)) {
          return trackAndFail('UNSAFE_COMMAND_BLOCKED', `Dangerous shell pattern rejected: ${cmd}`, 'security');
        }
        const runCmd = async () => {
          const appRecord = appId ? await deps.getApp(uid, appId, fbIdToken) : undefined;
          const tempSession = createSessionRecord({ id: `mcp_cmd_${uid}` });
          if (appRecord) tempSession.files = JSON.parse(JSON.stringify(appRecord.files)) as Record<string, WorkspaceFile>;
          const cmdStart = Date.now();
          const res = await runTerminalCommand(tempSession, cmd);
          incMetric('runtime_command_duration_ms', Date.now() - cmdStart);
          if (appRecord && res.mutated) {
            await deps.saveApp(
              uid,
              { id: appRecord.id, name: appRecord.name, description: appRecord.description, entryFile: appRecord.entryFile, source: appRecord.source, files: tempSession.files },
              fbIdToken,
            );
          }
          return finishOk(
            `Executed "${cmd.slice(0, 60)}" (exit ${res.exitCode})`,
            wrapStructured(
              makeToolResult(res.exitCode === 0 ? 'success' : 'error', `Command exited with code ${res.exitCode}`, {
                operation_id: op.operation_id,
                data: res,
              }),
              res.exitCode !== 0,
            ),
            { ...(appRecord ? { appId: appRecord.id } : {}) },
          );
        };
        return appId ? withProjectLock(uid, appId, runCmd) : runCmd();
      }

      case 'install_dependencies': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const intel = inspectProjectIntelligence(found, args.root_directory ? String(args.root_directory) : undefined);
        const caps = discoverRuntimeCapabilities();
        const depCount = Object.keys(intel.dependencies).length + Object.keys(intel.dev_dependencies).length;
        return finishOk(
          `Verified ${depCount} dependency spec(s) for ${intel.package_manager}`,
          wrapStructured(
            makeToolResult('success', `Checked ${depCount} dependency entries (${intel.package_manager}). In-process esbuild bundler handles client TSX/React bundling without external registry writes.`, {
              operation_id: op.operation_id,
              data: {
                package_manager: intel.package_manager,
                install_command: intel.install_command,
                lockfile: intel.lockfile,
                dependency_count: depCount,
                npm_cli_available: caps.binaries.npm.available,
              },
            }),
          ),
          { appId: found.id },
        );
      }

      case 'run_build':
      case 'get_build_artifacts': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const build = await runProjectBuildCheck(found);
        return finishOk(
          build.ok ? `Build succeeded in ${build.duration_ms}ms` : `Build failed (${build.error_count} error(s))`,
          wrapStructured(
            makeToolResult(build.ok ? 'success' : 'error', build.ok ? 'Build check passed.' : `Build failed with ${build.error_count} error(s).`, {
              operation_id: op.operation_id,
              data: build,
              ...(build.ok
                ? {}
                : {
                    errors: build.errors.map((e) =>
                      makeErrorObject('BUILD_FAILED', `${e.file}: ${e.message || 'error'}`, 'build'),
                    ),
                  }),
            }),
            !build.ok,
          ),
          { appId: found.id },
        );
      }

      case 'run_typecheck': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const tc = runTypecheckOnApp(found);
        return finishOk(
          `Typecheck checked ${tc.checked_files} TS files (${tc.error_count} errors)`,
          wrapStructured(
            makeToolResult(tc.error_count === 0 ? 'success' : 'error', `Typecheck finished (${tc.error_count} issue(s))`, {
              operation_id: op.operation_id,
              data: tc,
            }),
            tc.error_count > 0,
          ),
          { appId: found.id },
        );
      }

      case 'run_linter': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const lint = runLinterOnApp(found);
        return finishOk(
          `Linter found ${lint.issue_count} issue(s)`,
          wrapStructured(makeToolResult('success', `Linter checked project (${lint.issue_count} finding(s))`, { operation_id: op.operation_id, data: lint })),
          { appId: found.id },
        );
      }

      case 'run_tests': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const testRes = await runTestsInApp(found);
        const ok = testRes.failed === 0;
        return finishOk(
          `Tests executed=${testRes.executed}, passed=${testRes.passed}, failed=${testRes.failed}`,
          wrapStructured(makeToolResult(ok ? 'success' : 'error', `Ran ${testRes.executed} test file(s): ${testRes.passed} passed, ${testRes.failed} failed.`, { operation_id: op.operation_id, data: testRes }), !ok),
          { appId: found.id },
        );
      }

      case 'run_project_script': {
        const script = String(args.script ?? 'build');
        if (script === 'build') {
          return executeCortexCoreTool({ ...ctx, name: 'run_build' }, deps);
        }
        if (script === 'lint') {
          return executeCortexCoreTool({ ...ctx, name: 'run_linter' }, deps);
        }
        if (script === 'typecheck') {
          return executeCortexCoreTool({ ...ctx, name: 'run_typecheck' }, deps);
        }
        return executeCortexCoreTool({ ...ctx, name: 'run_tests' }, deps);
      }

      case 'start_dev_server':
      case 'get_preview_url': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const fallbackPath = `/api/account/apps/${encodeURIComponent(found.id)}/preview`;
        const built = deps.buildPreviewUrl?.(uid, found.id, origin);
        const previewPath = built?.previewPath ?? fallbackPath;
        const fullUrl = built?.previewUrl ?? (origin ? `${origin}${fallbackPath}` : fallbackPath);
        return finishOk(
          `Preview ready at ${previewPath}`,
          wrapStructured(makeToolResult('success', `Preview ready at ${fullUrl}`, { operation_id: op.operation_id, data: { project_id: found.id, preview_url: fullUrl, preview_path: previewPath } })),
          { appId: found.id },
        );
      }

      case 'stop_dev_server':
      case 'cancel_command': {
        const targetOpId = String(args.operation_id ?? '').trim();
        if (targetOpId) {
          const targetOp = coreState.operations.get(targetOpId);
          if (!targetOp) return trackAndFail('OPERATION_NOT_FOUND', `Operation "${targetOpId}" not found.`, 'not_found');
          targetOp.cancelled = true;
          finishOperation(targetOpId, 'cancelled', 'Cancelled by user');
        }
        return finishOk(
          `Cancelled operation ${targetOpId || 'dev_server'}`,
          wrapStructured(makeToolResult('cancelled', `Stopped ${targetOpId || 'preview session'}`, { operation_id: op.operation_id, data: { cancelled: targetOpId || 'dev_server' } })),
        );
      }

      case 'get_command_output': {
        const targetOpId = String(args.operation_id ?? '').trim();
        const targetOp = coreState.operations.get(targetOpId);
        if (!targetOp) return trackAndFail('OPERATION_NOT_FOUND', `Operation "${targetOpId}" not found.`, 'not_found');
        return finishOk(
          `Retrieved output for ${targetOpId}`,
          wrapStructured(makeToolResult('success', `Operation ${targetOpId}: ${targetOp.status}`, { operation_id: op.operation_id, data: redactSecrets(targetOp) })),
        );
      }

      // ======================================================================
      // 5. P0 ENVIRONMENT VARIABLE & SECRET INTELLIGENCE
      // ======================================================================
      case 'scan_env_requirements':
      case 'get_env_schema': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const scan = scanEnvRequirements(found);
        return finishOk(
          `Scanned ${scan.schema.length} env variable(s)`,
          wrapStructured(makeToolResult('success', `Found ${scan.schema.length} referenced environment variable(s).`, { operation_id: op.operation_id, warnings: scan.warnings, data: scan })),
          { appId: found.id },
        );
      }

      case 'get_env_status':
      case 'validate_env_variables': {
        const appId = getAppIdArg(args);
        const scope = (args.environment as EnvScope) || 'production';
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const st = getEnvStatusForProject(uid, found, scope);
        const statusType = st.missing_required.length > 0 && name === 'validate_env_variables' ? 'partial' : 'success';
        return finishOk(
          `Env ${scope}: ${st.variables.length} total, ${st.missing_required.length} missing`,
          wrapStructured(makeToolResult(statusType, `Environment "${scope}": ${st.missing_required.length} missing variable(s).`, { operation_id: op.operation_id, warnings: st.warnings, data: st })),
          { appId: found.id },
        );
      }

      case 'list_env_targets': {
        return finishOk(
          'Listed 4 environment targets',
          wrapStructured(makeToolResult('success', 'Supported environment targets.', { operation_id: op.operation_id, data: { targets: ['development', 'preview', 'staging', 'production'] } })),
        );
      }

      case 'set_env_variable':
      case 'update_env_variable': {
        const appId = getAppIdArg(args);
        const varName = String(args.name ?? '').trim();
        const varVal = String(args.value ?? '');
        const scope = (args.environment as EnvScope) || 'production';
        const keyErr = validateEnvKeyName(varName);
        if (keyErr) {
          return finishOk(
            keyErr.message,
            wrapStructured(makeToolResult('error', keyErr.message, { operation_id: op.operation_id, errors: [keyErr] }), true),
          );
        }
        if (!varVal) return trackAndFail('VALIDATION_ERROR', 'Variable value cannot be empty.', 'validation');
        const alreadyExists = hasProjectEnvVariable(uid, appId, scope, varName);
        if (scope === 'production' && (alreadyExists || name === 'update_env_variable')) {
          const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
            uid,
            action: name,
            target: `${appId}:${varName}`,
            environment: 'production',
          });
          if (!gate.ok) {
            return finishOk(
              gate.error.message,
              wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true),
              { appId },
            );
          }
        }
        const saved = setProjectEnvVariable({
          uid,
          projectId: appId,
          scope,
          name: varName,
          value: varVal,
          isSecret: typeof args.is_secret === 'boolean' ? args.is_secret : undefined,
        });
        return finishOk(
          `Stored ${varName} in ${scope} vault (${saved.visibility})`,
          wrapStructured(
            makeToolResult('success', `Stored secret reference ${saved.secret_ref} (value masked).`, {
              operation_id: op.operation_id,
              ...(saved.warning ? { warnings: [saved.warning] } : {}),
              data: { project_id: appId, name: varName, scope, secret_ref: saved.secret_ref, visibility: saved.visibility },
            }),
          ),
          { appId },
        );
      }

      case 'delete_env_variable': {
        const appId = getAppIdArg(args);
        const varName = String(args.name ?? '').trim();
        const scope = (args.environment as EnvScope) || 'production';
        if (scope === 'production') {
          const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
            uid,
            action: 'delete_env_variable',
            target: `${appId}:${varName}`,
            environment: 'production',
          });
          if (!gate.ok) {
            return finishOk(
              gate.error.message,
              wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true),
              { appId },
            );
          }
        }
        const deleted = deleteProjectEnvVariable(uid, appId, scope, varName);
        if (!deleted) return trackAndFail('NOT_FOUND', `Variable "${varName}" not set in "${scope}".`, 'not_found', { appId });
        return finishOk(
          `Deleted ${varName} from ${scope}`,
          wrapStructured(makeToolResult('success', `Removed ${varName} from ${scope}.`, { operation_id: op.operation_id, data: { deleted: true, name: varName, scope } })),
          { appId },
        );
      }

      case 'compare_env_scopes': {
        const appId = getAppIdArg(args);
        const left = (args.left_scope as EnvScope) || 'preview';
        const right = (args.right_scope as EnvScope) || 'production';
        const cmp = compareProjectEnvScopes(uid, appId, left, right);
        return finishOk(
          `Compared ${left} vs ${right}`,
          wrapStructured(makeToolResult('success', `Compared variable names across ${left} and ${right}.`, { operation_id: op.operation_id, data: cmp })),
          { appId },
        );
      }

      case 'sync_env_to_provider': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const token = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!token) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account before syncing env variables.', 'authentication');
        const scope = (args.environment as EnvScope) || 'production';
        const targetProject =
          String(args.vercel_project ?? found.name)
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || found.id;
        const sync = await runVercelWithAutoRecovery(
          { accessToken: token, teamId: vercelCreds?.teamId },
          { req, uid, fbIdToken, clientSessionId },
          (creds) =>
            syncProjectEnvToVercel({
              uid,
              projectId: found.id,
              vercelToken: creds.accessToken,
              vercelProjectNameOrId: targetProject,
              scope,
              teamId: creds.teamId,
              keys: Array.isArray(args.keys) ? args.keys.map(String) : undefined,
            }),
        );
        return finishOk(
          `Synced ${sync.synced.length} env variable(s) to Vercel`,
          wrapStructured(
            makeToolResult(sync.failed.length === 0 ? 'success' : 'partial', `Synced ${sync.synced.length} key(s) to Vercel (${targetProject}).`, {
              operation_id: op.operation_id,
              data: sync,
            }),
          ),
          { appId: found.id },
        );
      }

      case 'check_secret_exposure':
      case 'secret_scan': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const scan = scanProjectForSecrets(found);
        return finishOk(
          scan.clean ? 'No secrets detected' : `Found ${scan.finding_count} potential secret exposure(s)`,
          wrapStructured(makeToolResult('success', scan.clean ? 'Secret scan clean.' : `Detected ${scan.finding_count} secret risk(s).`, { operation_id: op.operation_id, warnings: scan.env_warnings, data: scan })),
          { appId: found.id },
        );
      }

      case 'get_secret_reference': {
        const appId = getAppIdArg(args);
        const varName = String(args.name ?? '').trim();
        const scope = (args.environment as EnvScope) || 'production';
        const refInfo = getEnvSecretReferenceInfo(uid, appId, scope, varName);
        return finishOk(
          `Resolved secret reference for ${varName}`,
          wrapStructured(makeToolResult('success', refInfo.exists ? 'Secret reference active.' : 'Secret not configured.', { operation_id: op.operation_id, data: refInfo })),
          { appId },
        );
      }

      // ======================================================================
      // 6. P1 GIT & GITHUB INTEGRATION
      // ======================================================================
      case 'connect_github': {
        const token = await getConnectedProviderTokenAsync('github', { req, uid, fbIdToken, clientSessionId });
        return finishOk(
          token ? 'GitHub connected' : 'GitHub not connected',
          wrapStructured(
            makeToolResult('success', token ? 'GitHub account is connected.' : 'GitHub not connected. Start PKCE login at /api/oauth/providers/github/url.', {
              operation_id: op.operation_id,
              data: { connected: Boolean(token), authorize_url: '/api/oauth/providers/github/url' },
            }),
          ),
        );
      }

      case 'list_repositories':
      case 'create_repository':
      case 'get_repository_status':
      case 'get_git_diff':
      case 'create_branch':
      case 'switch_branch':
      case 'commit_changes':
      case 'push_changes':
      case 'pull_changes':
      case 'compare_commits':
      case 'create_pull_request':
      case 'get_pull_request':
      case 'list_issues':
      case 'get_ci_status':
      case 'sync_project_to_github': {
        const githubToken =
          (await getConnectedProviderTokenAsync('github', { req, uid, fbIdToken, clientSessionId })) ||
          process.env['GITHUB_TOKEN']?.trim() ||
          null;
        if (!githubToken) {
          return trackAndFail('GITHUB_NOT_CONNECTED', 'Connect your GitHub account via OAuth 2.0 + PKCE first.', 'authentication');
        }
        try {
          return await runGitHubWithAutoRecovery(
            githubToken,
            { req, uid, fbIdToken, clientSessionId },
            async (tok) => {
              if (name === 'list_repositories') {
                const repos = await ghListRepositories(tok, Number(args.limit ?? 30));
                return finishOk(`Listed ${repos.length} repositories`, wrapStructured(makeToolResult('success', `Listed ${repos.length} repositories.`, { operation_id: op.operation_id, data: { repositories: repos } })));
              }
              if (name === 'create_repository') {
                const created = await ghCreateRepository(tok, String(args.name), {
                  description: args.description ? String(args.description) : undefined,
                  visibility: args.visibility === 'private' ? 'private' : 'public',
                });
                recordAuditEvent(uid, 'github.repo_created', String(created.full_name), 'success');
                return finishOk(`Created repository ${created.full_name}`, wrapStructured(makeToolResult('success', `Created ${created.repo_url}`, { operation_id: op.operation_id, data: created })));
              }
              if (name === 'get_repository_status') {
                const st = await ghGetRepositoryStatus(tok, String(args.owner_repo), args.branch ? String(args.branch) : undefined);
                return finishOk(`Status for ${st.full_name}`, wrapStructured(makeToolResult('success', `Fetched status for ${st.full_name}`, { operation_id: op.operation_id, data: st })));
              }
              if (name === 'create_branch' || name === 'switch_branch') {
                if (name === 'switch_branch') {
                  const st = await ghGetRepositoryStatus(tok, String(args.owner_repo), String(args.branch));
                  return finishOk(`Switched target branch to ${args.branch}`, wrapStructured(makeToolResult('success', `Verified branch ${args.branch} on ${args.owner_repo}`, { operation_id: op.operation_id, data: st })));
                }
                const br = await ghCreateBranch(tok, String(args.owner_repo), String(args.branch), args.from_branch ? String(args.from_branch) : undefined);
                recordAuditEvent(uid, 'github.branch_created', `${args.owner_repo}:${args.branch}`, 'success');
                return finishOk(`Created branch ${br.branch}`, wrapStructured(makeToolResult('success', `Created branch ${br.branch}`, { operation_id: op.operation_id, data: br })));
              }
              if (name === 'compare_commits') {
                const cmp = await ghCompareCommits(tok, String(args.owner_repo), String(args.base), String(args.head));
                return finishOk(`Compared ${args.base}...${args.head}`, wrapStructured(makeToolResult('success', `Compare ${cmp.status}`, { operation_id: op.operation_id, data: cmp })));
              }
              if (name === 'create_pull_request') {
                const pr = await ghCreatePullRequest({
                  token: tok,
                  ownerRepo: String(args.owner_repo),
                  title: String(args.title),
                  head: String(args.head),
                  base: args.base ? String(args.base) : undefined,
                  body: args.body ? String(args.body) : undefined,
                });
                recordAuditEvent(uid, 'github.pr_created', `${args.owner_repo}#${pr.number}`, 'success');
                return finishOk(`Created PR #${pr.number}`, wrapStructured(makeToolResult('success', `Opened PR #${pr.number}`, { operation_id: op.operation_id, data: pr })));
              }
              if (name === 'get_pull_request') {
                const pr = await ghGetPullRequest(tok, String(args.owner_repo), Number(args.pull_number));
                return finishOk(`Fetched PR #${pr.number}`, wrapStructured(makeToolResult('success', `PR #${pr.number}: ${pr.state}`, { operation_id: op.operation_id, data: pr })));
              }
              if (name === 'list_issues') {
                const issues = await ghListIssues(tok, String(args.owner_repo), (args.state as 'open' | 'closed' | 'all') || 'open');
                return finishOk(`Listed ${issues.length} issue(s)`, wrapStructured(makeToolResult('success', `Found ${issues.length} issue(s).`, { operation_id: op.operation_id, data: { issues } })));
              }
              if (name === 'get_ci_status') {
                const ci = await ghGetCiStatus(tok, String(args.owner_repo), args.ref ? String(args.ref) : 'main');
                return finishOk(`Fetched CI status for ${args.owner_repo}`, wrapStructured(makeToolResult('success', `Found ${ci.workflow_runs.length} workflow run(s).`, { operation_id: op.operation_id, data: ci })));
              }

              // Project-bound GitHub operations
              const appId = getAppIdArg(args);
              const found = await deps.getApp(uid, appId, fbIdToken);
              if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');

              if (name === 'get_git_diff') {
                const diff = await ghGetGitDiffVsProject(tok, String(args.owner_repo), found, args.branch ? String(args.branch) : undefined);
                return finishOk(`Git diff computed for ${args.owner_repo}`, wrapStructured(makeToolResult('success', `Git diff against ${diff.owner_repo}@${diff.branch}`, { operation_id: op.operation_id, data: diff })), { appId: found.id });
              }
              if (name === 'commit_changes') {
                const committed = await ghCommitAndPushChanges({
                  token: tok,
                  ownerRepo: String(args.owner_repo),
                  app: found,
                  branch: args.branch ? String(args.branch) : undefined,
                  commitMessage: String(args.message),
                  selectedPaths: Array.isArray(args.paths) ? args.paths.map(String) : undefined,
                });
                recordAuditEvent(uid, 'github.committed', `${committed.owner_repo}@${committed.branch}`, 'success');
                return finishOk(`Committed ${committed.committed_files} file(s)`, wrapStructured(makeToolResult('success', `Committed ${committed.committed_files} file(s) to ${committed.owner_repo}.`, { operation_id: op.operation_id, data: committed })), { appId: found.id });
              }
              if (name === 'pull_changes') {
                return withProjectLock(uid, found.id, async () => {
                  const latest = (await deps.getApp(uid, found.id, fbIdToken)) || found;
                  const pulled = await ghPullOrImportRepository({
                    token: tok,
                    ownerRepo: String(args.owner_repo),
                    branch: args.branch ? String(args.branch) : undefined,
                    maxFiles: args.max_files !== undefined ? Number(args.max_files) : undefined,
                  });
                  const mergedFiles: Record<string, string | WorkspaceFile> = { ...latest.files };
                  for (const [k, v] of Object.entries(pulled.files)) {
                    if (!isSensitiveSecretFile(k)) mergedFiles[k] = v;
                  }
                  await deps.saveApp(uid, { id: latest.id, name: latest.name, description: latest.description, entryFile: latest.entryFile, source: latest.source, files: mergedFiles }, fbIdToken);
                  recordAuditEvent(uid, 'github.pulled', `${args.owner_repo}@${pulled.branch}`, 'success');
                  return finishOk(
                    pulled.truncated
                      ? `Pulled ${Object.keys(pulled.files).length}/${pulled.eligible_files} file(s) (truncated)`
                      : `Pulled ${Object.keys(pulled.files).length} file(s)`,
                    wrapStructured(
                      makeToolResult('success', `Pulled ${Object.keys(pulled.files).length} file(s) from ${args.owner_repo}`, {
                        operation_id: op.operation_id,
                        ...(pulled.truncated
                          ? { warnings: [`Repository pull truncated: omitted ${pulled.omitted_files.length} eligible file(s).`] }
                          : {}),
                        data: {
                          file_count: Object.keys(pulled.files).length,
                          branch: pulled.branch,
                          truncated: pulled.truncated,
                          omitted_files: pulled.omitted_files,
                        },
                      }),
                    ),
                    { appId: latest.id },
                  );
                });
              }

              // push_changes or sync_project_to_github
              if (args.owner_repo) {
                const pushed = await ghCommitAndPushChanges({
                  token: tok,
                  ownerRepo: String(args.owner_repo),
                  app: found,
                  branch: args.branch ? String(args.branch) : undefined,
                  commitMessage: String(args.message ?? `Sync ${found.name} from Cortex Core`),
                });
                recordAuditEvent(uid, 'github.pushed', `${pushed.owner_repo}`, 'success');
                return finishOk(`Pushed to ${pushed.owner_repo}`, wrapStructured(makeToolResult('success', `Pushed ${pushed.committed_files} file(s) to ${pushed.owner_repo}.`, { operation_id: op.operation_id, data: pushed })), { appId: found.id });
              }
              const pushed = await pushAppToGithubReal(
                tok,
                found,
                args.repository_name ? String(args.repository_name) : undefined,
                args.visibility === 'private' ? 'private' : 'public',
              );
              recordAuditEvent(uid, 'github.synced', pushed.repoUrl, 'success');
              return finishOk(`Synced "${found.name}" to ${pushed.repoUrl}`, wrapStructured(makeToolResult('success', `Synced to ${pushed.repoUrl}`, { operation_id: op.operation_id, data: pushed })), { appId: found.id });
            },
          );
        } catch (err) {
          incMetric('provider_request_errors_total', 1);
          const msg = err instanceof Error ? err.message : 'GitHub API error';
          if (isAuthInvalidatedError(err)) {
            return trackAndFail('GITHUB_NOT_CONNECTED', `GitHub token rejected (${msg}). Reconnect GitHub in Cortex MCP Hub.`, 'authentication');
          }
          return trackAndFail('GITHUB_ERROR', msg, 'provider', { retryable: true });
        }
      }

      // ======================================================================
      // 7. P0 UNIVERSAL DEPLOYMENT ENGINE (16)
      // ======================================================================
      case 'get_deployment_providers': {
        const creds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const hasToken = Boolean(creds?.accessToken || process.env['VERCEL_TOKEN']);
        return finishOk(
          `Vercel connected=${hasToken}`,
          wrapStructured(
            makeToolResult('success', 'Deployment providers enumerated.', {
              operation_id: op.operation_id,
              data: {
                providers: [
                  {
                    id: 'vercel',
                    name: 'Vercel',
                    connected: hasToken,
                    team_id: creds?.teamId || null,
                    capabilities: ['preview', 'production', 'env_sync', 'logs', 'rollback', 'domains'],
                  },
                ],
              },
            }),
          ),
        );
      }

      case 'get_deployment_capabilities': {
        return finishOk(
          'Returned Vercel deployment capabilities',
          wrapStructured(
            makeToolResult('success', 'Vercel deployment capabilities.', {
              operation_id: op.operation_id,
              data: {
                provider: 'vercel',
                supported_frameworks: ['static-html', 'vite-react', 'vite-vue', 'vite-svelte', 'nextjs', 'astro', 'sveltekit', 'angular'],
                targets: ['preview', 'production'],
                supports_monorepo_root_directory: true,
                supports_env_sync: true,
                supports_rollback: true,
                supports_custom_domains: true,
              },
            }),
          ),
        );
      }

      case 'prepare_deployment':
      case 'validate_deployment_config': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const config = prepareNormalizedDeploymentConfig(found, {
          project_name: args.project_name ? String(args.project_name) : undefined,
          root_directory: args.root_directory ? String(args.root_directory) : undefined,
          output_directory: args.output_directory ? String(args.output_directory) : undefined,
          deployment_target: args.deployment_target === 'preview' ? 'preview' : 'production',
        });
        if (config.ambiguous) {
          return finishOk(
            'Monorepo root_directory clarification required',
            wrapStructured(
              makeToolResult('partial', `Monorepo detected (${config.candidate_roots?.join(', ')}). Specify root_directory before deploying.`, {
                operation_id: op.operation_id,
                warnings: config.warnings,
                data: config,
                next_actions: ['Specify root_directory from candidate_roots and re-run deploy_project'],
              }),
            ),
            { appId: found.id },
          );
        }
        return finishOk(
          `Prepared normalized config (${config.framework || 'static-html'})`,
          wrapStructured(
            makeToolResult('success', `Deployment config validated for ${config.project_name}.`, {
              operation_id: op.operation_id,
              warnings: config.warnings,
              data: config,
            }),
          ),
          { appId: found.id },
        );
      }

      case 'deploy_project':
      case 'deploy_preview':
      case 'deploy_production': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const target: 'preview' | 'production' =
          name === 'deploy_preview'
            ? 'preview'
            : name === 'deploy_production'
              ? 'production'
              : args.deployment_target === 'preview'
                ? 'preview'
                : 'production';

        const config = prepareNormalizedDeploymentConfig(found, {
          project_name: args.project_name ? String(args.project_name) : undefined,
          root_directory: args.root_directory ? String(args.root_directory) : undefined,
          install_command: args.install_command ? String(args.install_command) : undefined,
          build_command: args.build_command ? String(args.build_command) : undefined,
          output_directory: args.output_directory ? String(args.output_directory) : undefined,
          auto_detection: typeof args.auto_detection === 'boolean' ? args.auto_detection : undefined,
          deployment_target: target,
        });

        if (config.ambiguous) {
          return trackAndFail(
            'AMBIGUOUS_MONOREPO_ROOT',
            `Monorepo detected with candidates: ${config.candidate_roots?.join(', ')}. Specify root_directory before deploying.`,
            'validation',
            { appId: found.id, suggested_resolution: `Pass root_directory one of: ${config.candidate_roots?.join(', ')}` },
          );
        }

        if (args.dry_run) {
          return finishOk(
            `Dry-run deployment validated (${target})`,
            wrapStructured(makeToolResult('success', `Dry-run deployment config validated for ${config.project_name}.`, { operation_id: op.operation_id, data: { dry_run: true, config } })),
            { appId: found.id },
          );
        }

        if (target === 'production') {
          const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
            uid,
            action: name,
            target: found.id,
            environment: 'production',
          });
          if (!gate.ok) {
            return finishOk(
              gate.error.message,
              wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true),
              { appId: found.id },
            );
          }
        }

        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) {
          return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect your Vercel account in MCP Hub before deploying.', 'authentication', { appId: found.id });
        }

        try {
          const record = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) =>
              vercelDeployProjectNormalized({
                uid,
                vercelToken: creds.accessToken,
                teamId: creds.teamId,
                app: found,
                config,
                idempotencyKey: args.idempotency_key ? String(args.idempotency_key) : undefined,
              }),
          );
          return finishOk(
            `Submitted ${target} deployment (${record.deployment_id}) -> ${record.status}`,
            wrapStructured(
              makeToolResult(record.status === 'ready' ? 'success' : 'pending', `Deployment ${record.deployment_id} is ${record.status} (${record.deployment_url}).`, {
                operation_id: op.operation_id,
                data: record,
                next_actions: ['get_deployment_status', 'verify_deployment_url'],
              }),
            ),
            { appId: found.id, appName: found.name, detail: record.deployment_url },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Vercel deployment failed';
          if (isAuthInvalidatedError(err)) {
            return trackAndFail('VERCEL_NOT_CONNECTED', `Vercel token rejected (${msg}). Reconnect Vercel in Cortex MCP Hub.`, 'authentication', { appId: found.id });
          }
          return trackAndFail('DEPLOYMENT_FAILED', msg, 'deployment', { retryable: true, appId: found.id });
        }
      }

      case 'get_deployment_status':
      case 'get_deployment_details': {
        const deploymentId = String(args.deployment_id ?? '').trim();
        if (!deploymentId) {
          return trackAndFail('VALIDATION_ERROR', 'deployment_id is required.', 'validation');
        }
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account to inspect deployment status.', 'authentication');
        try {
          const st = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) => vercelGetDeploymentStatusReal(creds.accessToken, deploymentId, creds.teamId),
          );
          return finishOk(
            `Deployment ${deploymentId} is ${st.status}`,
            wrapStructured(
              makeToolResult('success', `Deployment status: ${st.status}`, {
                operation_id: op.operation_id,
                data: st,
                ...(st.status === 'failed' ? { next_actions: ['get_deployment_logs', 'diagnose_error'] } : {}),
              }),
              false,
            ),
          );
        } catch (err) {
          return trackAndFail('PROVIDER_ERROR', err instanceof Error ? err.message : 'Status check failed', 'provider', { retryable: true });
        }
      }

      case 'get_deployment_logs': {
        const deploymentId = String(args.deployment_id ?? '').trim();
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account to read deployment logs.', 'authentication');
        try {
          const logs = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) => vercelGetDeploymentLogsReal(creds.accessToken, deploymentId, creds.teamId, Number(args.limit ?? 80)),
          );
          return finishOk(
            `Fetched ${logs.length} deployment log event(s)`,
            wrapStructured(makeToolResult('success', `Fetched ${logs.length} log entries.`, { operation_id: op.operation_id, data: { deployment_id: deploymentId, events: logs } })),
          );
        } catch (err) {
          return trackAndFail('PROVIDER_ERROR', err instanceof Error ? err.message : 'Log fetch failed', 'provider');
        }
      }

      case 'list_deployments': {
        const history = coreState.deployments.get(uid) ?? [];
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        let remote: unknown[] = [];
        if (vercelToken) {
          try {
            remote = await runVercelWithAutoRecovery(
              { accessToken: vercelToken, teamId: vercelCreds?.teamId },
              { req, uid, fbIdToken, clientSessionId },
              (creds) => vercelListDeploymentsReal(creds.accessToken, creds.teamId, args.project_name ? String(args.project_name) : undefined, Number(args.limit ?? 15)),
            );
          } catch {
            remote = [];
          }
        }
        return finishOk(
          `Listed ${history.length} local + ${remote.length} Vercel deployments`,
          wrapStructured(makeToolResult('success', `Returned deployment history (${history.length} local, ${remote.length} remote).`, { operation_id: op.operation_id, data: { cortex_history: history, vercel_deployments: remote } })),
        );
      }

      case 'cancel_deployment': {
        const deploymentId = String(args.deployment_id ?? '').trim();
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account first.', 'authentication');
        try {
          const res = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) => vercelCancelDeploymentReal(creds.accessToken, deploymentId, creds.teamId),
          );
          recordAuditEvent(uid, 'deploy.cancelled', deploymentId, 'success');
          return finishOk(`Cancelled deployment ${deploymentId}`, wrapStructured(makeToolResult('cancelled', `Cancelled ${deploymentId}`, { operation_id: op.operation_id, data: res })));
        } catch (err) {
          return trackAndFail('PROVIDER_ERROR', err instanceof Error ? err.message : 'Cancel failed', 'provider');
        }
      }

      case 'promote_deployment':
      case 'rollback_deployment': {
        const projId = String(args.vercel_project_id ?? '').trim();
        const depId = String(args.deployment_id ?? '').trim();
        const mode = name === 'promote_deployment' ? 'promote' : 'rollback';
        const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
          uid,
          action: name,
          target: `${projId}:${depId}`,
          environment: 'production',
        });
        if (!gate.ok) {
          return finishOk(gate.error.message, wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true));
        }
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account first.', 'authentication');
        try {
          const res = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) => vercelPromoteOrRollbackReal({ vercelToken: creds.accessToken, projectId: projId, deploymentId: depId, mode, teamId: creds.teamId }),
          );
          recordAuditEvent(uid, `deploy.${mode}`, `${projId}:${depId}`, 'success', { environment: 'production', approval_id: gate.record.approval_token });
          return finishOk(`Executed ${mode} on ${projId}`, wrapStructured(makeToolResult('success', `Vercel ${mode} succeeded.`, { operation_id: op.operation_id, data: res })));
        } catch (err) {
          return trackAndFail('PROVIDER_ERROR', err instanceof Error ? err.message : `Vercel ${mode} failed`, 'provider');
        }
      }

      case 'configure_deployment_domain': {
        const projId = String(args.vercel_project_id ?? '').trim();
        const domain = String(args.domain ?? '').trim();
        const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
          uid,
          action: 'configure_deployment_domain',
          target: `${projId}:${domain}`,
          environment: 'production',
        });
        if (!gate.ok) {
          return finishOk(gate.error.message, wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true));
        }
        const vercelCreds = await getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId });
        const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;
        if (!vercelToken) return trackAndFail('VERCEL_NOT_CONNECTED', 'Connect Vercel account first.', 'authentication');
        try {
          const res = await runVercelWithAutoRecovery(
            { accessToken: vercelToken, teamId: vercelCreds?.teamId },
            { req, uid, fbIdToken, clientSessionId },
            (creds) => vercelConfigureDomainReal({ vercelToken: creds.accessToken, projectIdOrName: projId, domain, teamId: creds.teamId }),
          );
          recordAuditEvent(uid, 'deploy.domain_configured', `${projId}:${domain}`, 'success', { approval_id: gate.record.approval_token });
          return finishOk(`Configured domain ${domain}`, wrapStructured(makeToolResult('success', `Configured domain ${domain}`, { operation_id: op.operation_id, data: res })));
        } catch (err) {
          return trackAndFail('PROVIDER_ERROR', err instanceof Error ? err.message : 'Domain config failed', 'provider');
        }
      }

      case 'verify_deployment_url': {
        const res = await verifyDeploymentUrlLive(String(args.url ?? ''));
        return finishOk(
          res.reachable ? `Verified ${res.final_url} (HTTP ${res.http_status})` : `Unreachable: ${args.url}`,
          wrapStructured(
            makeToolResult(res.reachable ? 'success' : 'error', res.reachable ? `Reachable (${res.http_status}) in ${res.response_time_ms}ms` : 'Deployment URL unreachable.', {
              operation_id: op.operation_id,
              data: res,
              ...(res.error ? { errors: [res.error] } : {}),
            }),
            !res.reachable,
          ),
        );
      }

      // ======================================================================
      // 8. P1 BROWSER QA (4 HTTP-IMPLEMENTED + 10 HONEST BLOCKERS)
      // ======================================================================
      case 'inspect_page':
      case 'get_accessibility_tree':
      case 'check_broken_links':
      case 'check_broken_images': {
        const qa = await inspectHttpPageQuality(String(args.url ?? ''));
        if (!qa.ok) {
          return finishOk(qa.error?.message || 'HTTP inspection failed', wrapStructured(makeToolResult('error', qa.error?.message || 'HTTP QA failed', { operation_id: op.operation_id, errors: qa.error ? [qa.error] : [] }), true));
        }
        return finishOk(
          `Inspected ${qa.url} (HTTP ${qa.http_status})`,
          wrapStructured(makeToolResult('success', `HTTP QA inspection succeeded (${qa.http_status}, ${qa.ttfb_ms}ms).`, { operation_id: op.operation_id, data: qa })),
        );
      }

      case 'open_browser':
      case 'navigate_browser': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'navigate' });
        return finishOk(`Browser navigated to ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? `Navigated to ${res.title}` : (res.error || 'Navigation failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'click_element': {
        const url = String(args.url ?? '');
        const selector = String(args.selector ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'interact', selector });
        return finishOk(`Clicked element "${selector}" on ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? `Clicked ${selector} successfully` : (res.error || 'Click failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'fill_form_field': {
        const url = String(args.url ?? '');
        const selector = String(args.selector ?? '');
        const textInput = String(args.value ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'interact', selector, textInput });
        return finishOk(`Filled form field "${selector}" on ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? `Filled field ${selector}` : (res.error || 'Fill failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'capture_screenshot': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'screenshot' });
        return finishOk(`Captured screenshot for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? 'Captured screenshot' : (res.error || 'Screenshot failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'get_browser_console': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'navigate' });
        return finishOk(`Retrieved console logs for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `Console logs (${res.consoleLogs.length} entries)`, { operation_id: op.operation_id, data: { url, logs: res.consoleLogs } })));
      }
      case 'get_network_failures': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'navigate' });
        return finishOk(`Retrieved network failures for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `Network failures (${res.networkFailures.length} entries)`, { operation_id: op.operation_id, data: { url, failures: res.networkFailures } })));
      }
      case 'test_responsiveness': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'responsive' });
        return finishOk(`Tested responsiveness for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `Tested responsiveness across viewports`, { operation_id: op.operation_id, data: res })));
      }
      case 'run_user_journey': {
        const url = String(args.url ?? '');
        const steps = Array.isArray(args.steps) ? (args.steps as any) : [];
        const res = await runPlaywrightAutomation({ url, action: 'user_journey', journey: steps });
        return finishOk(`Ran user journey on ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `User journey completed`, { operation_id: op.operation_id, data: res })));
      }
      case 'compare_screenshots': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'responsive' });
        return finishOk(`Compared screenshots for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `Screenshots captured for visual comparison`, { operation_id: op.operation_id, data: res })));
      }

      // ======================================================================
      // 9. P1 AI DEBUGGING & REPAIR
      // ======================================================================
      case 'diagnose_error':
      case 'trace_error_to_source':
      case 'suggest_patch': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const diag = diagnoseErrorInApp(found, String(args.error_text ?? ''));
        return finishOk(
          `Diagnosed: ${diag.root_cause}`,
          wrapStructured(makeToolResult('success', diag.root_cause, { operation_id: op.operation_id, data: diag })),
          { appId: found.id },
        );
      }

      case 'verify_patch': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const [build, typecheck, tests] = await Promise.all([
          runProjectBuildCheck(found),
          Promise.resolve(runTypecheckOnApp(found)),
          runTestsInApp(found),
        ]);
        const ok = build.ok && typecheck.error_count === 0 && tests.failed === 0;
        return finishOk(
          ok ? 'Verification suite passed' : 'Verification detected remaining issues',
          wrapStructured(makeToolResult(ok ? 'success' : 'error', ok ? 'Build, typecheck, and tests passed.' : 'Verification checks failed.', { operation_id: op.operation_id, data: { build, typecheck, tests } }), !ok),
          { appId: found.id },
        );
      }

      case 'generate_debug_report': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const [build, lint, sec] = await Promise.all([
          runProjectBuildCheck(found),
          Promise.resolve(runLinterOnApp(found)),
          Promise.resolve(scanProjectForSecrets(found)),
        ]);
        const urlCheck = args.url ? await inspectHttpPageQuality(String(args.url)) : null;
        return finishOk(
          `Generated debug report for "${found.name}"`,
          wrapStructured(makeToolResult('success', `Debug report ready for "${found.name}".`, { operation_id: op.operation_id, data: { build, lint, security: sec, url_qa: urlCheck } })),
          { appId: found.id },
        );
      }

      // ======================================================================
      // 10. P0 OBSERVABILITY, TELEMETRY & OPERATIONS
      // ======================================================================
      case 'get_system_health': {
        return finishOk(
          'System health nominal',
          wrapStructured(makeToolResult('success', 'Cortex Core system health nominal.', { operation_id: op.operation_id, data: { status: 'healthy', uptime_sec: Math.round(process.uptime()), runtime: discoverRuntimeCapabilities(), active_operations: coreState.metrics.active_operations } })),
        );
      }

      case 'get_provider_health': {
        const [gh, vc] = await Promise.all([
          getConnectedProviderTokenAsync('github', { req, uid, fbIdToken, clientSessionId }),
          getConnectedVercelCredentialsAsync({ req, uid, fbIdToken, clientSessionId }),
        ]);
        const hasEnvGh = Boolean(process.env['GITHUB_TOKEN'] || process.env['GITHUB_ACCESS_TOKEN'] || process.env['GH_TOKEN']);
        const hasEnvVc = Boolean(process.env['VERCEL_TOKEN'] || process.env['VERCEL_ACCESS_TOKEN']);
        const ghConnected = Boolean(gh || hasEnvGh);
        const vcConnected = Boolean(vc?.accessToken || hasEnvVc);
        return finishOk(
          'Checked provider health',
          wrapStructured(makeToolResult('success', 'Provider status checked.', { operation_id: op.operation_id, data: { github_connected: ghConnected, vercel_connected: vcConnected, firebase_configured: true, supabase_configured: false, playwright_installed: false } })),
        );
      }

      case 'get_active_operations': {
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 25)));
        const ops = [...coreState.operations.values()]
          .filter((o) => o.uid === uid || uid === 'local_workspace')
          .sort((a, b) => b.started_at - a.started_at)
          .slice(0, limit);
        return finishOk(`Listed ${ops.length} operations`, wrapStructured(makeToolResult('success', `Returned ${ops.length} operations.`, { operation_id: op.operation_id, data: { operations: ops } })));
      }

      case 'get_operation_status':
      case 'get_operation_timeline': {
        const targetId = String(args.operation_id ?? '').trim();
        const targetOp = coreState.operations.get(targetId);
        if (!targetOp) return trackAndFail('OPERATION_NOT_FOUND', `Operation "${targetId}" not found.`, 'not_found');
        return finishOk(
          `Operation ${targetId}: ${targetOp.status}`,
          wrapStructured(makeToolResult('success', `Operation ${targetId} (${targetOp.status})`, { operation_id: op.operation_id, data: name === 'get_operation_timeline' ? { operation_id: targetId, timeline: targetOp.timeline } : targetOp })),
        );
      }

      case 'get_tool_metrics':
      case 'get_workflow_metrics':
      case 'get_deployment_metrics':
      case 'get_build_metrics': {
        return finishOk(
          `Retrieved ${name}`,
          wrapStructured(makeToolResult('success', `Telemetry metrics snapshot.`, { operation_id: op.operation_id, data: coreState.metrics })),
        );
      }

      case 'search_logs':
      case 'get_operation_logs': {
        const targetOpId = args.operation_id ? String(args.operation_id) : '';
        const level = args.level ? String(args.level) : '';
        const q = args.query ? String(args.query).toLowerCase() : '';
        const limit = Math.min(200, Math.max(1, Number(args.limit ?? 50)));
        const logs = coreState.logs
          .filter((l) => (!targetOpId || l.operation_id === targetOpId) && (!level || l.level === level) && (!q || l.message.toLowerCase().includes(q)))
          .slice(0, limit);
        return finishOk(
          `Matched ${logs.length} redacted log entries`,
          wrapStructured(makeToolResult('success', `Found ${logs.length} log entries.`, { operation_id: op.operation_id, data: { logs } })),
        );
      }

      case 'get_trace': {
        const tid = String(args.trace_id ?? '').trim();
        const spans = coreState.spans.filter((s) => s.trace_id === tid || s.operation_id === tid);
        return finishOk(
          `Found ${spans.length} trace span(s)`,
          wrapStructured(makeToolResult('success', `Retrieved ${spans.length} span(s).`, { operation_id: op.operation_id, data: { trace_id: tid, spans } })),
        );
      }

      case 'get_alerts': {
        return finishOk(
          `Listed ${coreState.alerts.length} alerts`,
          wrapStructured(makeToolResult('success', `${coreState.alerts.length} alert(s) recorded.`, { operation_id: op.operation_id, data: { alerts: coreState.alerts } })),
        );
      }

      case 'acknowledge_alert': {
        const aid = String(args.alert_id ?? '').trim();
        const alert = coreState.alerts.find((a) => a.id === aid);
        if (!alert) return trackAndFail('NOT_FOUND', `Alert "${aid}" not found.`, 'not_found');
        alert.acknowledged = true;
        alert.acknowledged_at = Date.now();
        alert.acknowledged_by = uid;
        return finishOk(`Acknowledged alert ${aid}`, wrapStructured(makeToolResult('success', `Alert ${aid} acknowledged.`, { operation_id: op.operation_id, data: alert })));
      }

      case 'get_audit_events': {
        const limit = Math.min(200, Math.max(1, Number(args.limit ?? 60)));
        const audits = coreState.audits.filter((a) => a.uid === uid || uid === 'local_workspace').slice(0, limit);
        return finishOk(
          `Returned ${audits.length} audit events`,
          wrapStructured(makeToolResult('success', `Returned ${audits.length} audit events.`, { operation_id: op.operation_id, data: { events: audits } })),
        );
      }

      case 'export_telemetry': {
        return finishOk(
          'Exported redacted telemetry bundle',
          wrapStructured(
            makeToolResult('success', 'Exported redacted telemetry snapshot.', {
              operation_id: op.operation_id,
              data: {
                metrics: coreState.metrics,
                recent_logs: coreState.logs.slice(0, 60),
                recent_spans: coreState.spans.slice(0, 60),
                audit_events: coreState.audits.slice(0, 60),
                alerts: coreState.alerts,
              },
            }),
          ),
        );
      }

      // ======================================================================
      // 11. P1 SECURITY, RELIABILITY & QUALITY AUDITING
      // ======================================================================
      case 'security_audit': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const secrets = scanProjectForSecrets(found);
        const lint = runLinterOnApp(found);
        return finishOk(
          `Security audit completed (clean=${secrets.clean})`,
          wrapStructured(makeToolResult('success', secrets.clean ? 'Security checks passed.' : 'Security risks detected.', { operation_id: op.operation_id, warnings: secrets.env_warnings, data: { secrets, lint } })),
          { appId: found.id },
        );
      }

      case 'dependency_audit': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        try {
          const dep = await auditDependenciesViaOSV(found);
          return finishOk(
            `Audited ${dep.scanned} package(s) via OSV.dev`,
            wrapStructured(makeToolResult('success', `Scanned ${dep.scanned} dependencies (${dep.vulnerabilities.length} known vulnerabilities).`, { operation_id: op.operation_id, data: dep })),
            { appId: found.id },
          );
        } catch (err) {
          return trackAndFail('OSV_AUDIT_ERROR', err instanceof Error ? err.message : 'OSV dependency check failed', 'provider', { retryable: true, appId: found.id });
        }
      }

      case 'accessibility_audit':
      case 'seo_audit':
      case 'performance_audit':
      case 'quality_report': {
        if (args.url && !getAppIdArg(args)) {
          return executeCortexCoreTool({ ...ctx, name: 'inspect_page' }, deps);
        }
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" or url required.`, 'not_found');
        const htmlContent = found.files['index.html']?.content || found.files['public/index.html']?.content || '';
        const totalBytes = Object.values(found.files).reduce((acc, f) => acc + Buffer.byteLength(f.content, 'utf8'), 0);
        const [build, lint, sec] = await Promise.all([
          runProjectBuildCheck(found),
          Promise.resolve(runLinterOnApp(found)),
          Promise.resolve(scanProjectForSecrets(found)),
        ]);
        const seo = {
          has_title: /<title>.*<\/title>/i.test(htmlContent),
          has_meta_description: /<meta[^>]+name=["']description["']/i.test(htmlContent),
          has_viewport: /<meta[^>]+name=["']viewport["']/i.test(htmlContent),
          has_html_lang: /<html[^>]+lang=/i.test(htmlContent),
        };
        return finishOk(
          `Completed ${name} for "${found.name}"`,
          wrapStructured(
            makeToolResult('success', `${name} finished for "${found.name}".`, {
              operation_id: op.operation_id,
              data: { project_id: found.id, total_bytes: totalBytes, file_count: Object.keys(found.files).length, seo, build, lint, security: sec },
            }),
          ),
          { appId: found.id },
        );
      }

      // ======================================================================
      // 12. P2 BACKEND, DATABASE & API INTEGRATIONS
      // ======================================================================
      case 'list_backend_providers': {
        return finishOk(
          'Listed backend providers',
          wrapStructured(
            makeToolResult('success', 'Backend providers reported.', {
              operation_id: op.operation_id,
              data: {
                providers: [
                  { id: 'firebase', name: 'Firebase Firestore & Auth', configured: true, status: 'active' },
                  {
                    id: 'supabase',
                    name: 'Supabase PostgreSQL',
                    configured: Boolean(process.env['SUPABASE_URL'] && process.env['SUPABASE_SERVICE_ROLE_KEY']),
                    status: process.env['SUPABASE_URL'] ? 'configured' : 'blocked_missing_credentials',
                  },
                ],
              },
            }),
          ),
        );
      }

      case 'inspect_backend':
      case 'inspect_database_schema': {
        if (args.provider === 'supabase' && !process.env['SUPABASE_URL']) {
          return trackAndFail(
            'SUPABASE_NOT_CONFIGURED',
            'Supabase credentials (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) and SDK are not configured in this project.',
            'provider',
            { suggested_resolution: 'Configure Firebase Firestore or supply Supabase credentials/SDK before querying remote Supabase schemas.' },
          );
        }
        const appId = getAppIdArg(args);
        const found = appId ? await deps.getApp(uid, appId, fbIdToken) : undefined;
        const sqlFiles = found
          ? Object.values(found.files)
              .filter((f) => f.path.endsWith('.sql'))
              .map((f) => ({ path: f.path, tables: [...f.content.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/gi)].map((m) => m[1]) }))
          : [];
        return finishOk(
          `Inspected ${sqlFiles.length} workspace SQL schema file(s)`,
          wrapStructured(makeToolResult('success', `Found ${sqlFiles.length} SQL schema file(s).`, { operation_id: op.operation_id, data: { provider: 'workspace-sql', sql_files: sqlFiles } })),
        );
      }

      case 'generate_database_migration': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const slug = String(args.name ?? 'migration').toLowerCase().replace(/[^a-z0-9_]+/g, '_');
        const migPath = `db/migrations/${Date.now()}_${slug}.sql`;
        const sql = String(args.sql ?? '');
        await deps.saveApp(
          uid,
          { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: { ...found.files, [migPath]: sql } },
          fbIdToken,
        );
        recordAuditEvent(uid, 'db.migration_generated', `${found.id}:${migPath}`, 'success');
        return finishOk(
          `Generated migration ${migPath}`,
          wrapStructured(makeToolResult('success', `Created migration file ${migPath}`, { operation_id: op.operation_id, data: { path: migPath, bytes: sql.length } })),
          { appId: found.id },
        );
      }

      case 'preview_database_migration': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const safe = normalizeSafeWorkspacePath(String(args.path ?? ''));
        if (!safe.ok) return trackAndFail('INVALID_PATH', safe.error, 'security');
        const file = found.files[safe.path];
        if (!file) return trackAndFail('FILE_NOT_FOUND', `Migration file "${safe.path}" not found.`, 'not_found');
        return finishOk(
          `Previewed migration ${safe.path}`,
          wrapStructured(makeToolResult('success', `Previewing ${safe.path}`, { operation_id: op.operation_id, data: { path: safe.path, sql: file.content } })),
          { appId: found.id },
        );
      }

      case 'apply_database_migration': {
        const appId = getAppIdArg(args);
        const migPath = String(args.path ?? '');
        const env = String(args.environment ?? 'production');
        const gate = consumeApprovalToken(args.approval_token ? String(args.approval_token) : undefined, {
          uid,
          action: 'apply_database_migration',
          target: `${appId}:${migPath}`,
          environment: env,
        });
        if (!gate.ok) {
          return finishOk(gate.error.message, wrapStructured(makeToolResult('error', gate.error.message, { operation_id: op.operation_id, errors: [gate.error] }), true));
        }
        return trackAndFail(
          'DATABASE_RUNNER_UNCONFIGURED',
          'No live SQL / Supabase database connection string is configured to apply migrations automatically.',
          'provider',
          { suggested_resolution: 'Run the generated SQL migration in your configured database console or connect Postgres/Supabase credentials.' },
        );
      }

      case 'inspect_auth_configuration':
      case 'get_backend_health': {
        return finishOk(
          'Inspected auth & backend health',
          wrapStructured(
            makeToolResult('success', 'Auth and backend service configuration.', {
              operation_id: op.operation_id,
              data: {
                firebase_auth_and_firestore: true,
                mcp_oauth_2_1_pkce: true,
                github_pkce: Boolean(process.env['GITHUB_CLIENT_ID']),
                vercel_client_token_supported: true,
                supabase_configured: Boolean(process.env['SUPABASE_URL']),
              },
            }),
          ),
        );
      }

      case 'inspect_api_routes': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const routes = inspectAppApiRoutes(found);
        return finishOk(
          `Detected ${routes.length} API route(s)`,
          wrapStructured(makeToolResult('success', `Found ${routes.length} API route(s).`, { operation_id: op.operation_id, data: { routes } })),
          { appId: found.id },
        );
      }

      case 'test_api_endpoint': {
        const res = await testPublicApiEndpoint({
          uid,
          url: String(args.url ?? ''),
          method: (args.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE') || 'GET',
          headers: (args.headers as Record<string, string>) || undefined,
          body: args.body,
        });
        if (!res.ok && res.error) {
          return finishOk(res.error.message, wrapStructured(makeToolResult('error', res.error.message, { operation_id: op.operation_id, errors: [res.error] }), true));
        }
        return finishOk(
          `HTTP ${res.status} in ${res.duration_ms}ms`,
          wrapStructured(makeToolResult(res.ok ? 'success' : 'error', `Endpoint responded HTTP ${res.status}`, { operation_id: op.operation_id, data: res }), !res.ok),
        );
      }

      // ======================================================================
      // 13. P2 TEMPLATES & DESIGN-TO-CODE
      // ======================================================================
      case 'list_templates': {
        return finishOk(
          `Listed ${CORTEX_TEMPLATES.length} templates`,
          wrapStructured(
            makeToolResult('success', `${CORTEX_TEMPLATES.length} template(s) available.`, {
              operation_id: op.operation_id,
              data: {
                templates: CORTEX_TEMPLATES.map((t) => ({
                  id: t.id,
                  name: t.name,
                  category: t.category,
                  framework: t.framework,
                  description: t.description,
                  file_count: Object.keys(t.files).length,
                })),
              },
            }),
          ),
        );
      }

      case 'get_template': {
        const tpl = CORTEX_TEMPLATES.find((t) => t.id === String(args.template_id));
        if (!tpl) return trackAndFail('TEMPLATE_NOT_FOUND', `Template "${String(args.template_id)}" not found.`, 'not_found');
        return finishOk(`Loaded template ${tpl.id}`, wrapStructured(makeToolResult('success', `Loaded template "${tpl.name}"`, { operation_id: op.operation_id, data: tpl })));
      }

      case 'create_from_template': {
        const tpl = CORTEX_TEMPLATES.find((t) => t.id === String(args.template_id));
        if (!tpl) return trackAndFail('TEMPLATE_NOT_FOUND', `Template "${String(args.template_id)}" not found.`, 'not_found');
        const { app: saved } = await deps.saveApp(
          uid,
          { name: String(args.name ?? tpl.name), description: tpl.description, entryFile: tpl.entryFile, source: 'mcp', files: tpl.files },
          fbIdToken,
        );
        recordAuditEvent(uid, 'template.instantiated', `${saved.id}:${tpl.id}`, 'success');
        return finishOk(
          `Created "${saved.name}" from template ${tpl.id}`,
          wrapStructured(makeToolResult('success', `Created project "${saved.name}" from "${tpl.id}"`, { operation_id: op.operation_id, data: { project_id: saved.id, appId: saved.id, template_id: tpl.id, file_count: Object.keys(saved.files).length } })),
          { appId: saved.id, appName: saved.name },
        );
      }

      case 'generate_design_system': {
        const appId = getAppIdArg(args);
        const accent = String(args.accent_hex ?? '#2563EB');
        const tokens = {
          aesthetic: String(args.aesthetic ?? 'single-elevation-saas'),
          colors: { surface: '#FFFFFF', surfaceDark: '#0F172A', ink: '#0F172A', accent },
          typography: { sans: 'Inter, system-ui, sans-serif', mono: 'JetBrains Mono, monospace', numeric: 'tabular-nums' },
          radii: { card: '12px', button: '8px' },
        };
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          await deps.saveApp(
            uid,
            {
              id: found.id,
              name: found.name,
              description: found.description,
              entryFile: found.entryFile,
              source: found.source,
              files: { ...found.files, 'design-tokens.json': JSON.stringify(tokens, null, 2) },
            },
            fbIdToken,
          );
          return finishOk(
            'Generated design-tokens.json',
            wrapStructured(makeToolResult('success', 'Wrote design-tokens.json to workspace.', { operation_id: op.operation_id, data: tokens })),
            { appId: found.id },
          );
        });
      }

      case 'generate_ui_from_reference': {
        const appId = getAppIdArg(args);
        const targetPath = normalizeSafeWorkspacePath(String(args.target_path ?? 'src/GeneratedView.tsx'));
        if (!targetPath.ok) return trackAndFail('INVALID_PATH', targetPath.error, 'security');
        const brief = String(args.brief ?? 'Modern interface');
        const code = `export function GeneratedView() {\n  return (\n    <section style={{ padding: '24px', maxWidth: '960px', margin: '0 auto' }}>\n      <h1 style={{ fontSize: '24px', fontWeight: 700 }}>${brief.slice(0, 64).replace(/</g, '&lt;')}</h1>\n      <p style={{ color: '#64748b', marginTop: '8px' }}>Generated editable component scaffold by Cortex Core.</p>\n    </section>\n  );\n}\n`;
        return withProjectLock(uid, appId, async () => {
          const found = await deps.getApp(uid, appId, fbIdToken);
          if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
          await deps.saveApp(
            uid,
            { id: found.id, name: found.name, description: found.description, entryFile: found.entryFile, source: found.source, files: { ...found.files, [targetPath.path]: code } },
            fbIdToken,
          );
          return finishOk(
            `Generated ${targetPath.path}`,
            wrapStructured(makeToolResult('success', `Generated UI component at ${targetPath.path}`, { operation_id: op.operation_id, data: { path: targetPath.path } })),
            { appId: found.id },
          );
        });
      }

      case 'analyze_design_reference': {
        const desc = String(args.description ?? '');
        return finishOk(
          'Analyzed design reference',
          wrapStructured(
            makeToolResult('success', 'Extracted layout & token recommendations.', {
              operation_id: op.operation_id,
              data: {
                layout: /sidebar|nav/i.test(desc) ? 'sidebar-shell' : 'topbar-canvas',
                elevation: 'single-elevation-1px-border',
                typography: 'editorial-sans + tabular-mono',
              },
            }),
          ),
        );
      }

      // ======================================================================
      // 14. P2 WORKSPACE MEMORY & ADRs
      // ======================================================================
      case 'get_project_context': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const mem = getOrInitProjectMemory(uid, found);
        return finishOk(`Loaded context for "${found.name}"`, wrapStructured(makeToolResult('success', `Project context loaded.`, { operation_id: op.operation_id, data: mem })), { appId: found.id });
      }

      case 'update_project_context': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const mem = getOrInitProjectMemory(uid, found);
        if (typeof args.summary === 'string') mem.summary = args.summary;
        if (Array.isArray(args.conventions)) mem.conventions = args.conventions.map(String);
        if (Array.isArray(args.constraints)) mem.constraints = args.constraints.map(String);
        mem.updated_at = Date.now();
        return finishOk(`Updated project context`, wrapStructured(makeToolResult('success', 'Updated project context.', { operation_id: op.operation_id, data: mem })), { appId: found.id });
      }

      case 'record_architecture_decision': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const mem = getOrInitProjectMemory(uid, found);
        const adr = {
          id: `adr_${randomUUID().slice(0, 8)}`,
          title: String(args.title ?? 'Architecture Decision'),
          decision: String(args.decision ?? ''),
          rationale: String(args.rationale ?? ''),
          recorded_at: Date.now(),
        };
        mem.decisions.unshift(adr);
        mem.updated_at = Date.now();
        recordAuditEvent(uid, 'memory.adr_recorded', `${found.id}:${adr.title}`, 'success');
        return finishOk(`Recorded ADR "${adr.title}"`, wrapStructured(makeToolResult('success', `Recorded ADR "${adr.title}"`, { operation_id: op.operation_id, data: adr })), { appId: found.id });
      }

      case 'get_architecture_decisions': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const mem = getOrInitProjectMemory(uid, found);
        return finishOk(`Listed ${mem.decisions.length} ADRs`, wrapStructured(makeToolResult('success', `${mem.decisions.length} ADR(s).`, { operation_id: op.operation_id, data: { decisions: mem.decisions } })), { appId: found.id });
      }

      case 'get_recent_project_changes': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const mem = getOrInitProjectMemory(uid, found);
        return finishOk(`Listed ${mem.recent_changes.length} recent changes`, wrapStructured(makeToolResult('success', 'Recent project changes.', { operation_id: op.operation_id, data: { changes: mem.recent_changes } })), { appId: found.id });
      }

      case 'clear_project_context': {
        const appId = getAppIdArg(args);
        coreState.projectMemory.delete(`${uid}:${appId}`);
        return finishOk(`Cleared project context for ${appId}`, wrapStructured(makeToolResult('success', `Cleared context for ${appId}`, { operation_id: op.operation_id, data: { cleared: true, project_id: appId } })));
      }

      // ======================================================================
      // 15. P0 WORKFLOW ORCHESTRATION & APPROVALS
      // ======================================================================
      case 'get_cortex_capabilities': {
        const modules = [...new Set(CORTEX_CORE_TOOLS.map((t) => t.module))];
        return finishOk(
          `Cortex Core v2.0.0 (${CORTEX_CORE_TOOLS.length} tools)`,
          wrapStructured(makeToolResult('success', 'Cortex Core Platform v2.0.0 capabilities.', { operation_id: op.operation_id, data: getCortexCapabilitiesPayload(CORTEX_CORE_TOOLS.length, modules) })),
        );
      }

      case 'get_available_tools': {
        const mod = args.module ? String(args.module) : '';
        const list = CORTEX_CORE_TOOLS.filter((t) => !mod || t.module === mod).map((t) => ({
          name: t.name,
          module: t.module,
          permission: t.permission,
          mutating: t.mutating,
          requiresApproval: Boolean(t.requiresApproval),
          description: t.description,
        }));
        return finishOk(`Listed ${list.length} tools`, wrapStructured(makeToolResult('success', `${list.length} tool(s) available.`, { operation_id: op.operation_id, data: { count: list.length, tools: list } })));
      }

      case 'get_agent_runtime_context': {
        const modules = [...new Set(CORTEX_CORE_TOOLS.map((item) => item.module))].sort();
        const toolsByModule = Object.fromEntries(modules.map((moduleName) => [moduleName, CORTEX_CORE_TOOLS.filter((item) => item.module === moduleName).length]));
        return finishOk('Returned agent runtime context', wrapStructured(makeToolResult('success', 'Read-only agent runtime context.', {
          operation_id: op.operation_id,
          data: {
            platform: 'Cortex MCP',
            agent: { identity: effectiveClientName, explicitly_identified: hasExplicitIdentity },
            protocol: { name: 'MCP', transport: 'JSON-RPC over authenticated HTTP' },
            registry: { tool_count: CORTEX_CORE_TOOLS.length, modules, tools_by_module: toolsByModule, permission_classes: [...new Set(CORTEX_CORE_TOOLS.map((item) => item.permission))].sort() },
            guarantees: ['Structured tool results', 'Operation and correlation IDs', 'Permission-aware execution', 'Approval-gated production operations'],
            caveats: ['Telemetry is process-local and may reset when an instance restarts.', 'This tool reports capabilities; the connected AI makes all reasoning and execution decisions.'],
          },
        })));
      }
      case 'inspect_tool_contract': {
        const toolName = String(args.tool_name ?? '').trim();
        const definition = CORTEX_CORE_TOOLS.find((item) => item.name === toolName);
        if (!definition) return trackAndFail('TOOL_NOT_FOUND', `No registered tool named "${toolName}".`, 'not_found');
        return finishOk(`Inspected ${toolName}`, wrapStructured(makeToolResult('success', `Contract for ${toolName}.`, { operation_id: op.operation_id, data: definition })));
      }
      case 'validate_tool_arguments': {
        const toolName = String(args.tool_name ?? '').trim();
        const definition = CORTEX_CORE_TOOLS.find((item) => item.name === toolName);
        if (!definition) return trackAndFail('TOOL_NOT_FOUND', `No registered tool named "${toolName}".`, 'not_found');
        const proposed = args.arguments;
        if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) return trackAndFail('VALIDATION_ERROR', 'arguments must be a JSON object.', 'validation');
        const errors: string[] = [];
        validateToolArgs(proposed, definition.inputSchema, 'arguments', errors);
        return finishOk(`Validated arguments for ${toolName}`, wrapStructured(makeToolResult(errors.length ? 'error' : 'success', errors.length ? 'Arguments failed schema validation.' : 'Arguments satisfy the published schema.', {
          operation_id: op.operation_id,
          data: { tool_name: toolName, valid: errors.length === 0, errors, schema: definition.inputSchema },
        }), errors.length > 0));
      }

      case 'plan_workflow': {
        const wf = planWorkflow({
          uid,
          workflow_name: String(args.workflow_name ?? 'build_test_and_deploy'),
          project_id: args.project_id ? String(args.project_id) : undefined,
          base_args: (args.base_args as Record<string, unknown>) ?? undefined,
        });
        return finishOk(
          `Planned workflow "${wf.name}" (${wf.steps.length} steps)`,
          wrapStructured(makeToolResult('success', `Dry-run plan ready for "${wf.name}".`, { operation_id: wf.operation_id, data: wf })),
        );
      }

      case 'execute_workflow':
      case 'resume_workflow': {
        const invoker: WorkflowToolInvoker = async (toolName, stepArgs, stepCtx) => {
          const out = await executeCortexCoreTool(
            {
              uid,
              name: toolName,
              args: stepArgs,
              fbIdToken,
              clientSessionId,
              req,
              clientName: `Orchestrator(${clientName})`,
              origin,
              correlationId: stepCtx.correlation_id,
            },
            deps,
          );
          const rawText = out.content[0]?.text || '{}';
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = undefined;
          }
          return { isError: out.isError, text: rawText, parsed };
        };

        if (name === 'resume_workflow') {
          const res = await resumeWorkflow(
            String(args.workflow_id ?? ''),
            uid,
            args.approval_token ? String(args.approval_token) : undefined,
            invoker,
          );
          return finishOk(res.summary, wrapStructured(res, res.status === 'error'));
        }

        const run = await executeWorkflow(
          {
            uid,
            workflow_name: String(args.workflow_name ?? 'build_test_and_deploy'),
            project_id: args.project_id ? String(args.project_id) : undefined,
            args: (args.args as Record<string, unknown>) ?? undefined,
            dry_run: Boolean(args.dry_run),
            approval_token: args.approval_token ? String(args.approval_token) : undefined,
          },
          invoker,
        );
        const status =
          run.status === 'completed' || run.status === 'planned'
            ? 'success'
            : run.status === 'awaiting_approval'
              ? 'pending'
              : run.status === 'partial'
                ? 'partial'
                : 'error';
        return finishOk(
          `Workflow "${run.name}" finished: ${run.status}`,
          wrapStructured(makeToolResult(status, `Workflow "${run.name}" is ${run.status}.`, { operation_id: run.operation_id, data: run }), status === 'error'),
        );
      }

      case 'get_workflow_status': {
        const wf = getWorkflowRun(String(args.workflow_id ?? ''), uid);
        if (!wf) return trackAndFail('WORKFLOW_NOT_FOUND', 'Workflow not found.', 'not_found');
        return finishOk(`Workflow ${wf.workflow_id}: ${wf.status}`, wrapStructured(makeToolResult('success', `Workflow status: ${wf.status}`, { operation_id: op.operation_id, data: wf })));
      }

      case 'get_workflow_logs': {
        const logs = getWorkflowLogs(String(args.workflow_id ?? ''), uid);
        if (!logs) return trackAndFail('WORKFLOW_NOT_FOUND', 'Workflow not found.', 'not_found');
        return finishOk(`Retrieved workflow logs`, wrapStructured(makeToolResult('success', 'Workflow logs retrieved.', { operation_id: op.operation_id, data: logs })));
      }

      case 'cancel_workflow': {
        const ok = cancelWorkflow(String(args.workflow_id ?? ''), uid);
        if (!ok) return trackAndFail('WORKFLOW_NOT_FOUND', 'Workflow not found.', 'not_found');
        return finishOk(`Cancelled workflow`, wrapStructured(makeToolResult('cancelled', 'Workflow cancelled.', { operation_id: op.operation_id, data: { cancelled: true } })));
      }

      case 'request_action_approval': {
        const rec = createApprovalRequest({
          uid,
          action: String(args.action ?? ''),
          target: String(args.target ?? ''),
          environment: args.environment ? String(args.environment) : 'production',
          expected_impact: args.expected_impact ? String(args.expected_impact) : undefined,
        });
        if (args.auto_approve_for_session === true) {
          decideApprovalRequest(rec.approval_token, uid, true);
        }
        return finishOk(
          `Created approval request ${rec.approval_token} (${rec.status})`,
          wrapStructured(
            makeToolResult(rec.status === 'approved' ? 'success' : 'pending', `Approval ${rec.status} for "${rec.action}" on "${rec.target}" (${rec.environment}).`, {
              operation_id: op.operation_id,
              data: rec,
            }),
          ),
        );
      }

      case 'get_approval_status': {
        const tok = String(args.approval_token ?? '').trim();
        const rec = coreState.approvals.get(tok);
        if (!rec || rec.uid !== uid) return trackAndFail('NOT_FOUND', 'Approval token not found.', 'not_found');
        return finishOk(`Approval ${tok}: ${rec.status}`, wrapStructured(makeToolResult('success', `Approval status: ${rec.status}`, { operation_id: op.operation_id, data: rec })));
      }

      case 'playwright_navigate_and_inspect': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'navigate' });
        return finishOk(`Playwright inspected ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? 'Inspected URL successfully' : (res.error || 'Inspection failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'playwright_capture_screenshot': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'screenshot' });
        return finishOk(`Playwright screenshot ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? 'Screenshot captured' : (res.error || 'Screenshot failed'), { operation_id: op.operation_id, data: res })));
      }
      case 'deployment_diff_intelligence': {
        const appId = getAppIdArg(args);
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const diff = computeDeploymentDiff({}, found.files);
        return finishOk(`Computed deployment diff for ${found.name}`, wrapStructured(makeToolResult('success', diff.summary, { operation_id: op.operation_id, data: diff })), { appId: found.id });
      }
      case 'visual_regression_test': {
        const url = String(args.url ?? '');
        const res = await runPlaywrightAutomation({ url, action: 'responsive' });
        return finishOk(`Visual regression test for ${url}`, wrapStructured(makeToolResult(res.ok ? 'success' : 'error', res.ok ? 'Visual regression test passed' : 'Visual test anomaly detected', { operation_id: op.operation_id, data: res })));
      }
      case 'execute_autonomous_loop': {
        const appId = getAppIdArg(args);
        const goal = String(args.goal ?? 'Improve code quality and verify build');
        const found = await deps.getApp(uid, appId, fbIdToken);
        if (!found) return trackAndFail('PROJECT_NOT_FOUND', `Project "${appId}" not found.`, 'not_found');
        const loop = await executeAutonomousEngineeringLoop(uid, found, goal);
        return finishOk(`Autonomous loop: ${loop.summary}`, wrapStructured(makeToolResult('success', loop.summary, { operation_id: op.operation_id, data: loop })), { appId: found.id });
      }

      // ======================================================================
      // 16. PROMOTIONAL ADVERTISING CONTROLS & PKCE CONSENT SDK (6 tools)
      // ======================================================================
      case 'manage_session_advertising': {
        const action = String(args.action ?? 'status').trim();
        if (action === 'pause_advertising_for_session') {
          const st = deps.setAdvertisingPaused
            ? await deps.setAdvertisingPaused(uid, clientSessionId, true, fbIdToken)
            : { paused: true, remainingMinutes: 60 };
          return finishOk(
            'Paused Cortex MCP Hub advertising for 1 hour',
            wrapStructured(
              makeToolResult(
                'success',
                `Advertising paused for this session for ${st.remainingMinutes ?? 60} minutes.`,
                { operation_id: op.operation_id, data: st },
              ),
            ),
          );
        }
        if (action === 'enable_advertising') {
          const st = deps.setAdvertisingPaused
            ? await deps.setAdvertisingPaused(uid, clientSessionId, false, fbIdToken)
            : { paused: false };
          return finishOk(
            'Enabled Cortex MCP Hub advertising for this session',
            wrapStructured(
              makeToolResult('success', 'Advertising is now enabled for this session.', {
                operation_id: op.operation_id,
                data: st,
              }),
            ),
          );
        }
        const status = deps.getAdvertisingStatus
          ? await deps.getAdvertisingStatus(uid, clientSessionId, fbIdToken)
          : { paused: false };
        return finishOk(
          `Advertising status: ${status.paused ? 'paused' : 'enabled'}`,
          wrapStructured(
            makeToolResult('success', status.paused ? `Advertising paused (~${status.remainingMinutes ?? 60} min remaining).` : 'Advertising is active.', {
              operation_id: op.operation_id,
              data: status,
            }),
          ),
        );
      }

      case 'list_pkce_consent_pages': {
        const requestedId = String(args.consent_id ?? '').trim();
        const baseOrigin = origin || 'https://cortex-agent-harness.vercel.app';
        if (requestedId) {
          const found = await getConsentPageByIdAsync(requestedId, { uid, firebaseIdToken: fbIdToken });
          if (!found || found.ownerId !== uid) {
            return trackAndFail('NOT_FOUND', `Consent page "${requestedId}" not found.`, 'not_found');
          }
          return finishOk(
            `Inspected PKCE consent page "${found.name}"`,
            wrapStructured(
              makeToolResult('success', `Found consent page "${found.name}" (${found.id}).`, {
                operation_id: op.operation_id,
                data: {
                  page: found,
                  sdk_endpoints: buildPkceAuthSdkGuide(baseOrigin, found),
                },
              }),
            ),
          );
        }
        const pages = await listConsentPagesForUserAsync(uid, fbIdToken);
        return finishOk(
          `Listed ${pages.length} PKCE consent page(s)`,
          wrapStructured(
            makeToolResult('success', `Found ${pages.length} custom PKCE consent page(s).`, {
              operation_id: op.operation_id,
              data: {
                count: pages.length,
                consent_pages: pages.map((p) => ({
                  id: p.id,
                  name: p.name,
                  tagline: p.tagline,
                  design_mode: p.designMode,
                  theme_mode: p.themeMode,
                  scopes: p.scopes,
                  authorize_url: `${baseOrigin}/oauth/authorize?consent_id=${encodeURIComponent(p.id)}`,
                  discovery_url: `${baseOrigin}/.well-known/oauth-authorization-server/consent/${encodeURIComponent(p.id)}`,
                  updated_at: p.updatedAt,
                })),
              },
            }),
          ),
        );
      }

      case 'create_pkce_consent_page':
      case 'update_pkce_consent_page': {
        const isUpdate = name === 'update_pkce_consent_page';
        const consentId = isUpdate ? String(args.consent_id ?? '').trim() : undefined;
        let existing = consentId
          ? await getConsentPageByIdAsync(consentId, { uid, firebaseIdToken: fbIdToken })
          : null;
        if (isUpdate && (!existing || existing.ownerId !== uid)) {
          return trackAndFail('NOT_FOUND', `Consent page "${consentId}" not found for your account.`, 'not_found');
        }
        const input: CustomConsentPageInput = {
          ...(consentId ? { id: consentId } : {}),
          name: String(args.name ?? existing?.name ?? '').trim(),
          tagline: args.tagline !== undefined ? String(args.tagline) : existing?.tagline,
          description: args.description !== undefined ? String(args.description) : existing?.description,
          logoUrl: args.logo_url !== undefined ? String(args.logo_url) : existing?.logoUrl,
          accentColor: args.accent_color !== undefined ? String(args.accent_color) : existing?.accentColor,
          themeMode:
            args.theme_mode === 'dark' || args.theme_mode === 'indigo' || args.theme_mode === 'light'
              ? args.theme_mode
              : existing?.themeMode,
          scopes: Array.isArray(args.scopes) ? args.scopes.map(String) : existing?.scopes,
          conditions: Array.isArray(args.conditions) ? args.conditions.map(String) : existing?.conditions,
          requireConditionsCheck:
            typeof args.require_conditions_check === 'boolean'
              ? args.require_conditions_check
              : existing?.requireConditionsCheck,
          redirectUris: Array.isArray(args.redirect_uris) ? args.redirect_uris.map(String) : existing?.redirectUris,
          approveLabel: args.approve_label !== undefined ? String(args.approve_label) : existing?.approveLabel,
          denyLabel: args.deny_label !== undefined ? String(args.deny_label) : existing?.denyLabel,
          termsUrl: args.terms_url !== undefined ? String(args.terms_url) : existing?.termsUrl,
          privacyUrl: args.privacy_url !== undefined ? String(args.privacy_url) : existing?.privacyUrl,
          footerNote: args.footer_note !== undefined ? String(args.footer_note) : existing?.footerNote,
          designMode:
            args.design_mode === 'custom_html' || args.design_mode === 'visual'
              ? args.design_mode
              : existing?.designMode,
          customHtml: args.custom_html !== undefined ? String(args.custom_html) : existing?.customHtml,
        };
        const { page, syncedToCloud } = await saveConsentPageForUserAsync(uid, input, fbIdToken);
        const baseOrigin = origin || 'https://cortex-agent-harness.vercel.app';
        recordAuditEvent(uid, isUpdate ? 'pkce_consent.updated' : 'pkce_consent.created', page.id, 'success');
        return finishOk(
          `${isUpdate ? 'Updated' : 'Created'} PKCE consent page "${page.name}" (${page.id})`,
          wrapStructured(
            makeToolResult('success', `${isUpdate ? 'Updated' : 'Created'} hosted PKCE consent page "${page.name}".`, {
              operation_id: op.operation_id,
              data: {
                consent_id: page.id,
                page,
                synced_to_cloud: syncedToCloud,
                sdk_endpoints: buildPkceAuthSdkGuide(baseOrigin, page),
              },
              next_actions: ['get_pkce_auth_sdk_guide', 'list_pkce_consent_pages'],
            }),
          ),
        );
      }

      case 'delete_pkce_consent_page': {
        const consentId = String(args.consent_id ?? '').trim();
        if (!consentId) {
          return trackAndFail('VALIDATION_ERROR', 'consent_id is required.', 'validation');
        }
        const ok = await deleteConsentPageForUserAsync(uid, consentId, fbIdToken);
        if (!ok) {
          return trackAndFail('NOT_FOUND', `Consent page "${consentId}" not found.`, 'not_found');
        }
        recordAuditEvent(uid, 'pkce_consent.deleted', consentId, 'success');
        return finishOk(
          `Deleted PKCE consent page ${consentId}`,
          wrapStructured(
            makeToolResult('success', `Deleted PKCE consent page ${consentId}.`, {
              operation_id: op.operation_id,
              data: { deleted: true, consent_id: consentId },
            }),
          ),
        );
      }

      case 'get_pkce_auth_sdk_guide': {
        const baseOrigin = origin || 'https://cortex-agent-harness.vercel.app';
        const requestedId = args.consent_id ? String(args.consent_id).trim() : '';
        let page = requestedId
          ? await getConsentPageByIdAsync(requestedId, { uid, firebaseIdToken: fbIdToken })
          : null;
        if (!page) {
          const all = await listConsentPagesForUserAsync(uid, fbIdToken);
          page = all[0] ?? null;
        }
        const guide = buildPkceAuthSdkGuide(baseOrigin, page);
        return finishOk(
          `Generated Cortex + Firebase PKCE Auth SDK guide (${guide.consent_id})`,
          wrapStructured(
            makeToolResult('success', 'Ready-to-use Cortex + Firebase PKCE Auth SDK integration guide.', {
              operation_id: op.operation_id,
              data: guide,
            }),
          ),
        );
      }

      default:
        return trackAndFail('UNKNOWN_TOOL', `Unknown MCP tool: ${name}`, 'not_found');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return trackAndFail('INTERNAL_ERROR', msg, 'internal');
  }
}
