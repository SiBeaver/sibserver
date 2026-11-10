import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleMcpRequest } from '../src/mcp/http-server.js';
import type { ProjectManager } from '../src/projects/manager.js';

const manager = {
  getProject: async (slug: string) => (slug === 'demo' ? { metadata: { name: 'demo' } } : null),
  getContext: () => ({}),
} as unknown as ProjectManager;

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const handled = await handleMcpRequest(req, res, manager);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}/demo/mcp`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
}

describe('MCP 无状态 HTTP 传输', () => {
  it('initialize 不分配 Mcp-Session-Id', async () => {
    const res = await post({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    const data = await res.json() as { result: { serverInfo: { name: string } } };
    expect(data.result.serverInfo.name).toBe('si-beaver/demo');
  });

  it('不带 session 头可 tools/list', async () => {
    const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(res.status).toBe(200);
    const data = await res.json() as { result: { tools: Array<{ name: string }> } };
    expect(data.result.tools.map(t => t.name)).toContain('get_project_info');
  });

  it('携带失效 session 头仍可 tools/call', async () => {
    const res = await post(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_project_info', arguments: {} } },
      { 'Mcp-Session-Id': 'deadbeef-stale' },
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { result: { content: Array<{ text: string }> } };
    expect(data.result.content[0].text).toContain('demo');
  });

  it('GET 返回 405 且 Allow: POST', async () => {
    const res = await fetch(base, { headers: { Accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
