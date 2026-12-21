import { readFileSync } from 'node:fs';

// Load server/.env without extra packages
for (const line of readFileSync('server/.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
}

const mapsKey = process.env.GOOGLE_MAPS_SERVER_KEY;
const openaiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL || 'gpt-6-luna';

async function timedFetch(url, opts) {
  const t0 = performance.now();
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(`HTTP ${res.status} (${ms}ms): ${text.slice(0, 220)}`);
  return { json, ms };
}

// 1. Geocoding API v4
const geo = await timedFetch(
  `https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent('Avalon Mall, St. John\'s, NL, Canada')}`,
  {
    method: 'GET',
    headers: {
      'X-Goog-Api-Key': mapsKey,
      'X-Goog-FieldMask': 'results.placeId,results.formattedAddress,results.location',
    },
  }
);
const mall = geo.json?.results?.[0];
console.log('1) Geocoding v4:', { ok: Boolean(mall?.placeId), ms: geo.ms, placeId: mall?.placeId, address: mall?.formattedAddress });

// 2. Places API (New) — no UGC fields (photos/reviews excluded on Demo Key)
const places = await timedFetch('https://places.googleapis.com/v1/places:searchText', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': mapsKey,
    'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.accessibilityOptions',
  },
  body: JSON.stringify({
    textQuery: "gas station St. John's NL",
    maxResultCount: 2,
    regionCode: 'CA',
  }),
});
const gas = places.json?.places?.[0];
console.log('2) Places (New):', { ok: Boolean(gas?.id), ms: places.ms, count: places.json?.places?.length ?? 0, topName: gas?.displayName?.text, placeId: gas?.id });

// 3. Compute Routes v2 (multi-stop: MUN -> gas -> Avalon Mall)
const routes = await timedFetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': mapsKey,
    'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.distanceMeters,routes.legs.duration',
  },
  body: JSON.stringify({
    origin: { location: { latLng: { latitude: 47.5738, longitude: -52.7351 } } },
    intermediates: [{ placeId: gas.id }],
    destination: { placeId: mall.placeId },
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_UNAWARE',
  }),
});
const route = routes.json?.routes?.[0];
console.log('3) Compute Routes (multi-stop):', {
  ok: Boolean(route?.distanceMeters),
  ms: routes.ms,
  distanceM: route?.distanceMeters,
  duration: route?.duration,
  legs: route?.legs?.length ?? 0,
  hasPolyline: Boolean(route?.polyline?.encodedPolyline),
});

// 4. OpenAI Responses API — strict function call
const ai = await timedFetch('https://api.openai.com/v1/responses', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${openaiKey}`,
  },
  body: JSON.stringify({
    model,
    store: false,
    max_output_tokens: 200,
    input: 'Take me to the Avalon Mall.',
    tool_choice: 'required',
    tools: [
      {
        type: 'function',
        name: 'geocode_place',
        description: 'Resolve a destination or landmark query via the server mapping adapter.',
        strict: true,
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    ],
  }),
});
const fnCall = (ai.json?.output || []).find((o) => o.type === 'function_call');
console.log('4) OpenAI Responses API:', {
  ok: Boolean(fnCall?.name),
  ms: ai.ms,
  model: ai.json?.model,
  tool: fnCall?.name,
  args: fnCall?.arguments,
  usage: ai.json?.usage,
});