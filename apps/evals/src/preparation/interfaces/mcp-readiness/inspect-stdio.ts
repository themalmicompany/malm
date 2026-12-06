import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  throw new Error('MCP stdio command is required.');
}
const client = new Client({ name: 'malm-mcp-readiness-check', version: '1.0.0' });
const transport = new StdioClientTransport({ command, args, env: process.env, stderr: 'pipe' });
try {
  await client.connect(transport);
  const result = await client.listTools();
  process.stdout.write(
    `${JSON.stringify({ tools: result.tools.map(({ name, description }) => ({ name, ...(description ? { description } : {}) })) })}\n`,
  );
} finally {
  await client.close();
}
