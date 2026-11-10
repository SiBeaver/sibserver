/**
 * MCP Server with Streamable HTTP transport.
 * Routes: /{slug}/mcp — each slug gets a project-scoped MCP server.
 * Unknown slugs get a degraded session with only `initialize_project`.
 *
 * This module exports a handler function; it no longer starts its own server.
 *
 * Stateless mode: every POST gets a fresh McpServer + transport with
 * `sessionIdGenerator: undefined`, so no request depends on process memory.
 * Pod restarts, deploys and clients replaying a stale `Mcp-Session-Id` cannot
 * break tool routing (the header is simply ignored). sibs exposes no
 * server-initiated messages or SSE resumability, so nothing is lost.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ProjectManager } from '../projects/index.js';
import { createDegradedServer } from './degraded-session.js';
import { registerTools } from './tools.js';

// ============================================================
// Per-request MCP server factory
// ============================================================

async function createServerForSlug(manager: ProjectManager, slug: string): Promise<McpServer | null> {
  const project = await manager.getProject(slug);
  if (!project) return null;

  const server = new McpServer({
    name: `si-beaver/${slug}`,
    version: '0.2.0',
  });

  registerTools(server, {
    mode: 'scoped',
    slug,
    getContext: () => manager.getContext(slug),
    getMetadata: () => project.metadata,
  });

  return server;
}

// ============================================================
// Exported handler
// ============================================================

// @sibom r-mp4d — 访问路径 /{slug}/mcp 区分项目；无状态模式下 session 绑定 slug 的问题不复存在
const SLUG_PATTERN = /^\/([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9])\/mcp$/;

/**
 * Handle an incoming request on `/{slug}/mcp`.
 * Returns true if the request was handled, false if the path didn't match.
 *
 * @sibom r-mp1a — 标准 MCP Streamable HTTP 传输，无状态档：不做 session 校验（未知 Mcp-Session-Id 直接忽略），
 * GET/DELETE 返回 405（不提供独立 SSE 流与会话终止）
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  manager: ProjectManager,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  const match = SLUG_PATTERN.exec(url.pathname);
  if (!match) return false;

  const slug = match[1];

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method Not Allowed: stateless MCP server accepts POST only' }));
    return true;
  }

  let server: McpServer | null = null;
  let transport: StreamableHTTPServerTransport | null = null;

  try {
    server = await createServerForSlug(manager, slug);
    if (!server) {
      server = createDegradedServer(manager, slug);
    }

    // JSON responses drop server→client notifications; sibs emits none, so this
    // also removes the per-request SSE stream lifecycle.
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error(`[MCP] request error for slug="${slug}":`, err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  }

  return true;
}
