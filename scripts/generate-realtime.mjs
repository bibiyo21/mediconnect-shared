// Generates packages/api-client/src/generated/realtime-events.ts from the backend's realtime contract
// (mediconnect-backend/openapi/realtime-events.json, next to the OpenAPI document). Hints only: the
// payload types are typed here, never hand-copied into an app.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const openapiSource = resolve(process.env.BACKEND_OPENAPI ?? '../backend/openapi/openapi.json');
const source = resolve(dirname(openapiSource), 'realtime-events.json');
const target = resolve('packages/api-client/src/generated/realtime-events.ts');

if (!existsSync(source)) {
  console.error(`Realtime contract not found at ${source}. Set BACKEND_OPENAPI or check out mediconnect-backend next to this repo.`);
  process.exit(1);
}

const contract = JSON.parse(readFileSync(source, 'utf8'));
const TYPES = { string: 'string', integer: 'number', 'string|null': 'string | null' };

const names = Object.keys(contract.events);
const payloadType = (name) => {
  const fields = Object.entries(contract.events[name].payload).map(([key, kind]) => {
    const type = TYPES[kind];
    if (!type) {
      throw new Error(`Unknown payload type "${kind}" for ${name}.${key}`);
    }
    return `  ${key}: ${type};`;
  });
  return `export interface ${name}Hint {\n${fields.join('\n')}\n}`;
};

const body = [
  `export const REALTIME_CONTRACT_VERSION = ${JSON.stringify(contract.version)} as const;`,
  '',
  ...names.map(payloadType),
  '',
  `export type RealtimeEventName = ${names.map((n) => `'${n}'`).join(' | ')};`,
  '',
  'export interface RealtimeHintMap {',
  ...names.map((n) => `  ${n}: ${n}Hint;`),
  '}',
  '',
  '/** Channel name templates per event, as documented in the contract (client prefix presence-). */',
  'export const REALTIME_EVENT_CHANNELS = {',
  ...names.map((n) => `  ${n}: ${JSON.stringify(contract.events[n].channels)},`),
  '} as const;',
  '',
].join('\n');

writeFileSync(target, `// GENERATED from mediconnect-backend realtime-events.json (contract v${contract.version}). Do not edit: run \`pnpm generate\`.\n${body}`);
console.log(`Generated ${target} from realtime contract v${contract.version}`);
