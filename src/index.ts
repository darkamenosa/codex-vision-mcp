#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./constants.js";
import { authSummary, prepareAuth } from "./services/auth.js";
import { registerVisionTools } from "./tools/vision-tools.js";
import { setupConsoleRedirection } from "./utils/logger.js";

function usage(): string {
  return `Usage:
  codex-vision-mcp
  node dist/index.js

Options:
  --smoke       Check Codex OAuth discovery and print redacted auth metadata.
  --version     Print version.
  -h, --help    Show this help.

Environment:
  CODEX_VISION_MODEL                 Responses model. Default: gpt-5.5
  CODEX_VISION_BASE_URL              Codex backend base URL. Default: https://chatgpt.com/backend-api/codex
  CODEX_VISION_AUTH_JSON             Explicit auth JSON path.
  CODEX_VISION_IMAGE_DETAIL          auto, low, high, or original. Default: high
  CODEX_VISION_TIMEOUT_MS            Request timeout in milliseconds. Default: 300000
  CODEX_VISION_MAX_IMAGE_MB          Local image size limit. Default: 10
  CODEX_VISION_MAX_VIDEO_MB          Video size limit before frame extraction. Default: 50
  CODEX_VISION_VIDEO_FRAMES          Frames to extract for analyze_video. Default: 4
  CODEX_VISION_MCP_LOG_PATH          Log file path. Default: ~/.codex-vision-mcp/codex-vision-mcp-YYYY-MM-DD.log
`;
}

async function smoke(): Promise<void> {
  const { auth, refresh } = await prepareAuth({
    forceRefresh: process.env.CODEX_VISION_FORCE_REFRESH === "1"
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        auth: authSummary(auth),
        refresh: refresh
          ? {
              refreshed: refresh.refreshed,
              skipped: refresh.skipped
            }
          : null
      },
      null,
      2
    )}\n`
  );
}

async function startServer(): Promise<void> {
  setupConsoleRedirection();

  const server = new McpServer(
    {
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  registerVisionTools(server);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.info(`${PACKAGE_NAME} running over stdio`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(usage());
    return;
  }
  if (args.includes("--version")) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }
  if (args.includes("--smoke")) {
    await smoke();
    return;
  }

  await startServer();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`codex-vision-mcp failed: ${message}\n`);
  process.exit(1);
});
