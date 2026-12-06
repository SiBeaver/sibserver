import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { handleMcpRequest } from '../src/mcp/http-server.js';
import { registerTools } from '../src/mcp/tools.js';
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

  it('Agent 工具面不含需求写入与节点删除（r-mp2b/r-dc3c/r-kn3c）', async () => {
    const res = await post({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    expect(res.status).toBe(200);
    const data = await res.json() as { result: { tools: Array<{ name: string }> } };
    const names = data.result.tools.map(t => t.name);
    for (const removed of ['define_requirement', 'update_requirement_status', 'update_requirement_acceptance', 'delete_node']) {
      expect(names).not.toContain(removed);
    }
    expect(names).toContain('batch_operations');
  });

  it('batch_operations 拒绝白名单外操作并回显允许列表', async () => {
    const res = await post({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: {
        name: 'batch_operations',
        arguments: {
          operations: [
            { op: 'delete_node', params: { node_id: 'x' } },
            { op: 'define_requirement', params: { title: 'x', source: 'oral' } },
          ],
        },
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json() as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(data.result.content[0].text) as {
      results: Array<{ op: string; success: boolean; error?: string }>;
      summary: { succeeded: number; failed: number };
    };
    expect(payload.summary.succeeded).toBe(0);
    expect(payload.summary.failed).toBe(2);
    for (const item of payload.results) {
      expect(item.success).toBe(false);
      expect(item.error).toContain('Allowed operations');
      const allowed = (item.error ?? '').split('Allowed operations:')[1];
      expect(allowed).toContain('record_knowledge');
      expect(allowed).not.toContain('delete_node');
      expect(allowed).not.toContain('define_requirement');
    }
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

// 工具目录单源守卫：scoped/global 必须从同一份 TOOL_CATALOG 注册，
// global 仅多注入可选 project 参数；任何一侧单独加工具/改描述都会在此失败。
describe('MCP 工具目录单源（scoped/global 同步）', () => {
  async function listTools(mode: 'scoped' | 'global') {
    const mgr = {
      getProject: async () => ({ metadata: { name: 'demo' } }),
      getContext: () => ({}),
      getDefaultProject: async () => 'demo',
      listProjects: async () => [],
    } as unknown as ProjectManager;
    const server = new McpServer({ name: `sync-${mode}`, version: '1.0.0' });
    registerTools(server, mode === 'scoped'
      ? { mode: 'scoped', getContext: () => ({} as never), slug: 'demo', getMetadata: () => ({}) }
      : { mode: 'global', manager: mgr });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'sync', version: '1.0.0' });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    await server.close();
    return tools;
  }

  it('global = 共享目录 + project 参数 + 项目管理工具；描述与 schema 同源', async () => {
    const scoped = await listTools('scoped');
    const global = await listTools('global');
    const scopedOnly = ['get_project_info'];
    const globalOnly = ['list_projects', 'create_project', 'set_default_project', 'get_current_project'];
    const sharedScoped = scoped.filter(t => !scopedOnly.includes(t.name));
    const sharedGlobal = global.filter(t => !globalOnly.includes(t.name));
    // 目录全集快照：双侧同时删工具也会在此失败
    const catalogNames = [
      'define_witem', 'decompose_witem', 'update_witem_status',
      'record_decision', 'update_decision_status',
      'evaluate_gap', 'get_gap_baseline', 'set_gap_baseline', 'report_evidence',
      'get_evidence_scene', 'get_evidence_history', 'sign_gap_waiver', 'reconcile_gap',
      'register_constraint_set', 'list_constraint_sets',
      'list_claims', 'get_claim', 'create_claim', 'renew_claim', 'release_claim',
      'revoke_claim', 'report_claim', 'narrow_claim_boundary', 'propose_claim_contract_change',
      'list_contract_proposals',
      'register_executor', 'list_executors',
      'register_workflow_template', 'list_workflow_templates', 'get_workflow_template', 'check_workflow_template_gates',
      'identify_risk', 'update_risk', 'register_tech_debt',
      'record_knowledge', 'link_nodes', 'batch_operations',
      'get_project_state', 'cockpit', 'get_node_context', 'search_nodes', 'get_roadmap',
      'witem_progress', 'decision_trail', 'knowledge_trail', 'knowledge_map',
      'stale_items', 'current_blockers', 'recent_activity', 'full_text_search',
      'context_pack',
    ];
    expect(sharedScoped.map(t => t.name).sort()).toEqual([...catalogNames].sort());
    expect(sharedGlobal.map(t => t.name).sort()).toEqual([...catalogNames].sort());
    expect(scoped.map(t => t.name)).toContain('get_project_info');
    for (const name of globalOnly) expect(global.map(t => t.name)).toContain(name);

    const gm = new Map(sharedGlobal.map(t => [t.name, t]));
    for (const t of sharedScoped) {
      const g = gm.get(t.name)!;
      expect(g.description, `${t.name} 描述`).toBe(t.description);
      const { project, ...rest } = (g.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect(project, `${t.name} project 参数`).toBeDefined();
      expect(rest, `${t.name} schema`).toEqual(t.inputSchema.properties ?? {});
      expect(g.inputSchema.required ?? [], `${t.name} required`).toEqual(t.inputSchema.required ?? []);
    }
    // strict 声明：propose_claim_contract_change 两模式都声明拒绝未知字段。
    // 注：SDK 对所有工具的 JSON schema 都输出 additionalProperties:false（客户端声明），
    // 运行时 strict 语义来自 zod .strict()，仅 propose 使用（审核运行时探针已验证）。
    for (const tools of [scoped, global]) {
      const propose = tools.find(t => t.name === 'propose_claim_contract_change')!;
      expect(propose.inputSchema.additionalProperties).toBe(false);
    }
  });
});
