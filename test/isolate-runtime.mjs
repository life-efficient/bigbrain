// Run before imports so fixtures, including their CLI children, cannot select
// a real default Brain or load provider credentials from the user's home.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(tmpdir(), 'bigbrain-test-home-'));
process.env.HOME = home;
for (const name of ['OPENAI_API_KEY', 'BIGBRAIN_OPENAI_KEYCHAIN_ACCOUNT', 'BIGBRAIN_HOME',
  'BIGBRAIN_POINTER_PATH', 'BIGBRAIN_STATE_ROOT', 'BIGBRAIN_MCP_TOKEN', 'MCP_AUTH_TOKEN']) {
  delete process.env[name];
}
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
