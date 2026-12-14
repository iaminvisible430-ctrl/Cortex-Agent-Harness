export type AgentPresetId = 'standard' | 'ptc' | 'minimal' | 'cordis';

export type PermissionPreset = 'auto' | 'ask-writes' | 'read-only';

export type ToolCategory =
  | 'filesystem'
  | 'editing'
  | 'search'
  | 'research'
  | 'code'
  | 'planning'
  | 'memory'
  | 'compute'
  | 'terminal'
  | 'mcp'
  | 'runtime'
  | 'cordis'
  | 'custom';

export interface PresetDefinition {
  id: AgentPresetId;
  name: string;
  tagline: string;
  description: string;
  toolMode: 'native' | 'ptc';
  plugins: string[];
  highlightedTools: string[];
}

export interface PluginDescriptor {
  id: string;
  name: string;
  packageName: string;
  category: 'core' | 'tools' | 'context' | 'extension' | 'custom';
  description: string;
  inject: string[];
  provides: string[];
  tools: string[];
  state: 'active' | 'unloaded' | 'failed';
  scope: 'root' | 'agent';
  removable: boolean;
  sourceCode?: string;
}

export interface CustomPluginSpec {
  id: string;
  name: string;
  description: string;
  toolName: string;
  toolDescription: string;
  parameterName: string;
  parameterDescription: string;
  handlerCode: string;
  enabled: boolean;
  createdAt: number;
}

export interface WorkspaceFile {
  path: string;
  content: string;
  language: string;
  updatedAt: number;
}

export interface WorkspaceCheckpoint {
  id: string;
  name: string;
  description: string;
  fileCount: number;
  files: Record<string, WorkspaceFile>;
  createdAt: number;
}

export interface AccountApp {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  entryFile: string;
  source: 'cortex' | 'mcp' | 'manual';
  files: Record<string, WorkspaceFile>;
  createdAt: number;
  updatedAt: number;
}

export interface McpTokenMeta {
  id: string;
  ownerId: string;
  label: string;
  prefix: string;
  tokenHash: string;
  clientTarget: 'gemini' | 'gpt' | 'claude' | 'universal';
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface McpActivity {
  id: string;
  ownerId: string;
  toolName: string;
  clientName: string;
  status: 'success' | 'error';
  summary: string;
  appId?: string;
  appName?: string;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

export type OAuthProviderId = 'github' | 'vercel';

export interface ProviderAccountInfo {
  id: string;
  username: string;
  name: string;
  email?: string;
  avatarUrl?: string;
  profileUrl?: string;
  connectedAt: number;
}

export interface ProviderOAuthStatus {
  provider: OAuthProviderId;
  configured: boolean;
  connected: boolean;
  cloudSynced?: boolean;
  callbackUrl: string;
  pkceSupported: boolean;
  authMode?: 'pkce' | 'integration' | 'token';
  integrationSlug?: string;
  scopes: string[];
  account: ProviderAccountInfo | null;
}

export interface ProviderConnectionsStatus {
  github: ProviderOAuthStatus;
  vercel: ProviderOAuthStatus;
  clientSessionId?: string;
  lastError?: {
    provider: OAuthProviderId;
    message: string;
    at: number;
  } | null;
}

export interface McpToolSummary {
  name: string;
  description: string;
}

export type CustomMcpAuthMethod =
  | 'pkce'
  | 'client_credentials'
  | 'bearer'
  | 'api_key'
  | 'none';

export interface CustomMcpServerInput {
  name: string;
  endpointUrl: string;
  description?: string;
  category?: string;
  logoId?: string;
  logoUrl?: string;
  authMethod: CustomMcpAuthMethod;
  clientId?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string;
  bearerToken?: string;
  clientSecret?: string;
  apiKeyHeader?: string;
  apiKeyValue?: string;
}

export interface McpServerDefinition {
  id: string;
  name: string;
  packageName: string;
  category: string;
  description: string;
  authMode: 'signin' | 'token' | 'builtin';
  requiresSignIn: boolean;
  connected: boolean;
  tools: McpToolSummary[];
  isCustom?: boolean;
  endpointUrl?: string;
  logoId?: string;
  logoUrl?: string;
  customAuthMethod?: CustomMcpAuthMethod;
  clientId?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string;
  hasSecret?: boolean;
  secretHint?: string;
  pkceAuthorized?: boolean;
  lastError?: string;
}

export interface TerminalEntry {
  id: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  cwd: string;
  timestamp: number;
}

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'low' | 'medium' | 'high';
}

export interface PlanState {
  active: boolean;
  title: string;
  summary: string;
  steps: string[];
  approved: boolean;
  updatedAt: number;
}

export interface MemoryEntry {
  key: string;
  value: string;
  scope: 'global' | 'session';
  pinned: boolean;
  updatedAt: number;
}

export interface SavedPrompt {
  id: string;
  title: string;
  content: string;
  createdAt: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  category: ToolCategory;
  args: Record<string, unknown>;
  status: 'pending_approval' | 'running' | 'completed' | 'denied' | 'error';
  result?: string;
  error?: string;
  durationMs?: number;
  requiresApproval?: boolean;
  startedAt: number;
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  toolCalls?: ToolCallRecord[];
  createdAt: number;
  turnNumber: number;
  presetId: AgentPresetId;
  model?: string;
  durationMs?: number;
}

export interface TrajectoryEvent {
  id: string;
  timestamp: number;
  turn: number;
  step: number;
  kind:
    | 'turn_start'
    | 'context_assembled'
    | 'model_request'
    | 'tool_call'
    | 'approval_wait'
    | 'tool_result'
    | 'guard_warning'
    | 'plugin_mounted'
    | 'turn_end'
    | 'error';
  label: string;
  detail?: string;
  durationMs?: number;
}

export interface PromptSectionSnapshot {
  id: string;
  title: string;
  pluginId: string;
  chars: number;
  content: string;
}

export interface PromptAssembly {
  totalChars: number;
  estimatedTokens: number;
  sections: PromptSectionSnapshot[];
  rendered: string;
  assembledAt: number;
}

export interface SessionState {
  id: string;
  title: string;
  presetId: AgentPresetId;
  permissionPreset: PermissionPreset;
  model: string;
  createdAt: number;
  updatedAt: number;
  messages: ConversationMessage[];
  files: Record<string, WorkspaceFile>;
  checkpoints: WorkspaceCheckpoint[];
  todos: TodoItem[];
  plan: PlanState;
  memory: Record<string, MemoryEntry>;
  customPlugins: CustomPluginSpec[];
  plugins: PluginDescriptor[];
  trajectory: TrajectoryEvent[];
  lastPromptAssembly: PromptAssembly | null;
  disabledTools: string[];
  connectedMcpServers?: string[];
}

export interface ToolVerificationResult {
  name: string;
  category: ToolCategory;
  isWrite: boolean;
  status: 'passed' | 'failed';
  durationMs: number;
  detail: string;
}

export type StreamEvent =
  | { type: 'turn/start'; turn: number; userMessage: ConversationMessage }
  | { type: 'context/assembled'; assembly: PromptAssembly }
  | { type: 'trajectory/event'; event: TrajectoryEvent }
  | { type: 'assistant/delta'; messageId: string; delta: string; accumulated: string }
  | { type: 'tool/call'; messageId: string; toolCall: ToolCallRecord }
  | { type: 'tool/approval-required'; messageId: string; approvalId: string; toolCall: ToolCallRecord }
  | { type: 'tool/result'; messageId: string; toolCall: ToolCallRecord }
  | { type: 'todo/update'; todos: TodoItem[] }
  | { type: 'plan/update'; plan: PlanState }
  | { type: 'memory/update'; memory: Record<string, MemoryEntry>; globalMemory?: Record<string, MemoryEntry> }
  | { type: 'workspace/update'; files: Record<string, WorkspaceFile>; checkpoints?: WorkspaceCheckpoint[] }
  | { type: 'account/app-saved'; app: AccountApp }
  | { type: 'cordis/update'; plugins: PluginDescriptor[]; customPlugins: CustomPluginSpec[] }
  | { type: 'assistant/message'; message: ConversationMessage }
  | { type: 'turn/end'; session: SessionState; reason: 'completed' | 'aborted' | 'max_steps' | 'error' }
  | { type: 'error'; message: string };

export type AiProviderId = 'gemini' | 'openai' | 'claude' | 'custom';

export interface AiProviderPublicConfig {
  provider: AiProviderId;
  label: string;
  configured: boolean;
  isDefaultPlatform?: boolean;
  baseUrl?: string;
  model: string;
  keyHint?: string;
  verifiedAt?: number;
  error?: string;
}

export interface AiProvidersStatus {
  activeProvider: AiProviderId;
  activeModel: string;
  providers: Record<AiProviderId, AiProviderPublicConfig>;
}

export type ToolResultStatus = 'success' | 'partial' | 'error' | 'pending' | 'cancelled';

export type ErrorCategory =
  | 'validation'
  | 'authentication'
  | 'authorization'
  | 'not_found'
  | 'conflict'
  | 'rate_limit'
  | 'provider'
  | 'runtime'
  | 'build'
  | 'deployment'
  | 'security'
  | 'timeout'
  | 'internal';

export interface CortexErrorObject {
  code: string;
  message: string;
  category: ErrorCategory;
  retryable: boolean;
  details_redacted?: string;
  suggested_resolution?: string;
}

export interface CortexToolResult<T = unknown> {
  status: ToolResultStatus;
  data?: T;
  summary: string;
  warnings?: string[];
  errors?: CortexErrorObject[];
  operation_id?: string;
  next_actions?: string[];
}

export type ToolPermissionLevel =
  | 'read'
  | 'write_project'
  | 'execute_safe_commands'
  | 'manage_repository'
  | 'manage_environment_metadata'
  | 'write_secrets'
  | 'deploy_preview'
  | 'deploy_production'
  | 'manage_domains'
  | 'manage_database'
  | 'admin';

export interface CortexWorkflowStep {
  index: number;
  tool: string;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'awaiting_approval';
  requiresApproval?: boolean;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  summary?: string;
  error?: string;
}

export interface CortexWorkflowRun {
  workflow_id: string;
  operation_id: string;
  correlation_id: string;
  name: string;
  project_id?: string;
  status: 'planned' | 'running' | 'awaiting_approval' | 'completed' | 'partial' | 'failed' | 'cancelled';
  dry_run: boolean;
  steps: CortexWorkflowStep[];
  createdAt: number;
  updatedAt: number;
  approval_id?: string;
}

export type AdminStorageMode = 'device_primary' | 'dual_sync' | 'device_backup_only';

export interface AdminStorageConfig {
  storageMode: AdminStorageMode;
  autoSyncIntervalSec: number;
  allowNewUsers: boolean;
  defaultUserMaxApps: number;
  deviceNodeLabel: string;
  lastDeviceSyncAt?: number;
  remoteBridgeUrl?: string;
  remoteBridgeHasToken?: boolean;
}

export interface AdminManagedUserRecord {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  suspended?: boolean;
  maxAppsOverride?: number;
  notes?: string;
  appCount: number;
  activityCount: number;
  customMcpCount: number;
  sessionCount?: number;
}

export interface AdminUserBundle {
  user: AdminManagedUserRecord;
  apps: AccountApp[];
  activities: McpActivity[];
  customMcps: McpServerDefinition[];
  sessions?: SessionState[];
  exportedAt: number;
}

export type DeviceBackendMutation =
  | {
      id: string;
      timestamp: number;
      type: 'upsert_user_meta';
      uid: string;
      user: Partial<AdminManagedUserRecord>;
    }
  | {
      id: string;
      timestamp: number;
      type: 'upsert_app';
      uid: string;
      app: AccountApp;
    }
  | {
      id: string;
      timestamp: number;
      type: 'delete_app';
      uid: string;
      appId: string;
    }
  | {
      id: string;
      timestamp: number;
      type: 'append_activity';
      uid: string;
      activity: McpActivity;
    }
  | {
      id: string;
      timestamp: number;
      type: 'save_custom_mcps';
      uid: string;
      customMcps: McpServerDefinition[];
    }
  | {
      id: string;
      timestamp: number;
      type: 'upsert_session';
      uid: string;
      session: SessionState;
    }
  | {
      id: string;
      timestamp: number;
      type: 'delete_session';
      uid: string;
      sessionId: string;
    }
  | {
      id: string;
      timestamp: number;
      type: 'delete_user';
      uid: string;
    };

export type DeviceBackendMutationInput = DeviceBackendMutation extends infer T
  ? T extends DeviceBackendMutation
    ? Omit<T, 'id' | 'timestamp'>
    : never
  : never;

export type DeviceRelayCommand =
  | {
      reqId: string;
      type: 'hello';
      pendingMutations: DeviceBackendMutation[];
      config: AdminStorageConfig;
      hydrateRequested: boolean;
    }
  | {
      reqId: string;
      type: 'write_mutation';
      mutation: DeviceBackendMutation;
    }
  | {
      reqId: string;
      type: 'read_user_bundle';
      uid: string;
    }
  | {
      reqId: string;
      type: 'read_all_bundles';
    };

export interface DeviceBackendIoEvent {
  id: string;
  timestamp: number;
  op: 'read' | 'write' | 'delete' | 'sync';
  target: string;
  detail: string;
  status: 'ok' | 'queued' | 'error';
}

export interface DeviceLiveStatus {
  online: boolean;
  deviceLabel: string;
  connectedAt?: number;
  lastHeartbeatAt?: number;
  readsServed: number;
  writesSaved: number;
  pendingQueueLength: number;
  storageMode: AdminStorageMode;
}

export type ConsentDesignMode = 'visual' | 'custom_html';

export type ConsentThemeMode = 'light' | 'dark' | 'indigo';

export interface CustomConsentPage {
  id: string;
  ownerId: string;
  name: string;
  tagline: string;
  description: string;
  logoUrl?: string;
  accentColor: string;
  themeMode: ConsentThemeMode;
  scopes: string[];
  conditions: string[];
  requireConditionsCheck: boolean;
  redirectUris: string[];
  approveLabel: string;
  denyLabel: string;
  termsUrl?: string;
  privacyUrl?: string;
  footerNote?: string;
  designMode: ConsentDesignMode;
  customHtml?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CustomConsentPageInput {
  id?: string;
  name: string;
  tagline?: string;
  description?: string;
  logoUrl?: string;
  accentColor?: string;
  themeMode?: ConsentThemeMode;
  scopes?: string[];
  conditions?: string[];
  requireConditionsCheck?: boolean;
  redirectUris?: string[];
  approveLabel?: string;
  denyLabel?: string;
  termsUrl?: string;
  privacyUrl?: string;
  footerNote?: string;
  designMode?: ConsentDesignMode;
  customHtml?: string;
}

export interface CortexUserSettings {
  defaultPreset: AgentPresetId;
  defaultPermission: PermissionPreset;
  autoPollMcpApps: boolean;
  pollIntervalSec: number;
  showToolTrajectories: boolean;
  compactSidebar: boolean;
}


