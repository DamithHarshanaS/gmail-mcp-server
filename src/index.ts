import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { initializeLogger, logger } from "./logger.js";
import { getAuthClient } from "./auth.js";
import { registerGmailTools } from "./tools/index.js";

const SERVER_NAME = "gmail";
const SERVER_VERSION = "1.0.0";
const TOTAL_TOOLS = 10;

/**
 * Register process signal listeners for graceful shutdown.
 * @returns Void.
 */
function setupSignalHandlers(): void {
  const shutdown = (signal: string): void => {
    logger.info(`[SHUTDOWN] Received ${signal}. Stopping MCP server gracefully.`);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * Bootstrap and run the MCP server.
 * @returns Promise that resolves when startup completes.
 */
async function startServer(): Promise<void> {
  try {
    const config = loadConfig();
    initializeLogger(config);

    logger.info(
      `[STARTUP] ${SERVER_NAME} v${SERVER_VERSION} | request_logging=${config.logging.enable_request_log ? "enabled" : "disabled"}`
    );

    const authClient = await getAuthClient(config);

    const server = new McpServer({
      name: SERVER_NAME,
      version: SERVER_VERSION
    });

    registerGmailTools(server, authClient);

    logger.info(`[STARTUP] ${TOTAL_TOOLS} Gmail tools registered`);

    const transport = new StdioServerTransport();
    await server.connect(transport);

    logger.info("MCP server running - waiting for Claude CLI connection");

    setupSignalHandlers();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[STARTUP] Failed to start server: ${message}`);
    process.exit(1);
  }
}

await startServer();
