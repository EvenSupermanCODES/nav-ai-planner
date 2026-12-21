import { config } from '../config.js';
import { FixtureMapsProvider } from './fixtureProvider.js';
import { LiveGoogleMapsProvider } from './liveGoogleProvider.js';
import { MapsError, type MapsProvider } from './types.js';

export const fixtureMapsProvider = new FixtureMapsProvider();
const liveGoogleMapsProvider = new LiveGoogleMapsProvider();

export function getMapsProvider(override?: 'live' | 'fixture'): MapsProvider {
  const mode = override ?? config.MAPS_MODE;
  return mode === 'live' ? liveGoogleMapsProvider : fixtureMapsProvider;
}

export async function withSingleTransientRetry<T>(
  fn: () => Promise<T>,
  deadlineMs = Date.now() + 9000
): Promise<{ result: T; retries: number }> {
  try {
    return { result: await fn(), retries: 0 };
  } catch (err) {
    if (err instanceof MapsError && err.retryable && Date.now() < deadlineMs - 500) {
      return { result: await fn(), retries: 1 };
    }
    throw err;
  }
}