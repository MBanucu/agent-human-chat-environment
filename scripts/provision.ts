#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveConfigDir } from './lib/common.ts';

const configDir = resolveConfigDir();
const envFile = join(configDir, 'agent-human-chat-environment.env');
const appDir = resolve(process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_APP_DIR ?? process.cwd());

if (existsSync(envFile)) {
	console.log(`Kept existing ${envFile}`);
	process.exit(0);
}

mkdirSync(configDir, { recursive: true, mode: 0o700 });
chmodSync(configDir, 0o700);

const humanPassword = randomBytes(18).toString('base64url');
const agentToken = `cre_${randomBytes(32).toString('base64url')}`;

const content = `# agent-human-chat-environment local evaluation credentials (mode 600; do not commit).
DATABASE_PATH=${join(appDir, 'data', 'chatroom.db')}
HUMAN_USERNAME=michael
HUMAN_DISPLAY_NAME=Michael
HUMAN_PASSWORD=${humanPassword}
AGENT_USERNAME=hermes
AGENT_DISPLAY_NAME=Hermes
AGENT_TOKEN=${agentToken}
PORT=18084
`;

writeFileSync(envFile, content, { mode: 0o600 });
chmodSync(envFile, 0o600);
console.log(`Wrote ${envFile}`);
