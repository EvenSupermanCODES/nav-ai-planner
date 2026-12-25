import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_LIVE_KEYS = ['OPENAI_API_KEY', 'GOOGLE_MAPS_SERVER_KEY'];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(scriptDir, '..');
const envPath = path.join(serverDir, '.env');
const forwardedArgs = process.argv.slice(2);
const isFixtureMode = forwardedArgs.includes('--fixture');

function parseDotEnvFile(filePath) {
  const parsed = Object.create(null);
  if (!existsSync(filePath)) {
    return parsed;
  }

  const raw = readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.indexOf(' #');
      if (commentIndex !== -1) {
        value = value.slice(0, commentIndex).trim();
      }
    }

    parsed[key] = value;
  }

  return parsed;
}

if (!isFixtureMode) {
  const fileEnv = parseDotEnvFile(envPath);
  const missingKeys = REQUIRED_LIVE_KEYS.filter((key) => {
    const value = (process.env[key] ?? fileEnv[key] ?? '').trim();
    return value.length === 0;
  });

  if (missingKeys.length > 0) {
    console.error(
      `[eval:live] Missing required live API key(s): ${missingKeys.join(', ')}.\n` +
        `Set them in server/.env or your shell environment before running "npm run eval:live",\n` +
        `or run "npm run eval:live -- --fixture" for a zero-cost deterministic dry-run.`
    );
    process.exit(1);
  }
}

const childEnv = {
  ...process.env,
  MAPS_MODE: isFixtureMode ? 'fixture' : 'live',
  LLM_MODE: isFixtureMode ? 'fixture' : 'live',
};

if (!isFixtureMode && process.platform === 'win32') {
  const existingNodeOptions = (childEnv.NODE_OPTIONS ?? '').trim();
  if (!/(?:^|\s)--tls-max-v1\.2(?:\s|$)/.test(existingNodeOptions)) {
    childEnv.NODE_OPTIONS = existingNodeOptions
      ? `${existingNodeOptions} --tls-max-v1.2`
      : '--tls-max-v1.2';
  }
}

const tsxCliPath = path.join(serverDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
if (!existsSync(tsxCliPath)) {
  console.error(
    '[eval:live] Could not locate local tsx runtime (node_modules/tsx/dist/cli.mjs). Run "npm install" in server/ first.'
  );
  process.exit(1);
}

const child = spawn(process.execPath, [tsxCliPath, 'scripts/eval-live.ts', ...forwardedArgs], {
  cwd: serverDir,
  env: childEnv,
  stdio: 'inherit',
});

const forwardSignal = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('error', (err) => {
  console.error('[eval:live] Failed to launch evaluation runner:', err.message);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
