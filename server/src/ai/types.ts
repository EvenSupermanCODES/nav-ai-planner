import type { AccessibilityStatus, MapsProvider } from '../maps/types.js';

export const PROMPT_VERSION = 'nav-orchestrator-v3' as const;

export type PreferenceKey = 'coffeeChain' | 'avoidTolls' | 'accessibilityNeed';

export interface ActivePreference {
  key: PreferenceKey;
  value: string;
}

export interface CandidatePlaceSummary {
  refId: string;
  label: string;
  formattedAddress: string;
  accessibilityStatus: AccessibilityStatus;
}

export interface ConfirmedSelection {
  refId: string;
  label: string;
  formattedAddress: string;
  accessibilityStatus: AccessibilityStatus;
}

export interface DraftPreviewPayload {
  origin: {
    refId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
  };
  stops: Array<{
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    visitMinutes: number;
    accessibilityStatus: AccessibilityStatus;
    selectionRationale?: string;
  }>;
  destination: {
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    accessibilityStatus: AccessibilityStatus;
  };
  distanceM: number;
  displayDistanceKm?: string;
  driveDurationS: number;
  visitDurationS: number;
  totalDurationS: number;
  etaUtc: string;
  etaLocal: string;
  timezone: string;
  deadlineUtc: string | null;
  deadlineFeasible: boolean | null;
  slackMinutes: number | null;
  encodedPolyline: string;
  legs: Array<{ distanceM: number; durationS: number; displayDistanceKm?: string }>;
  providerMode: 'live' | 'fixture';
  retries: number;
}

export interface ToolCallTelemetry {
  round: number;
  toolName: string;
  outcome: 'ok' | 'rejected' | 'error';
  elapsedMs: number;
  retries: number;
  errorCode?: string;
}

export interface LlmUsageStats {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export type OrchestratorStatus = 'clarifying' | 'ready' | 'fallback_manual';
export type ProviderModeSummary = 'live' | 'fixture' | 'mixed';

export interface PriorClarificationContext {
  draftId: string;
  pendingQuestion?: string | null;
  candidateRefs: CandidatePlaceSummary[];
  preservedRefs?: CandidatePlaceSummary[];
  confirmedSelections?: ConfirmedSelection[];
  originalPrompt?: string | null;
  pendingQueries?: string[];
  selectedRefId?: string;
}

export interface OrchestratorInput {
  userId: string;
  originRef: string;
  originLabel: string;
  originCoords?: { lat: number; lng: number };
  prompt: string;
  deadlineUtc?: string | null;
  timezone: string;
  priorContext?: PriorClarificationContext;
  caseId?: string;
  llmModeOverride?: 'fixture' | 'live';
  mapsModeOverride?: 'fixture' | 'live';
  llmProviderOverride?: LlmProvider;
  mapsProviderOverride?: MapsProvider;
}

interface OrchestratorOutputBase {
  activePreferences: ActivePreference[];
  candidateRefs: CandidatePlaceSummary[];
  promptVersion: typeof PROMPT_VERSION;
  providerMode: ProviderModeSummary;
  toolTelemetry: ToolCallTelemetry[];
  usage: LlmUsageStats;
  elapsedMs: number;
}

export interface ClarifyingOrchestratorOutput extends OrchestratorOutputBase {
  status: 'clarifying';
  question: string;
  pendingQueries: string[];
}

export interface ReadyOrchestratorOutput extends OrchestratorOutputBase {
  status: 'ready';
  summary: string;
  originRef: string;
  stopRefs: string[];
  destinationRef: string;
  preview: DraftPreviewPayload;
}

export interface FallbackOrchestratorOutput extends OrchestratorOutputBase {
  status: 'fallback_manual';
  code: 'AI_TIMEOUT' | 'AI_UNAVAILABLE';
  message: string;
  preservedOriginRef: string;
}

export type OrchestratorOutput =
  | ClarifyingOrchestratorOutput
  | ReadyOrchestratorOutput
  | FallbackOrchestratorOutput;

export interface LlmToolDefinition {
  type: 'function';
  name: string;
  description: string;
  strict: true;
  parameters: Record<string, unknown>;
}

export interface LlmFunctionCall {
  type: 'function_call';
  call_id: string;
  name: string;
  arguments: string;
}

export interface LlmFunctionCallOutput {
  type: 'function_call_output';
  call_id: string;
  output: string;
}

export interface LlmUserMessageItem {
  type: 'message';
  role: 'user';
  content: string;
}

export type LlmConversationItem =
  | LlmUserMessageItem
  | LlmFunctionCall
  | LlmFunctionCallOutput;

export interface LlmContextMeta {
  originRef: string;
  originLabel: string;
  prompt: string;
  activePreferences: ActivePreference[];
  deadlineUtc: string | null;
  timezone: string;
  priorContext?: PriorClarificationContext;
}

export interface LlmTurnResult {
  functionCalls: LlmFunctionCall[];
  textOutput: string;
  usage: LlmUsageStats;
}

export interface LlmProvider {
  readonly mode: 'fixture' | 'live';
  nextTurn(params: {
    instructions: string;
    input: LlmConversationItem[];
    tools: LlmToolDefinition[];
    signal: AbortSignal;
    contextMeta: LlmContextMeta;
  }): Promise<LlmTurnResult>;
}
