/**
 * Stdio MCP server for the critique eval. Advertises the real `mdr_critique`
 * tool, validates calls with the real validator, and records them to the file
 * named by MDR_CRITIQUE_CAPTURE. It never starts md-redline, never reads the
 * real home dir, and never opens a browser. Nothing may write to stdout here
 * except the MCP transport.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  CAPTURE_ENV,
  EXTRA_GUIDANCE_ENV,
  appendCaptureFile,
  critiqueTools,
  handleCaptureCall,
} from './capture-core.js';

async function main(): Promise<void> {
  const capturePath = process.env[CAPTURE_ENV];
  if (!capturePath) throw new Error(`${CAPTURE_ENV} is not set`);

  const server = new Server(
    { name: 'md-redline', version: '0.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: critiqueTools(process.env[EXTRA_GUIDANCE_ENV]),
  }));
  server.setRequestHandler(
    CallToolRequestSchema,
    async (request) =>
      handleCaptureCall(request.params.name, request.params.arguments, {
        append: (call) => appendCaptureFile(capturePath, call),
      }) as CallToolResult,
  );
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`capture-server: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
