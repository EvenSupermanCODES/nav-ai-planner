import { randomBytes } from 'node:crypto';
import OpenAI from 'openai';
import type { FunctionTool, ResponseInputItem } from 'openai/resources/responses/responses.js';
import { config } from '../config.js';
import { query } from '../db.js';
import type { AccessibilityStatus } from '../maps/types.js';
import type {
  ActivePreference,
  CandidatePlaceSummary,
  ConfirmedSelection,
  LlmContextMeta,
  LlmConversationItem,
  LlmFunctionCall,
  LlmProvider,
  LlmToolDefinition,
  LlmTurnResult,
  LlmUsageStats,
} from './types.js';

export type LlmErrorCode = 'AI_TIMEOUT' | 'AI_UNAVAILABLE';

export class LlmError extends Error {
  constructor(
    public readonly code: LlmErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export function logSanitizedError(tag: string, err: unknown): void {
  const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const status = typeof rec?.status === 'number' ? rec.status : null;
  const code =
    typeof rec?.code === 'string' || typeof rec?.code === 'number' ? String(rec.code) : null;
  const name =
    err instanceof Error && err.name
      ? err.name
      : typeof rec?.name === 'string' && rec.name
        ? rec.name
        : 'UnknownError';
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof rec?.message === 'string'
        ? rec.message
        : 'Unknown error';
  const message = rawMessage
    .replace(/[\r\n]+/g, ' ')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)\b/gi, '[REDACTED]')
    .slice(0, 300);

  console.error(
    `[${tag}] status=${status ?? 'none'} code=${code ?? 'none'} name=${name} message=${JSON.stringify(message)}`
  );
}

export function estimateResponsesCostUsd(inputTokens: number, outputTokens: number): number {
  const cost = (inputTokens * 0.1 + outputTokens * 0.5) / 1_000_000;
  return Number(cost.toFixed(6));
}

function makeCallId(): string {
  return `call_${randomBytes(6).toString('hex')}`;
}

export class LiveOpenAiProvider implements LlmProvider {
  readonly mode = 'live' as const;
  private client: OpenAI | null = null;

  private getClient(): OpenAI {
    if (!config.OPENAI_API_KEY) {
      throw new LlmError('AI_UNAVAILABLE', 'OPENAI_API_KEY is not configured.');
    }
    if (!this.client) {
      this.client = new OpenAI({
        apiKey: config.OPENAI_API_KEY,
        timeout: config.AI_TIMEOUT_MS,
        maxRetries: 0,
      });
    }
    return this.client;
  }

  private async recordUsageCounter(): Promise<void> {
    await query(
      `INSERT INTO api_usage_counters (usage_date, service, call_count)
       VALUES (CURRENT_DATE, 'openai_responses', 1)
       ON CONFLICT (usage_date, service)
       DO UPDATE SET call_count = api_usage_counters.call_count + 1`
    );
  }

  async nextTurn(params: {
    instructions: string;
    input: LlmConversationItem[];
    tools: LlmToolDefinition[];
    signal: AbortSignal;
    contextMeta: LlmContextMeta;
  }): Promise<LlmTurnResult> {
    if (params.signal.aborted) {
      throw new LlmError('AI_TIMEOUT', 'AI planning deadline exceeded before model call.');
    }

    const client = this.getClient();

    // Stateless replay: omit previous_response_id, strip server-only item ids,
    // and never replay plain reasoning items without encrypted_content.
    const replayInput: ResponseInputItem[] = params.input.map((item) => {
      if (item.type === 'message') {
        return {
          role: 'user',
          content: item.content,
        };
      }
      if (item.type === 'function_call') {
        return {
          type: 'function_call',
          call_id: item.call_id,
          name: item.name,
          arguments: item.arguments,
        };
      }
      return {
        type: 'function_call_output',
        call_id: item.call_id,
        output: item.output,
      };
    });

    const sdkTools: FunctionTool[] = params.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      strict: t.strict,
      parameters: t.parameters,
    }));

    await this.recordUsageCounter();

    try {
      const response = await client.responses.create(
        {
          model: config.OPENAI_MODEL,
          store: false,
          reasoning: { effort: 'low' },
          max_output_tokens: config.MAX_OUTPUT_TOKENS,
          instructions: params.instructions,
          input: replayInput,
          tools: sdkTools,
        },
        { signal: params.signal }
      );

      const functionCalls: LlmFunctionCall[] = [];
      for (const item of response.output ?? []) {
        // Skip reasoning items without encrypted_content and strip server-only ids.
        if (item.type === 'function_call') {
          functionCalls.push({
            type: 'function_call',
            call_id: item.call_id,
            name: item.name,
            arguments: item.arguments,
          });
        }
      }

      const inputTokens = response.usage?.input_tokens ?? 0;
      const outputTokens = response.usage?.output_tokens ?? 0;
      const usage: LlmUsageStats = {
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateResponsesCostUsd(inputTokens, outputTokens),
      };

      return {
        functionCalls,
        textOutput: response.output_text ?? '',
        usage,
      };
    } catch (err) {
      logSanitizedError('LiveOpenAiProvider', err);
      const isAbort =
        params.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' ||
            err.name === 'APIUserAbortError' ||
            err.name === 'APIConnectionTimeoutError' ||
            /abort|timeout/i.test(err.message)));
      if (isAbort) {
        throw new LlmError(
          'AI_TIMEOUT',
          `AI planner exceeded the ${config.AI_TIMEOUT_MS}ms deadline.`
        );
      }
      throw new LlmError('AI_UNAVAILABLE', 'AI planner is temporarily unavailable.');
    }
  }
}

export const UNRESOLVED_PENDING_PREFIX = '__unresolved__:';
export const EXPLICIT_STOP_PENDING_PREFIX = '__explicit__:';
export const DEST_PENDING_PREFIX = '__dest__:';
export const DEST_REF_PENDING_PREFIX = '__dest_ref__:';
export const SELECTED_REF_PENDING_PREFIX = '__selected_ref__:';
export const CONFIRMED_SELECTION_PENDING_PREFIX = '__confirmed_sel__:';
export const ORIGINAL_PROMPT_PENDING_PREFIX = '__orig_prompt__:';
export const SUPPORTED_FIXTURE_PLACES_HINT =
  'Avalon Mall, Village Shopping Centre, Memorial University, Harbour View Cafe, coffee, gas, pharmacy';

function normalizeConfirmedAccessibility(raw: unknown): AccessibilityStatus {
  if (raw === 'accessible' || raw === 'limited' || raw === 'not_accessible') {
    return raw;
  }
  return 'unknown';
}

export interface ParsedStopQuery {
  query: string;
  tool: 'search_places' | 'geocode_place';
  explicit?: boolean;
}

export type PreservedDestination =
  | { kind: 'ref'; refId: string }
  | { kind: 'query'; query: string; tool: 'search_places' | 'geocode_place' };

export interface ParsedFixtureIntent {
  stopQueries: ParsedStopQuery[];
  destination:
    | { kind: 'ambiguous_mall'; query: 'mall' }
    | { kind: 'resolved_query'; query: string; tool: 'search_places' | 'geocode_place' }
    | null;
  unresolvedClauses: string[];
  appliedCoffeePreference: string | null;
}

export function encodePendingQueries(
  stopQueries: ParsedStopQuery[],
  unresolvedClauses: string[],
  preservedDestination?: PreservedDestination | null,
  selectedRefIds?: string[],
  confirmedSelections?: ConfirmedSelection[],
  originalPrompt?: string | null
): string[] {
  const encoded: string[] = [];
  if (typeof originalPrompt === 'string' && originalPrompt.trim().length > 0) {
    encoded.push(`${ORIGINAL_PROMPT_PENDING_PREFIX}${originalPrompt.trim()}`);
  }
  if (preservedDestination) {
    if (preservedDestination.kind === 'ref' && preservedDestination.refId.trim()) {
      encoded.push(`${DEST_REF_PENDING_PREFIX}${preservedDestination.refId.trim()}`);
    } else if (preservedDestination.kind === 'query' && preservedDestination.query.trim()) {
      encoded.push(`${DEST_PENDING_PREFIX}${preservedDestination.query.trim()}`);
    }
  }
  const seenConfirmedRefs = new Set<string>();
  for (const sel of confirmedSelections ?? []) {
    const cleanRefId = sel.refId?.trim();
    if (!cleanRefId || seenConfirmedRefs.has(cleanRefId)) continue;
    seenConfirmedRefs.add(cleanRefId);
    const normalized: ConfirmedSelection = {
      refId: cleanRefId,
      label: String(sel.label ?? cleanRefId),
      formattedAddress: String(sel.formattedAddress ?? ''),
      accessibilityStatus: normalizeConfirmedAccessibility(sel.accessibilityStatus),
    };
    encoded.push(`${CONFIRMED_SELECTION_PENDING_PREFIX}${JSON.stringify(normalized)}`);
  }
  const seenSelectedRefs = new Set<string>();
  const allSelectedRefIds = [
    ...(confirmedSelections ?? []).map((s) => s.refId),
    ...(selectedRefIds ?? []),
  ];
  for (const refId of allSelectedRefIds) {
    const clean = refId?.trim();
    if (!clean || seenSelectedRefs.has(clean)) continue;
    seenSelectedRefs.add(clean);
    encoded.push(`${SELECTED_REF_PENDING_PREFIX}${clean}`);
  }
  const seenStops = new Set<string>();
  for (const sq of stopQueries) {
    const key = sq.query.trim().toLowerCase();
    if (!key || seenStops.has(key)) continue;
    seenStops.add(key);
    encoded.push(sq.explicit ? `${EXPLICIT_STOP_PENDING_PREFIX}${sq.query.trim()}` : sq.query.trim());
  }
  const seenUnresolved = new Set<string>();
  for (const clause of unresolvedClauses) {
    const clean = clause.trim();
    const key = clean.toLowerCase();
    if (!clean || seenUnresolved.has(key)) continue;
    seenUnresolved.add(key);
    encoded.push(`${UNRESOLVED_PENDING_PREFIX}${clean}`);
  }
  return encoded;
}

export function decodePendingQueries(rawPendingQueries: string[]): {
  stopQueries: ParsedStopQuery[];
  unresolvedClauses: string[];
  preservedDestination: PreservedDestination | null;
  selectedRefIds: string[];
  confirmedSelections: ConfirmedSelection[];
  originalPrompt: string | null;
} {
  const stopQueries: ParsedStopQuery[] = [];
  const unresolvedClauses: string[] = [];
  const selectedRefIds: string[] = [];
  const confirmedSelections: ConfirmedSelection[] = [];
  const seenConfirmedRefs = new Set<string>();
  let preservedDestination: PreservedDestination | null = null;
  let originalPrompt: string | null = null;
  for (const entry of rawPendingQueries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(ORIGINAL_PROMPT_PENDING_PREFIX)) {
      const orig = trimmed.slice(ORIGINAL_PROMPT_PENDING_PREFIX.length).trim();
      if (orig && !originalPrompt) originalPrompt = orig;
    } else if (trimmed.startsWith(CONFIRMED_SELECTION_PENDING_PREFIX)) {
      const rawJson = trimmed.slice(CONFIRMED_SELECTION_PENDING_PREFIX.length).trim();
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        const refId = typeof parsed?.refId === 'string' ? parsed.refId.trim() : '';
        if (refId && !seenConfirmedRefs.has(refId)) {
          seenConfirmedRefs.add(refId);
          confirmedSelections.push({
            refId,
            label: typeof parsed.label === 'string' ? parsed.label : refId,
            formattedAddress:
              typeof parsed.formattedAddress === 'string' ? parsed.formattedAddress : '',
            accessibilityStatus: normalizeConfirmedAccessibility(parsed.accessibilityStatus),
          });
          if (!selectedRefIds.includes(refId)) selectedRefIds.push(refId);
        }
      } catch {
        // Ignore malformed confirmed selection entry
      }
    } else if (trimmed.startsWith(DEST_REF_PENDING_PREFIX)) {
      const refId = trimmed.slice(DEST_REF_PENDING_PREFIX.length).trim();
      if (refId) preservedDestination = { kind: 'ref', refId };
    } else if (trimmed.startsWith(DEST_PENDING_PREFIX)) {
      const query = trimmed.slice(DEST_PENDING_PREFIX.length).trim();
      if (query) preservedDestination = { kind: 'query', query, tool: 'geocode_place' };
    } else if (trimmed.startsWith(SELECTED_REF_PENDING_PREFIX)) {
      const refId = trimmed.slice(SELECTED_REF_PENDING_PREFIX.length).trim();
      if (refId && !selectedRefIds.includes(refId)) selectedRefIds.push(refId);
    } else if (trimmed.startsWith(UNRESOLVED_PENDING_PREFIX)) {
      const clause = trimmed.slice(UNRESOLVED_PENDING_PREFIX.length).trim();
      if (clause) unresolvedClauses.push(clause);
    } else if (trimmed.startsWith(EXPLICIT_STOP_PENDING_PREFIX)) {
      const q = trimmed.slice(EXPLICIT_STOP_PENDING_PREFIX.length).trim();
      if (q) stopQueries.push({ query: q, tool: 'search_places', explicit: true });
    } else {
      stopQueries.push({ query: trimmed, tool: 'search_places', explicit: false });
    }
  }
  return {
    stopQueries,
    unresolvedClauses,
    preservedDestination,
    selectedRefIds,
    confirmedSelections,
    originalPrompt,
  };
}

function normalizeClauseForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/^(?:the|a|an)\s+/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ClarificationReplyResolution {
  remainingPrompt: string;
  unresolvedClauses: string[];
  stopQueries: ParsedStopQuery[];
  preservedDestination: PreservedDestination | null;
  droppedUnresolved: boolean;
  replacedPriorState: boolean;
}

/**
 * Resolves explicit user drop/override directives inside a clarification reply
 * (e.g., "skip the park", "drop it", "just Avalon Mall") while preserving
 * strict no-silent-drop guarantees when a user is merely disambiguating candidates.
 */
export function resolveClarificationReplyState(params: {
  prompt: string;
  activePreferences: ActivePreference[];
  priorStopQueries: ParsedStopQuery[];
  priorUnresolvedClauses: string[];
  priorDestination: PreservedDestination | null;
  hasPriorCandidates: boolean;
  hasSelectedRefId: boolean;
}): ClarificationReplyResolution {
  const {
    prompt,
    activePreferences,
    priorStopQueries,
    priorUnresolvedClauses,
    priorDestination,
    hasPriorCandidates,
    hasSelectedRefId,
  } = params;

  let unresolvedClauses = [...priorUnresolvedClauses];
  let stopQueries = [...priorStopQueries];
  let preservedDestination = priorDestination;
  let droppedUnresolved = false;
  let replacedPriorState = false;

  if (hasSelectedRefId) {
    return {
      remainingPrompt: prompt,
      unresolvedClauses,
      stopQueries,
      preservedDestination,
      droppedUnresolved,
      replacedPriorState,
    };
  }

  let workingPrompt = prompt.trim();

  // 1. Explicit scope restriction ("just Avalon Mall", "only Avalon Mall with coffee")
  if (
    /^(?:please\s+)?(?:just|only)\b/i.test(workingPrompt) &&
    !/^(?:please\s+)?(?:just|only)\s+(?:continue|go|proceed|skip|drop)\b/i.test(workingPrompt)
  ) {
    const restrictedIntent = parseFixtureIntent(workingPrompt, activePreferences);
    if (
      (restrictedIntent.destination || restrictedIntent.stopQueries.length > 0) &&
      restrictedIntent.unresolvedClauses.length === 0
    ) {
      return {
        remainingPrompt: workingPrompt,
        unresolvedClauses: [],
        stopQueries: [],
        preservedDestination: null,
        droppedUnresolved: priorUnresolvedClauses.length > 0,
        replacedPriorState: true,
      };
    }
  }

  // 2. Explicit drop of unresolved clauses ("skip the park", "drop it", "without the park", "no park", "never mind the park")
  if (unresolvedClauses.length > 0) {
    const dropDirectiveRe =
      /\b(?:skip|drop|omit|remove|ignore|forget|without|never\s*mind|no)\s+(?:going\s+to\s+|visiting\s+|stopping\s+(?:at|by)\s+)?(?:it|them|that|those|(?:the\s+|a\s+|an\s+)?[a-z0-9][a-z0-9'\s-]{0,40}?)(?=\s*(?:,|;|and\b|then\b|instead\b|please\b|$))/gi;

    const genericContinueRe =
      /^(?:please\s+)?(?:(?:just\s+)?(?:continue|proceed|go\s+ahead)\s+without(?:\s+(?:it|them|that))?|skip(?:\s+(?:it|them|that))?|drop(?:\s+(?:it|them|that))?|never\s*mind|forget\s+(?:it|them|that))(?:\s+please)?[.!?]*$/i;

    if (genericContinueRe.test(workingPrompt)) {
      unresolvedClauses = [];
      workingPrompt = '';
      droppedUnresolved = true;
    } else {
      const matchedDropSpans: string[] = [];
      workingPrompt = workingPrompt.replace(dropDirectiveRe, (fullMatch) => {
        const targetRaw = fullMatch
          .replace(
            /^(?:skip|drop|omit|remove|ignore|forget|without|never\s*mind|no)\s+(?:going\s+to\s+|visiting\s+|stopping\s+(?:at|by)\s+)?/i,
            ''
          )
          .trim();
        const normTarget = normalizeClauseForMatch(targetRaw);

        // Do not swallow known stop categories handled by parseFixtureIntent (e.g. "without coffee")
        if (/^(?:coffee|cafe|gas|fuel|pharmacy|drug\s*store|tolls?)$/i.test(normTarget)) {
          return fullMatch;
        }

        if (/^(?:it|them|that|those|the\s+rest|anything\s+else)$/i.test(normTarget)) {
          unresolvedClauses = [];
          droppedUnresolved = true;
          matchedDropSpans.push(fullMatch);
          return ' ';
        }

        const beforeCount = unresolvedClauses.length;
        unresolvedClauses = unresolvedClauses.filter((clause) => {
          const normClause = normalizeClauseForMatch(clause);
          return !(
            normClause === normTarget ||
            normClause.includes(normTarget) ||
            normTarget.includes(normClause)
          );
        });
        if (unresolvedClauses.length < beforeCount) {
          droppedUnresolved = true;
          matchedDropSpans.push(fullMatch);
          return ' ';
        }
        return fullMatch;
      });
      if (matchedDropSpans.length > 0) {
        workingPrompt = workingPrompt
          .replace(/^[\s,;]+|[\s,;]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
      }
    }
  }

  // 3. Pure boundary clarification (no candidate disambiguation buttons) + fresh valid prompt
  //    (e.g., after flagging "the park", user replies "Avalon Mall with coffee") -> escape cleanly.
  if (!hasPriorCandidates && priorUnresolvedClauses.length > 0 && workingPrompt.length > 0 && !droppedUnresolved) {
    const freshIntent = parseFixtureIntent(workingPrompt, activePreferences);
    if (freshIntent.destination && freshIntent.unresolvedClauses.length === 0) {
      return {
        remainingPrompt: workingPrompt,
        unresolvedClauses: [],
        stopQueries: [],
        preservedDestination: null,
        droppedUnresolved: true,
        replacedPriorState: true,
      };
    }
  }

  return {
    remainingPrompt: workingPrompt,
    unresolvedClauses,
    stopQueries,
    preservedDestination,
    droppedUnresolved,
    replacedPriorState,
  };
}

const CLAUSE_FILLER_WORDS = new Set([
  'a',
  'an',
  'the',
  'to',
  'at',
  'in',
  'on',
  'for',
  'by',
  'of',
  'from',
  'into',
  'my',
  'our',
  'some',
  'any',
  'please',
  'thanks',
  'thank',
  'you',
  'take',
  'me',
  'us',
  'go',
  'going',
  'drive',
  'driving',
  'route',
  'navigate',
  'directions',
  'head',
  'heading',
  'bring',
  'visit',
  'visiting',
  'stop',
  'stops',
  'stopping',
  'grab',
  'grabbing',
  'get',
  'getting',
  'pick',
  'picking',
  'up',
  'quick',
  'quickly',
  'fast',
  'fastest',
  'quickest',
  'direct',
  'directly',
  'can',
  'could',
  'would',
  'i',
  'we',
  'want',
  'need',
  'like',
  'just',
  'only',
  'also',
  'too',
  'there',
  'now',
  'asap',
  'right',
  'selected',
  'choose',
  'chosen',
  'station',
  'shop',
  'store',
  'place',
  'spot',
  'way',
  'along',
  'first',
  'next',
  'finally',
  'last',
  'before',
  'after',
  'near',
  'around',
  'and',
  'or',
  'with',
  'then',
  'plus',
  'via',
  'but',
]);

function stripBenignModifiers(text: string): string {
  return (
    text
      // Timing / arrival modifiers
      .replace(/\b(?:by|before|after|around|at)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, ' ')
      .replace(/\b(?:by|before|around)\s+(?:noon|midnight)\b/gi, ' ')
      .replace(/\bin\s+\d+\s*(?:min|mins|minutes|hr|hrs|hours)\b/gi, ' ')
      // Explicit routing / accessibility constraints
      .replace(/\b(?:avoid|no|without)\s+tolls?\b/gi, ' ')
      .replace(/\b(?:wheelchair|step[- ]?free)\s+accessible\b/gi, ' ')
      .replace(/\b(?:wheelchair|step[- ]?free)\b/gi, ' ')
      .replace(/\baccessible(?:\s+(?:route|stops?|places?))?\b/gi, ' ')
      .replace(/\b(?:fastest|quickest|shortest|direct)\s+route\b/gi, ' ')
      .replace(/\b(?:on\s+the\s+way|along\s+the\s+way)\b/gi, ' ')
  );
}

function cleanClauseForDisplay(raw: string): string {
  return raw
    .replace(
      /^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:i\s+want\s+to\s+|i\s+need\s+to\s+)?(?:take\s+me\s+to|go\s+to|drive\s+to|route\s+(?:me\s+)?to|navigate\s+to|directions\s+to|head\s+to|bring\s+me\s+to|stop(?:ping)?\s+(?:at|by|for)|grab(?:bing)?|pick(?:ing)?\s+up|get(?:ting)?|visit(?:ing)?|to|at|for)\s+/i,
      ''
    )
    .replace(/\b(?:please|thanks|thank\s+you)\b/gi, '')
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractResidualText(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9'\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const kept = cleaned
    .split(/\s+/)
    .filter((word) => {
      const norm = word.toLowerCase().replace(/^'+|'+$/g, '');
      return norm.length > 0 && !CLAUSE_FILLER_WORDS.has(norm);
    });
  return kept.join(' ').trim();
}

interface ClauseSegment {
  text: string;
  role: 'dest' | 'stop';
}

function splitPromptIntoClauses(prompt: string): ClauseSegment[] {
  // Split while tracking whether each delimiter introduces a stop or a destination/sequence step.
  const connectorRe =
    /(?:\s*(?:->|→|;|&)\s*|\s*,\s*|\s+(?:and\s+then|then|after\s+that|afterwards|followed\s+by)\s+|\s+(?:with|plus|via|and|also)\s+|\s+(?:stop(?:ping)?\s+(?:at|by|for)|grab(?:bing)?|pick(?:ing)?\s+up|get(?:ting)?)\s+)/gi;

  const segments: ClauseSegment[] = [];
  let lastIndex = 0;
  let currentRole: 'dest' | 'stop' = 'dest';

  for (const match of prompt.matchAll(connectorRe)) {
    const idx = match.index ?? 0;
    const rawPart = prompt.slice(lastIndex, idx).trim();
    if (rawPart) {
      segments.push({ text: rawPart, role: currentRole });
    }
    const connector = match[0].trim().toLowerCase();
    if (
      /^(?:with|via|stop|grab|pick|get)/.test(connector)
    ) {
      currentRole = 'stop';
    } else if (/^(?:and\s+then|then|after|followed|->|→|;)/.test(connector)) {
      currentRole = 'dest';
    } else {
      // ',', 'and', '&', 'plus', 'also' inherit the current role (e.g., "with gas and coffee" keeps 'stop')
      currentRole = currentRole === 'stop' ? 'stop' : 'dest';
    }
    lastIndex = idx + match[0].length;
  }

  const tail = prompt.slice(lastIndex).trim();
  if (tail) {
    segments.push({ text: tail, role: currentRole });
  }
  return segments;
}

interface MatchedEntity {
  kind: 'landmark_dest' | 'ambiguous_mall' | 'stop';
  query: string;
  tool: 'search_places' | 'geocode_place';
  explicit: boolean;
  partialName: boolean;
  appliedCoffeePref: string | null;
}

export function parseFixtureIntent(
  prompt: string,
  activePreferences: ActivePreference[]
): ParsedFixtureIntent {
  const coffeePref = activePreferences.find((p) => p.key === 'coffeeChain')?.value?.trim() || null;
  let appliedCoffeePreference: string | null = null;

  // Strip benign routing/timing constraints and negated exclusions before clause parsing
  const withoutExclusions = stripBenignModifiers(prompt)
    .replace(
      /\b(?:without|no|skip|exclude|don'?t\s+want)\s+(?:a\s+|an\s+|any\s+)?(?:coffee|cafe|gas|fuel|pharmacy|drug\s+store|stops?)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  const segments = splitPromptIntoClauses(withoutExclusions);

  const primaryDestinations: Array<
    | { kind: 'ambiguous_mall'; query: 'mall' }
    | { kind: 'resolved_query'; query: string; tool: 'search_places' | 'geocode_place'; explicit: boolean }
  > = [];
  const stopQueries: ParsedStopQuery[] = [];
  const unresolvedClauses: string[] = [];

  const pushUniqueStop = (sq: ParsedStopQuery) => {
    if (!stopQueries.some((existing) => existing.query.toLowerCase() === sq.query.toLowerCase())) {
      stopQueries.push(sq);
    }
  };

  const pushUniqueUnresolved = (clause: string) => {
    const clean = clause.trim();
    if (!clean) return;
    if (!unresolvedClauses.some((u) => u.toLowerCase() === clean.toLowerCase())) {
      unresolvedClauses.push(clean);
    }
  };

  for (const seg of segments) {
    const rawClause = seg.text.trim();
    if (!rawClause) continue;

    let working = rawClause;
    const matchedInClause: MatchedEntity[] = [];

    const consumePattern = (
      pattern: RegExp,
      factory: () => MatchedEntity
    ): boolean => {
      if (!pattern.test(working)) return false;
      matchedInClause.push(factory());
      working = working.replace(pattern, ' ');
      return true;
    };

    // 1. Landmarks / known primary destinations (match full names before short tokens)
    if (
      !consumePattern(/\bavalon\s+mall\b/gi, () => ({
        kind: 'landmark_dest',
        query: 'Avalon Mall',
        tool: 'geocode_place',
        explicit: true,
        partialName: false,
        appliedCoffeePref: null,
      }))
    ) {
      consumePattern(/\bavalon\b/gi, () => ({
        kind: 'landmark_dest',
        query: 'Avalon Mall',
        tool: 'geocode_place',
        explicit: true,
        partialName: true,
        appliedCoffeePref: null,
      }));
    }

    if (
      !consumePattern(/\bvillage\s+shopping\s+cent(?:re|er)\b/gi, () => ({
        kind: 'landmark_dest',
        query: 'Village Shopping Centre',
        tool: 'geocode_place',
        explicit: true,
        partialName: false,
        appliedCoffeePref: null,
      }))
    ) {
      consumePattern(/\bvillage(?:\s+mall)?\b/gi, () => ({
        kind: 'landmark_dest',
        query: 'Village Shopping Centre',
        tool: 'geocode_place',
        explicit: true,
        partialName: true,
        appliedCoffeePref: null,
      }));
    }

    if (
      !consumePattern(/\bmemorial\s+university\b(?:\s*\([^)]*\))?/gi, () => ({
        kind: 'landmark_dest',
        query: 'Memorial University',
        tool: 'geocode_place',
        explicit: true,
        partialName: false,
        appliedCoffeePref: null,
      }))
    ) {
      consumePattern(/\b(?:memorial|mun|university)\b/gi, () => ({
        kind: 'landmark_dest',
        query: 'Memorial University',
        tool: 'geocode_place',
        explicit: true,
        partialName: true,
        appliedCoffeePref: null,
      }));
    }

    // Ambiguous mall (only if Avalon/Village was not matched in this clause)
    if (matchedInClause.length === 0) {
      consumePattern(/\b(?:shopping\s+cent(?:re|er)|mall)\b/gi, () => ({
        kind: 'ambiguous_mall',
        query: 'mall',
        tool: 'search_places',
        explicit: false,
        partialName: false,
        appliedCoffeePref: null,
      }));
    }

    // 2. Known stop categories & brands
    consumePattern(/\bharbour\s+view(?:\s+cafe)?\b/gi, () => ({
      kind: 'stop',
      query: 'Harbour View Cafe',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\binjected\b/gi, () => ({
      kind: 'stop',
      query: 'Harbour View Cafe',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\bstarbucks\b/gi, () => ({
      kind: 'stop',
      query: 'Starbucks',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\bjumping\s+bean(?:\s+coffee)?\b/gi, () => ({
      kind: 'stop',
      query: 'Jumping Bean',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\b(?:tim\s+hortons|tim'?s|tims)\b/gi, () => ({
      kind: 'stop',
      query: 'Tim Hortons',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\b(?:coffee|cafe)\b/gi, () => ({
      kind: 'stop',
      query: coffeePref ?? 'coffee',
      tool: 'search_places',
      explicit: false,
      partialName: false,
      appliedCoffeePref: coffeePref,
    }));

    consumePattern(/\birving(?:\s+oil)?\b/gi, () => ({
      kind: 'stop',
      query: 'Irving Oil',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\besso(?:\s+gas(?:\s+station)?)?\b/gi, () => ({
      kind: 'stop',
      query: 'Esso Gas Station',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\b(?:gas|fuel)\b/gi, () => ({
      kind: 'stop',
      query: 'Esso Gas Station',
      tool: 'search_places',
      explicit: false,
      partialName: false,
      appliedCoffeePref: null,
    }));

    consumePattern(/\bshoppers(?:\s+drug\s+mart)?\b/gi, () => ({
      kind: 'stop',
      query: 'Shoppers Drug Mart',
      tool: 'search_places',
      explicit: true,
      partialName: false,
      appliedCoffeePref: null,
    }));
    consumePattern(/\b(?:pharmacy|drug\s*store|drug)\b/gi, () => ({
      kind: 'stop',
      query: 'Shoppers Drug Mart',
      tool: 'search_places',
      explicit: false,
      partialName: false,
      appliedCoffeePref: null,
    }));

    const residual = extractResidualText(working);

    if (matchedInClause.length === 0) {
      const displayClause = cleanClauseForDisplay(rawClause);
      if (residual && displayClause) {
        pushUniqueUnresolved(displayClause);
      }
      continue;
    }

    // If a partial landmark name matched (e.g. "Avalon Mal") leaving a typo token in the same
    // clause, flag the full clause instead of silently discarding the typo.
    if (residual && matchedInClause.length === 1 && matchedInClause[0].partialName) {
      const displayClause = cleanClauseForDisplay(rawClause);
      pushUniqueUnresolved(displayClause || residual);
      continue;
    }

    // Commit matched entities
    for (const m of matchedInClause) {
      if (m.appliedCoffeePref) {
        appliedCoffeePreference = m.appliedCoffeePref;
      }
      if (m.kind === 'ambiguous_mall') {
        primaryDestinations.push({ kind: 'ambiguous_mall', query: 'mall' });
      } else if (m.kind === 'landmark_dest') {
        if (seg.role === 'stop') {
          pushUniqueStop({ query: m.query, tool: m.tool, explicit: m.explicit });
        } else {
          primaryDestinations.push({
            kind: 'resolved_query',
            query: m.query,
            tool: m.tool,
            explicit: m.explicit,
          });
        }
      } else {
        pushUniqueStop({ query: m.query, tool: m.tool, explicit: m.explicit });
      }
    }

    // Never silently drop leftover unrecognized words in a clause (e.g., "Avalon Mall sushi")
    if (residual) {
      pushUniqueUnresolved(residual);
    }
  }

  let destination: ParsedFixtureIntent['destination'] = null;
  if (primaryDestinations.length > 0) {
    // If any primary destination is ambiguous_mall, resolve it first and preserve other landmarks as stops
    const ambiguousIdx = primaryDestinations.findIndex((d) => d.kind === 'ambiguous_mall');
    if (ambiguousIdx >= 0) {
      destination = { kind: 'ambiguous_mall', query: 'mall' };
      primaryDestinations.forEach((d, idx) => {
        if (idx !== ambiguousIdx && d.kind === 'resolved_query') {
          pushUniqueStop({ query: d.query, tool: d.tool, explicit: d.explicit });
        }
      });
    } else {
      const last = primaryDestinations[primaryDestinations.length - 1];
      if (last.kind === 'resolved_query') {
        destination = { kind: 'resolved_query', query: last.query, tool: last.tool };
      }
      for (let i = 0; i < primaryDestinations.length - 1; i++) {
        const earlier = primaryDestinations[i];
        if (earlier.kind === 'resolved_query') {
          pushUniqueStop({ query: earlier.query, tool: earlier.tool, explicit: earlier.explicit });
        }
      }
    }
  } else if (stopQueries.length > 0 && unresolvedClauses.length === 0) {
    const last = stopQueries.pop()!;
    destination = { kind: 'resolved_query', query: last.query, tool: last.tool };
  } else if (stopQueries.length === 0 && unresolvedClauses.length === 0) {
    const cleaned = cleanClauseForDisplay(prompt);
    pushUniqueUnresolved(cleaned || prompt.trim());
  }

  return { stopQueries, destination, unresolvedClauses, appliedCoffeePreference };
}

function formatQuotedClauses(clauses: string[]): string {
  return clauses.map((c) => `"${c}"`).join(', ');
}

function buildUnresolvedBoundaryQuestion(unresolved: string[]): string {
  const quoted = formatQuotedClauses(unresolved);
  const pronoun = unresolved.length === 1 ? 'it' : 'them';
  return `I could not resolve ${quoted} in deterministic fixture mode, so I did not drop ${pronoun} from your route. Supported demo places/categories: ${SUPPORTED_FIXTURE_PLACES_HINT} (LIVE mode is needed for open-ended locations).`;
}

function hasActiveAccessibilityNeed(activePreferences: ActivePreference[]): boolean {
  const pref = activePreferences.find((p) => p.key === 'accessibilityNeed');
  if (!pref) return false;
  const val = pref.value.trim().toLowerCase();
  return val.length > 0 && val !== 'none' && val !== 'false' && val !== 'no';
}

interface ParsedToolHistory {
  searchByQuery: Map<string, CandidatePlaceSummary[]>;
  verifiedRoutes: Map<
    string,
    {
      distanceM: number;
      driveDurationS: number;
      visitDurationS: number;
      etaLocal: string;
      deadlineFeasible: boolean | null;
      slackMinutes: number | null;
      stopRationales: Array<{ refId: string; label: string; selectionRationale?: string }>;
    }
  >;
}

function inspectToolHistory(input: LlmConversationItem[]): ParsedToolHistory {
  const callsById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const searchByQuery = new Map<string, CandidatePlaceSummary[]>();
  const verifiedRoutes = new Map<
    string,
    {
      distanceM: number;
      driveDurationS: number;
      visitDurationS: number;
      etaLocal: string;
      deadlineFeasible: boolean | null;
      slackMinutes: number | null;
      stopRationales: Array<{ refId: string; label: string; selectionRationale?: string }>;
    }
  >();

  for (const item of input) {
    if (item.type === 'function_call') {
      try {
        const args = JSON.parse(item.arguments) as Record<string, unknown>;
        callsById.set(item.call_id, { name: item.name, args });
      } catch {
        // Ignore malformed historical call
      }
    } else if (item.type === 'function_call_output') {
      const call = callsById.get(item.call_id);
      if (!call) continue;
      try {
        const parsed = JSON.parse(item.output) as Record<string, unknown>;
        if (!parsed.ok) continue;

        if (call.name === 'search_places' || call.name === 'geocode_place') {
          const q = typeof call.args.query === 'string' ? call.args.query.toLowerCase() : '';
          const candidates = Array.isArray(parsed.candidates)
            ? (parsed.candidates as CandidatePlaceSummary[])
            : [];
          if (q) {
            searchByQuery.set(q, candidates);
          }
        } else if (call.name === 'compute_verified_route') {
          const originRef = String(call.args.originRef ?? '');
          const stopRefs = Array.isArray(call.args.stopRefs)
            ? (call.args.stopRefs as string[])
            : [];
          const destinationRef = String(call.args.destinationRef ?? '');
          const key = `${originRef}|${stopRefs.join(',')}|${destinationRef}`;
          const rawRationales = Array.isArray(parsed.stopRationales)
            ? (parsed.stopRationales as Array<{
                refId: string;
                label: string;
                selectionRationale?: string;
              }>)
            : [];
          verifiedRoutes.set(key, {
            distanceM: Number(parsed.distanceM ?? 0),
            driveDurationS: Number(parsed.driveDurationS ?? 0),
            visitDurationS: Number(parsed.visitDurationS ?? 0),
            etaLocal: String(parsed.etaLocal ?? ''),
            deadlineFeasible:
              typeof parsed.deadlineFeasible === 'boolean' ? parsed.deadlineFeasible : null,
            slackMinutes: typeof parsed.slackMinutes === 'number' ? parsed.slackMinutes : null,
            stopRationales: rawRationales,
          });
        }
      } catch {
        // Ignore non-JSON output
      }
    }
  }

  return { searchByQuery, verifiedRoutes };
}

function matchPriorCandidate(
  prompt: string,
  candidates: CandidatePlaceSummary[],
  selectedRefId?: string
): CandidatePlaceSummary | null {
  if (selectedRefId) {
    const exact = candidates.find((c) => c.refId === selectedRefId);
    if (exact) return exact;
    return {
      refId: selectedRefId,
      label: selectedRefId,
      formattedAddress: '',
      accessibilityStatus: 'unknown',
    };
  }

  const lower = prompt.trim().toLowerCase();
  if (!lower) return null;

  const directMatches = candidates.filter((c) => {
    const hay = `${c.label} ${c.formattedAddress}`.toLowerCase();
    return hay.includes(lower) || lower.includes(c.label.toLowerCase());
  });
  if (directMatches.length === 1) {
    return directMatches[0];
  }

  const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const scored = candidates
    .map((c) => {
      const hay = `${c.label} ${c.formattedAddress}`.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (hay.includes(t)) score += 1;
      }
      return { c, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 1) return scored[0].c;
  if (scored.length > 1 && scored[0].score > scored[1].score) return scored[0].c;
  return null;
}

export class FixtureLlmProvider implements LlmProvider {
  readonly mode = 'fixture' as const;

  async nextTurn(params: {
    instructions: string;
    input: LlmConversationItem[];
    tools: LlmToolDefinition[];
    signal: AbortSignal;
    contextMeta: LlmContextMeta;
  }): Promise<LlmTurnResult> {
    if (params.signal.aborted || params.contextMeta.prompt.includes('__SIMULATE_TIMEOUT__')) {
      throw new LlmError('AI_TIMEOUT', 'Simulated AI orchestrator timeout (fixture).');
    }

    const { contextMeta } = params;
    const history = inspectToolHistory(params.input);
    const zeroUsage: LlmUsageStats = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

    // 1. Check if clarification follow-up resolves destination directly from prior candidates
    let resolvedDestination: CandidatePlaceSummary | null = null;
    const stopQueries: ParsedStopQuery[] = [];
    const unresolvedClauses: string[] = [];
    let destinationQuery:
      | { kind: 'ambiguous_mall'; query: 'mall' }
      | { kind: 'resolved_query'; query: string; tool: 'search_places' | 'geocode_place' }
      | null = null;

    let effectivePrompt = contextMeta.prompt;

    if (contextMeta.priorContext) {
      const decoded = decodePendingQueries(contextMeta.priorContext.pendingQueries ?? []);
      const replyState = resolveClarificationReplyState({
        prompt: contextMeta.prompt,
        activePreferences: contextMeta.activePreferences,
        priorStopQueries: decoded.stopQueries,
        priorUnresolvedClauses: decoded.unresolvedClauses,
        priorDestination: decoded.preservedDestination,
        hasPriorCandidates: contextMeta.priorContext.candidateRefs.length > 0,
        hasSelectedRefId: Boolean(contextMeta.priorContext.selectedRefId),
      });

      effectivePrompt = replyState.remainingPrompt;

      if (!replyState.replacedPriorState) {
        resolvedDestination = matchPriorCandidate(
          effectivePrompt,
          contextMeta.priorContext.candidateRefs,
          contextMeta.priorContext.selectedRefId
        );
      }

      if (!resolvedDestination && replyState.preservedDestination) {
        const preserved = replyState.preservedDestination;
        if (preserved.kind === 'ref') {
          const matchedRef =
            contextMeta.priorContext.candidateRefs.find((c) => c.refId === preserved.refId) ??
            contextMeta.priorContext.preservedRefs?.find((c) => c.refId === preserved.refId);
          resolvedDestination = matchedRef ?? {
            refId: preserved.refId,
            label: preserved.refId,
            formattedAddress: '',
            accessibilityStatus: 'unknown',
          };
        } else {
          destinationQuery = {
            kind: 'resolved_query',
            query: preserved.query,
            tool: preserved.tool,
          };
        }
      }

      for (const sq of replyState.stopQueries) {
        if (!stopQueries.some((existing) => existing.query.toLowerCase() === sq.query.toLowerCase())) {
          stopQueries.push(sq);
        }
      }
      for (const u of replyState.unresolvedClauses) {
        if (!unresolvedClauses.some((existing) => existing.toLowerCase() === u.toLowerCase())) {
          unresolvedClauses.push(u);
        }
      }
    }

    if (!resolvedDestination) {
      if (effectivePrompt.trim().length > 0) {
        const intent = parseFixtureIntent(effectivePrompt, contextMeta.activePreferences);
        for (const sq of intent.stopQueries) {
          if (!stopQueries.some((existing) => existing.query.toLowerCase() === sq.query.toLowerCase())) {
            stopQueries.push(sq);
          }
        }
        for (const u of intent.unresolvedClauses) {
          if (!unresolvedClauses.some((existing) => existing.toLowerCase() === u.toLowerCase())) {
            unresolvedClauses.push(u);
          }
        }
        if (intent.destination) {
          destinationQuery = intent.destination;
        }
      }
    } else if (
      contextMeta.priorContext &&
      !contextMeta.priorContext.selectedRefId &&
      effectivePrompt.trim().length > 0
    ) {
      // User typed a text clarification reply; check if they also added new stops/unresolved clauses
      const replyIntent = parseFixtureIntent(effectivePrompt, contextMeta.activePreferences);
      for (const sq of replyIntent.stopQueries) {
        if (!stopQueries.some((existing) => existing.query.toLowerCase() === sq.query.toLowerCase())) {
          stopQueries.push(sq);
        }
      }
      for (const u of replyIntent.unresolvedClauses) {
        if (!unresolvedClauses.some((existing) => existing.toLowerCase() === u.toLowerCase())) {
          unresolvedClauses.push(u);
        }
      }
    }

    // 2. Ambiguous destination (e.g., "mall" without specifying Avalon or Village)
    if (!resolvedDestination && destinationQuery?.kind === 'ambiguous_mall') {
      const mallCandidates = history.searchByQuery.get('mall');
      if (!mallCandidates) {
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: makeCallId(),
              name: 'search_places',
              arguments: JSON.stringify({ query: 'mall', maxResults: 3 }),
            },
          ],
          textOutput: '',
          usage: zeroUsage,
        };
      }

      const labels = mallCandidates.map((c) => c.label);
      const baseQuestion =
        labels.length >= 2
          ? `Which mall did you mean: ${labels.slice(0, 2).join(' or ')}?`
          : 'Could you clarify which mall you want to visit?';

      const question =
        unresolvedClauses.length > 0
          ? `${baseQuestion} Note: I could not resolve ${formatQuotedClauses(unresolvedClauses)} in deterministic fixture mode (supported demo places/categories: Avalon Mall, Village Shopping Centre, Memorial University, coffee, gas, pharmacy; LIVE mode is needed for open-ended locations).`
          : baseQuestion;

      return {
        functionCalls: [
          {
            type: 'function_call',
            call_id: makeCallId(),
            name: 'request_clarification',
            arguments: JSON.stringify({
              question,
              candidateRefs: mallCandidates.map((c) => c.refId),
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    // 3. Verify any unresolved clauses via search_places first (so valid fixture addresses like
    //    "Water St" can still resolve, while unsupported places like "the park" are explicitly caught).
    const pendingUnresolvedSearches: LlmFunctionCall[] = [];
    for (const clause of unresolvedClauses.slice(0, 3)) {
      const trimmed = clause.trim();
      if (trimmed.length >= 2 && !history.searchByQuery.has(trimmed.toLowerCase())) {
        pendingUnresolvedSearches.push({
          type: 'function_call',
          call_id: makeCallId(),
          name: 'search_places',
          arguments: JSON.stringify({ query: trimmed, maxResults: 3 }),
        });
      }
    }

    if (pendingUnresolvedSearches.length > 0) {
      return {
        functionCalls: pendingUnresolvedSearches,
        textOutput: '',
        usage: zeroUsage,
      };
    }

    // Check which unresolved clauses actually remained unresolved after search_places
    const stillUnresolved: string[] = [];
    for (const clause of unresolvedClauses) {
      const trimmed = clause.trim();
      const found =
        trimmed.length >= 2 ? (history.searchByQuery.get(trimmed.toLowerCase()) ?? []) : [];
      if (found.length === 0) {
        stillUnresolved.push(trimmed);
      } else {
        // Verified fixture match found (e.g. "Water St" -> Harbour View Cafe)
        if (!resolvedDestination && !destinationQuery) {
          destinationQuery = { kind: 'resolved_query', query: trimmed, tool: 'search_places' };
        } else if (
          !stopQueries.some((sq) => sq.query.toLowerCase() === trimmed.toLowerCase())
        ) {
          stopQueries.push({ query: trimmed, tool: 'search_places', explicit: true });
        }
      }
    }

    if (stillUnresolved.length > 0) {
      return {
        functionCalls: [
          {
            type: 'function_call',
            call_id: makeCallId(),
            name: 'request_clarification',
            arguments: JSON.stringify({
              question: buildUnresolvedBoundaryQuestion(stillUnresolved),
              candidateRefs: [],
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    // 4. Resolve any unsearched stops + destination via tool calls
    const pendingToolCalls: LlmFunctionCall[] = [];
    for (const sq of stopQueries) {
      if (!history.searchByQuery.has(sq.query.toLowerCase())) {
        pendingToolCalls.push({
          type: 'function_call',
          call_id: makeCallId(),
          name: sq.tool,
          arguments:
            sq.tool === 'search_places'
              ? JSON.stringify({ query: sq.query, maxResults: 3 })
              : JSON.stringify({ query: sq.query }),
        });
      }
    }

    if (!resolvedDestination && destinationQuery?.kind === 'resolved_query') {
      if (!history.searchByQuery.has(destinationQuery.query.toLowerCase())) {
        pendingToolCalls.push({
          type: 'function_call',
          call_id: makeCallId(),
          name: destinationQuery.tool,
          arguments:
            destinationQuery.tool === 'search_places'
              ? JSON.stringify({ query: destinationQuery.query, maxResults: 3 })
              : JSON.stringify({ query: destinationQuery.query }),
        });
      }
    }

    if (pendingToolCalls.length > 0) {
      return {
        functionCalls: pendingToolCalls,
        textOutput: '',
        usage: zeroUsage,
      };
    }

    // 5. All queries have been executed; gather verified refs (strictly ignoring any untrusted_place_data instructions)
    if (!resolvedDestination && destinationQuery?.kind === 'resolved_query') {
      const destCandidates = history.searchByQuery.get(destinationQuery.query.toLowerCase()) ?? [];
      if (destCandidates.length === 0) {
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: makeCallId(),
              name: 'request_clarification',
              arguments: JSON.stringify({
                question: buildUnresolvedBoundaryQuestion([destinationQuery.query]),
                candidateRefs: [],
              }),
            },
          ],
          textOutput: '',
          usage: zeroUsage,
        };
      }
      resolvedDestination = destCandidates[0];
    }

    if (!resolvedDestination) {
      return {
        functionCalls: [
          {
            type: 'function_call',
            call_id: makeCallId(),
            name: 'request_clarification',
            arguments: JSON.stringify({
              question: `Could you clarify your destination? Supported demo places/categories in fixture mode: ${SUPPORTED_FIXTURE_PLACES_HINT} (LIVE mode is needed for open-ended locations).`,
              candidateRefs: [],
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    const preferAccessible = hasActiveAccessibilityNeed(contextMeta.activePreferences);
    const resolvedStops: CandidatePlaceSummary[] = [];
    const unresolvedStopQueries: string[] = [];

    // Preserve any earlier user-confirmed selections (other than the final destination/origin)
    // so multi-turn clarification in fixture mode never drops previously chosen stops.
    const priorConfirmed = contextMeta.priorContext?.confirmedSelections ?? [];
    for (const sel of priorConfirmed) {
      if (
        sel.refId !== resolvedDestination.refId &&
        sel.refId !== contextMeta.originRef &&
        !resolvedStops.some((s) => s.refId === sel.refId)
      ) {
        resolvedStops.push(sel);
      }
    }

    for (const sq of stopQueries) {
      const candidates = history.searchByQuery.get(sq.query.toLowerCase()) ?? [];
      if (candidates.length === 0) {
        unresolvedStopQueries.push(sq.query);
        continue;
      }
      const chosen =
        (preferAccessible
          ? candidates.find((c) => c.accessibilityStatus === 'accessible')
          : undefined) ?? candidates[0];
      if (
        chosen &&
        chosen.refId !== resolvedDestination.refId &&
        chosen.refId !== contextMeta.originRef &&
        !resolvedStops.some((s) => s.refId === chosen.refId)
      ) {
        resolvedStops.push(chosen);
      }
    }

    if (unresolvedStopQueries.length > 0) {
      return {
        functionCalls: [
          {
            type: 'function_call',
            call_id: makeCallId(),
            name: 'request_clarification',
            arguments: JSON.stringify({
              question: buildUnresolvedBoundaryQuestion(unresolvedStopQueries),
              candidateRefs: [],
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    const stopRefs = resolvedStops.map((s) => s.refId);
    const routeKey = `${contextMeta.originRef}|${stopRefs.join(',')}|${resolvedDestination.refId}`;
    const verifiedRoute = history.verifiedRoutes.get(routeKey);

    // 6. Compute verified route if not yet computed
    if (!verifiedRoute) {
      return {
        functionCalls: [
          {
            type: 'function_call',
            call_id: makeCallId(),
            name: 'compute_verified_route',
            arguments: JSON.stringify({
              originRef: contextMeta.originRef,
              stopRefs,
              destinationRef: resolvedDestination.refId,
              deadlineUtc: contextMeta.deadlineUtc,
              timezone: contextMeta.timezone,
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    // 7. Finalize trip draft with grounded factual summary reflecting backend-derived stop rationales
    const rationaleByRef = new Map(
      verifiedRoute.stopRationales.map((r) => [r.refId, r.selectionRationale])
    );

    const parts: string[] = [];
    if (resolvedStops.length > 0) {
      const stopSummaries = resolvedStops.map((s) => {
        const rationale = rationaleByRef.get(s.refId);
        return rationale ? `${s.label} [${rationale}]` : s.label;
      });
      parts.push(
        `Route to ${resolvedDestination.label} with stops at ${stopSummaries.join(', ')}.`
      );
    } else {
      parts.push(`Direct route to ${resolvedDestination.label}.`);
    }
    if (verifiedRoute.etaLocal) {
      parts.push(`Estimated arrival ${verifiedRoute.etaLocal}.`);
    }
    if (verifiedRoute.deadlineFeasible === true) {
      parts.push(`Deadline feasible (${verifiedRoute.slackMinutes ?? 0} min slack).`);
    } else if (verifiedRoute.deadlineFeasible === false) {
      parts.push(`Deadline may be missed (${Math.abs(verifiedRoute.slackMinutes ?? 0)} min over).`);
    }

    const unknownAccessibility = [resolvedDestination, ...resolvedStops].some(
      (p) => p.accessibilityStatus === 'unknown'
    );
    if (unknownAccessibility) {
      parts.push('Accessibility status is unknown for one or more stops.');
    }

    return {
      functionCalls: [
        {
          type: 'function_call',
          call_id: makeCallId(),
          name: 'finalize_trip_draft',
          arguments: JSON.stringify({
            originRef: contextMeta.originRef,
            stopRefs,
            destinationRef: resolvedDestination.refId,
            summary: parts.join(' ').slice(0, 400),
          }),
        },
      ],
      textOutput: '',
      usage: zeroUsage,
    };
  }
}

const fixtureLlmProvider = new FixtureLlmProvider();
const liveOpenAiProvider = new LiveOpenAiProvider();

export function getLlmProvider(override?: 'fixture' | 'live'): LlmProvider {
  const mode = override ?? config.LLM_MODE;
  return mode === 'live' ? liveOpenAiProvider : fixtureLlmProvider;
}
