#!/usr/bin/env node
/** `npm run status` — ask the running bridge for its status, using the same signed request the MCP server uses. */
import './quiet.js';
import { bridgeRequest } from './client.js';

try {
  process.stdout.write(JSON.stringify(await bridgeRequest('/status'), null, 2) + '\n');
} catch (e) {
  process.stderr.write(`${e?.message || 'status check failed'}\n`);
  process.exit(1);
}
