import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.env.MALM_MCP_URL;
if (!url) {
  throw new Error('MCP HTTP URL is required.');
}
const header = process.env.MALM_MCP_AUTH_HEADER;
const value = process.env.MALM_MCP_AUTH_VALUE;
const headers = header && value ? { [header]: value } : undefined;
const client = new Client({ name: 'malm-mcp-readiness-check', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: headers ? { headers } : undefined,
});
try {
  await client.connect(transport);
  const result = await client.listTools();
  process.stdout.write(
    `${JSON.stringify({ tools: result.tools.map(({ name, description }) => ({ name, ...(description ? { description } : {}) })) })}\n`,
  );
} finally {
  await client.close();
}
