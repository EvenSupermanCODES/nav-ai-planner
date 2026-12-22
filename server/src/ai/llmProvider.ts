import { randomBytes } from 'node:crypto';
import OpenAI from 'openai';
import type { FunctionTool, ResponseInputItem } from 'openai/resources/responses/responses.js';
import { config } from '../config.js';
import { query } from '../db.js';
import type {
  ActivePreference,
  CandidatePlaceSummary,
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

interface ParsedFixtureIntent {
  stopQueries: Array<{ query: string; tool: 'search_places' | 'geocode_place' }>;
  destination:
    | { kind: 'ambiguous_mall'; query: 'mall' }
    | { kind: 'resolved_query'; query: string; tool: 'search_places' | 'geocode_place' }
    | null;
  appliedCoffeePreference: string | null;
}

export function parseFixtureIntent(
  prompt: string,
  activePreferences: ActivePreference[]
): ParsedFixtureIntent {
  const lower = prompt.toLowerCase();
  const coffeePref = activePreferences.find((p) => p.key === 'coffeeChain')?.value ?? null;
  let appliedCoffeePreference: string | null = null;

  let destination: ParsedFixtureIntent['destination'] = null;
  if (/\bavalon\b/.test(lower)) {
    destination = { kind: 'resolved_query', query: 'Avalon Mall', tool: 'geocode_place' };
  } else if (/\bvillage\b/.test(lower)) {
    destination = { kind: 'resolved_query', query: 'Village Shopping Centre', tool: 'geocode_place' };
  } else if (/\bmemorial\b|\bmun\b|\buniversity\b/.test(lower)) {
    destination = { kind: 'resolved_query', query: 'Memorial University', tool: 'geocode_place' };
  } else if (/\bmall\b|shopping\s+cent(?:re|er)/.test(lower)) {
    destination = { kind: 'ambiguous_mall', query: 'mall' };
  }

  const rawStops: Array<{
    index: number;
    query: string;
    tool: 'search_places' | 'geocode_place';
  }> = [];

  const gasMatch = lower.match(/\b(gas|fuel|esso|irving)\b/);
  if (gasMatch && gasMatch.index !== undefined) {
    const query = /\birving\b/.test(lower) ? 'Irving Oil' : 'Esso Gas Station';
    rawStops.push({ index: gasMatch.index, query, tool: 'search_places' });
  }

  const coffeeMatch = lower.match(
    /\b(harbour view|injected|tim hortons|tim'?s|starbucks|jumping bean|coffee|cafe)\b/
  );
  if (coffeeMatch && coffeeMatch.index !== undefined) {
    let query: string;
    if (/harbour view|\binjected\b/.test(lower)) {
      query = 'Harbour View Cafe';
    } else if (/\bstarbucks\b/.test(lower)) {
      query = 'Starbucks';
    } else if (/jumping bean/.test(lower)) {
      query = 'Jumping Bean';
    } else if (/tim hortons|\btim'?s\b/.test(lower)) {
      query = 'Tim Hortons';
    } else if (coffeePref) {
      query = coffeePref;
      appliedCoffeePreference = coffeePref;
    } else {
      query = 'coffee';
    }
    rawStops.push({ index: coffeeMatch.index, query, tool: 'search_places' });
  }

  const pharmacyMatch = lower.match(/\b(pharmacy|drug|shoppers)\b/);
  if (pharmacyMatch && pharmacyMatch.index !== undefined) {
    rawStops.push({ index: pharmacyMatch.index, query: 'Shoppers Drug Mart', tool: 'search_places' });
  }

  rawStops.sort((a, b) => a.index - b.index);
  const stopQueries = rawStops.map(({ query, tool }) => ({ query, tool }));

  if (!destination) {
    if (stopQueries.length > 0) {
      const last = stopQueries.pop()!;
      destination = { kind: 'resolved_query', query: last.query, tool: last.tool };
    } else {
      const cleaned = prompt
        .replace(/^(?:please\s+)?(?:take me to|go to|drive to|route to|navigate to|directions to|head to)\s+/i, '')
        .trim();
      destination = {
        kind: 'resolved_query',
        query: cleaned.length >= 2 ? cleaned : prompt.trim(),
        tool: 'search_places',
      };
    }
  }

  return { stopQueries, destination, appliedCoffeePreference };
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
          verifiedRoutes.set(key, {
            distanceM: Number(parsed.distanceM ?? 0),
            driveDurationS: Number(parsed.driveDurationS ?? 0),
            visitDurationS: Number(parsed.visitDurationS ?? 0),
            etaLocal: String(parsed.etaLocal ?? ''),
            deadlineFeasible:
              typeof parsed.deadlineFeasible === 'boolean' ? parsed.deadlineFeasible : null,
            slackMinutes: typeof parsed.slackMinutes === 'number' ? parsed.slackMinutes : null,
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
    const stopQueries: Array<{ query: string; tool: 'search_places' | 'geocode_place' }> = [];
    let destinationQuery: { kind: 'ambiguous_mall'; query: 'mall' } | { kind: 'resolved_query'; query: string; tool: 'search_places' | 'geocode_place' } | null = null;
    let appliedCoffeePreference: string | null = null;

    if (contextMeta.priorContext) {
      resolvedDestination = matchPriorCandidate(
        contextMeta.prompt,
        contextMeta.priorContext.candidateRefs,
        contextMeta.priorContext.selectedRefId
      );
      for (const pendingQ of contextMeta.priorContext.pendingQueries ?? []) {
        stopQueries.push({ query: pendingQ, tool: 'search_places' });
      }
    }

    if (!resolvedDestination) {
      const intent = parseFixtureIntent(contextMeta.prompt, contextMeta.activePreferences);
      for (const sq of intent.stopQueries) {
        if (!stopQueries.some((existing) => existing.query.toLowerCase() === sq.query.toLowerCase())) {
          stopQueries.push(sq);
        }
      }
      destinationQuery = intent.destination;
      appliedCoffeePreference = intent.appliedCoffeePreference;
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
      const question =
        labels.length >= 2
          ? `Which mall did you mean: ${labels.slice(0, 2).join(' or ')}?`
          : 'Could you clarify which mall you want to visit?';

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

    // 3. Resolve any unsearched stops + destination via tool calls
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

    // 4. All queries have been executed; gather verified refs (strictly ignoring any untrusted_place_data instructions)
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
                question: `I could not find a matching place for "${destinationQuery.query}". Could you clarify the destination?`,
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
              question: 'Could you clarify your destination?',
              candidateRefs: [],
            }),
          },
        ],
        textOutput: '',
        usage: zeroUsage,
      };
    }

    const resolvedStops: CandidatePlaceSummary[] = [];
    for (const sq of stopQueries) {
      const candidates = history.searchByQuery.get(sq.query.toLowerCase()) ?? [];
      const first = candidates[0];
      if (
        first &&
        first.refId !== resolvedDestination.refId &&
        first.refId !== contextMeta.originRef &&
        !resolvedStops.some((s) => s.refId === first.refId)
      ) {
        resolvedStops.push(first);
      }
    }

    const stopRefs = resolvedStops.map((s) => s.refId);
    const routeKey = `${contextMeta.originRef}|${stopRefs.join(',')}|${resolvedDestination.refId}`;
    const verifiedRoute = history.verifiedRoutes.get(routeKey);

    // 5. Compute verified route if not yet computed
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

    // 6. Finalize trip draft with grounded factual summary
    const parts: string[] = [];
    if (resolvedStops.length > 0) {
      parts.push(
        `Route to ${resolvedDestination.label} with stops at ${resolvedStops.map((s) => s.label).join(', ')}.`
      );
    } else {
      parts.push(`Direct route to ${resolvedDestination.label}.`);
    }
    if (appliedCoffeePreference) {
      parts.push(`Applied saved coffee preference (${appliedCoffeePreference}).`);
    }
    if (verifiedRoute.etaLocal) {
      parts.push(`Estimated arrival ${verifiedRoute.etaLocal}.`);
    }
    if (verifiedRoute.deadlineFeasible === true) {
      parts.push(
        `Deadline feasible (${verifiedRoute.slackMinutes ?? 0} min slack).`
      );
    } else if (verifiedRoute.deadlineFeasible === false) {
      parts.push(
        `Deadline may be missed (${Math.abs(verifiedRoute.slackMinutes ?? 0)} min over).`
      );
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
