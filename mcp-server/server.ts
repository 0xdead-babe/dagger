import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import crypto from 'crypto';
import { authorizeTool, clientAccess } from './access';
import { MirrorStore } from './mirror-store';
import type { MirrorData } from '../src/durability/snapshot';

const WSS_PORT = Number(process.env.DAGGER_PORT ?? 3004);
if (!Number.isInteger(WSS_PORT) || WSS_PORT < 1 || WSS_PORT > 65535) {
  console.error('[MCP Proxy] DAGGER_PORT must be a valid TCP port.');
  process.exit(1);
}
const REQUEST_TIMEOUT_MS = 10000;
const HANDSHAKE_TIMEOUT_MS = 5000;
const clientMode = process.argv.includes('--client');
const daemonMode = process.argv.includes('--daemon');
const bookmarkUrl = z.url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'Bookmark URL must use HTTP or HTTPS');
const extensionToken = process.env.DAGGER_TOKEN;
const clientToken = process.env.DAGGER_MCP_TOKEN;
const expectedToken = clientMode ? clientToken : extensionToken;
const grant = clientAccess(extensionToken, clientToken, process.env.DAGGER_MCP_ACCESS);

if (!expectedToken || expectedToken.length < 16) {
  console.error(clientMode ? 'Set DAGGER_MCP_TOKEN to the separate client credential.' : 'Set DAGGER_TOKEN to the extension pairing token.');
  process.exit(1);
}

let extensionSocket: WebSocket | null = null;
let clientSocket: WebSocket | null = null;
let clientAuthenticated = false;
let checkTimer: ReturnType<typeof setInterval> | null = null;
let checkTimerGeneration = 0;
const mirrorStore = clientMode ? null : new MirrorStore();
if (mirrorStore) {
  try { await mirrorStore.initialize(); }
  catch (error) {
    console.error('[MCP Proxy] Cannot initialize disk mirror:', error);
    process.exit(1);
  }
}

const pendingRequests = new Map<string, {
  socket: WebSocket;
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}>();

function rejectPending(socket: WebSocket, reason: string) {
  for (const [id, pending] of pendingRequests) {
    if (pending.socket !== socket) continue;
    clearTimeout(pending.timeout);
    pendingRequests.delete(id);
    pending.reject(new Error(reason));
  }
}

function resetMirrorCheckTimer(): void {
  const generation = ++checkTimerGeneration;
  if (checkTimer) clearInterval(checkTimer);
  checkTimer = null;
  if (!mirrorStore) return;
  void mirrorStore.status().then((status) => {
    if (generation !== checkTimerGeneration) return;
    if (status.intervalMinutes === 0) return;
    checkTimer = setInterval(() => {
      if (extensionSocket?.readyState === WebSocket.OPEN) {
        extensionSocket.send(JSON.stringify({ type: 'mirror_check' }));
      }
    }, status.intervalMinutes * 60_000);
  });
}

if (!clientMode) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: WSS_PORT, maxPayload: 60 * 1024 * 1024 });
  wss.on('connection', (ws) => {
    let identity: 'extension' | 'mcp-client' | null = null;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const handshakeTimeout = setTimeout(() => ws.close(1008, 'Handshake required'), HANDSHAKE_TIMEOUT_MS);

    ws.on('message', (message) => {
      void (async () => {
        try {
          const data: unknown = JSON.parse(message.toString());
          if (!data || typeof data !== 'object') return;
          const envelope = data as Record<string, unknown>;

          if (!identity) {
            if (envelope.type !== 'handshake' ||
              !['dagger-extension', 'dagger-mcp-client'].includes(String(envelope.client)) ||
              typeof envelope.token !== 'string') {
              ws.close(1008, 'Invalid handshake');
              return;
            }
            const supplied = Buffer.from(envelope.token);
            const credential = envelope.client === 'dagger-extension' ? extensionToken : grant === 'off' ? undefined : clientToken;
            if (!credential) { ws.close(1008, 'Client access disabled'); return; }
            const expected = Buffer.from(credential);
            if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
              ws.send(JSON.stringify({ type: 'handshake_error', error: 'Invalid pairing token. Please update DAGGER_TOKEN.' }), () => ws.close(1008, 'Invalid token'));
              return;
            }
            if (envelope.client === 'dagger-extension' && extensionSocket?.readyState === WebSocket.OPEN) {
              ws.close(1008, 'Extension already connected');
              return;
            }
            clearTimeout(handshakeTimeout);
            identity = envelope.client === 'dagger-extension' ? 'extension' : 'mcp-client';
            if (identity === 'extension') extensionSocket = ws;
            console.error(`[MCP Proxy] ${identity} authenticated`);
            ws.send(JSON.stringify({ type: 'handshake_ack', server: 'dagger-mcp-proxy', access: grant }));
            heartbeat = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'heartbeat' }));
            }, 20000);
            return;
          }

          if (identity === 'extension' && envelope.type === 'response' && typeof envelope.id === 'string') {
            const pending = pendingRequests.get(envelope.id);
            if (pending?.socket === ws) {
              clearTimeout(pending.timeout);
              pendingRequests.delete(envelope.id);
              if (typeof envelope.error === 'string') pending.reject(new Error(envelope.error));
              else pending.resolve(envelope.payload);
            }
          }
          if (identity === 'extension' && envelope.type === 'mirror_request' && typeof envelope.id === 'string') {
            try {
              let payload: unknown;
              if (envelope.action === 'status') payload = await mirrorStore!.status();
              else if (envelope.action === 'read') payload = await mirrorStore!.readSnapshot();
              else if (envelope.action === 'configure') {
                if (typeof envelope.path !== 'string' || typeof envelope.intervalMinutes !== 'number') throw new Error('Invalid mirror settings.');
                payload = await mirrorStore!.configure(envelope.path, envelope.intervalMinutes);
                resetMirrorCheckTimer();
              } else if (envelope.action === 'put') {
                if (typeof envelope.checksum !== 'string' || !(envelope.expectedChecksum === null || typeof envelope.expectedChecksum === 'string')) {
                  throw new Error('Invalid mirror write request.');
                }
                payload = await mirrorStore!.put(envelope.data as MirrorData, envelope.expectedChecksum, envelope.checksum);
              } else if (envelope.action === 'archive') {
                if (typeof envelope.checksum !== 'string') throw new Error('Invalid browser archive request.');
                payload = await mirrorStore!.archive(envelope.data as MirrorData, envelope.checksum);
              } else if (envelope.action === 'restore_previous') {
                payload = await mirrorStore!.restorePrevious();
              } else throw new Error('Unknown mirror action.');
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'mirror_response', id: envelope.id, payload }));
            } catch (error) {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'mirror_response', id: envelope.id,
                error: error instanceof Error ? error.message : 'Disk mirror operation failed.' }));
            }
          }
          if (identity === 'mcp-client' && envelope.type === 'tool_request' && typeof envelope.id === 'string' &&
            typeof envelope.tool === 'string' && envelope.args && typeof envelope.args === 'object' && !Array.isArray(envelope.args)) {
            try {
              const payload = await executeInExtension(envelope.tool, envelope.args as Record<string, unknown>);
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'tool_response', id: envelope.id, payload }));
            } catch (error) {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'tool_response', id: envelope.id,
                error: error instanceof Error ? error.message : 'MCP request failed.' }));
            }
          }
        } catch (error) {
          console.error('[MCP Proxy] Invalid WebSocket message', error);
          ws.close(1003, 'Invalid message');
        }
      })();
    });

    ws.on('close', () => {
      clearTimeout(handshakeTimeout);
      clearInterval(heartbeat);
      rejectPending(ws, 'Extension disconnected');
      if (extensionSocket === ws) {
        extensionSocket = null;
        console.error('[MCP Proxy] Extension disconnected');
      }
    });
    ws.on('error', (error) => console.error('[MCP Proxy] WebSocket error', error));
  });

  wss.on('listening', () => console.error(`[MCP Proxy] WebSocket server listening on 127.0.0.1:${WSS_PORT}`));
  wss.on('error', (error) => {
    console.error('[MCP Proxy] WebSocket server error', error);
    process.exit(1);
  });
  resetMirrorCheckTimer();
}

const pendingClientRequests = new Map<string, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}>();

function connectMcpClient(): void {
  if (!clientMode) return;
  const socket = new WebSocket(`ws://127.0.0.1:${WSS_PORT}`);
  clientSocket = socket;
  socket.on('open', () => socket.send(JSON.stringify({ type: 'handshake', client: 'dagger-mcp-client', token: expectedToken })));
  socket.on('message', (message) => {
    try {
      const data = JSON.parse(message.toString()) as Record<string, unknown>;
      if (data.type === 'handshake_ack') {
        clientAuthenticated = true;
        console.error('[MCP Client] Connected to Dagger proxy');
      }
      if (data.type === 'handshake_error') console.error('[MCP Client] Authentication failed:', data.error);
      if (data.type === 'heartbeat') socket.send(JSON.stringify({ type: 'heartbeat_ack' }));
      if (data.type === 'tool_response' && typeof data.id === 'string') {
        const pending = pendingClientRequests.get(data.id);
        if (!pending) return;
        clearTimeout(pending.timeout);
        pendingClientRequests.delete(data.id);
        if (typeof data.error === 'string') pending.reject(new Error(data.error));
        else pending.resolve(data.payload);
      }
    } catch (error) { console.error('[MCP Client] Invalid proxy response', error); }
  });
  socket.on('error', (error) => console.error('[MCP Client] Proxy connection failed:', error.message));
  socket.on('close', () => {
    if (clientSocket !== socket) return;
    clientSocket = null;
    clientAuthenticated = false;
    for (const [id, pending] of pendingClientRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Dagger proxy disconnected'));
      pendingClientRequests.delete(id);
    }
    setTimeout(connectMcpClient, 5000);
  });
}

if (clientMode) connectMcpClient();

async function executeInExtension(toolName: string, args: Record<string, unknown>): Promise<unknown> {
  if (!clientMode) authorizeTool(toolName, grant);
  const socket = clientMode ? clientSocket : extensionSocket;
  if (!socket || socket.readyState !== WebSocket.OPEN || (clientMode && !clientAuthenticated)) {
    throw new Error(clientMode ? 'Dagger proxy is not connected' : 'Extension is not connected to the proxy');
  }

  const id = crypto.randomUUID();
  if (clientMode) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingClientRequests.delete(id);
        reject(new Error('Request to Dagger proxy timed out'));
      }, REQUEST_TIMEOUT_MS + 1000);
      pendingClientRequests.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify({ type: 'tool_request', id, tool: toolName, args }), (error) => {
        if (error && pendingClientRequests.delete(id)) { clearTimeout(timeout); reject(error); }
      });
    });
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error('Request to extension timed out'));
    }, REQUEST_TIMEOUT_MS);
    pendingRequests.set(id, { socket, resolve, reject, timeout });
    socket.send(JSON.stringify({
      type: 'request',
      id,
      tool: toolName,
      args
    }), (error) => {
      if (error && pendingRequests.delete(id)) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  });
}

const server = new McpServer({
  name: 'dagger-bookmark-manager',
  version: '1.0.0',
});

server.tool(
  'search_bookmarks',
  'Search bookmarks by a query string, read status, and tags.',
  {
    query: z.string().optional().describe('Search query string for title, URL, or description.'),
    read: z.boolean().optional().describe('Filter by read status (true for read, false for unread).'),
    tagNames: z.array(z.string()).optional().describe('Filter by an array of tag names.'),
    limit: z.number().int().min(1).max(100).default(10).describe('Maximum number of results to return (default: 10, max: 100).'),
  },
  async (args) => {
    const result = await executeInExtension('search_bookmarks', args);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };
  }
);

server.tool(
  'list_bookmarks',
  'List all bookmarks with pagination support. Can also filter by read status and tags.',
  {
    limit: z.number().int().min(1).max(100).default(10).describe('Maximum number of results to return (default: 10, max: 100).'),
    offset: z.number().int().min(0).default(0).describe('Number of results to skip (for pagination).'),
    read: z.boolean().optional().describe('Filter by read status (true for read, false for unread).'),
    tagNames: z.array(z.string()).optional().describe('Filter by an array of tag names.'),
  },
  async (args) => {
    const result = await executeInExtension('list_bookmarks', args);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };
  }
);

server.tool(
  'add_bookmark',
  'Add a new bookmark. Creates tags if they do not exist. Returns the newly created bookmark.',
  {
    url: bookmarkUrl.describe('The HTTP or HTTPS URL of the bookmark.'),
    title: z.string().optional().describe('The title of the bookmark.'),
    description: z.string().optional().describe('A description for the bookmark.'),
    tagNames: z.array(z.string()).optional().describe("An array of tag names to associate with the bookmark. Tags will be created if they don't exist."),
    read: z.boolean().default(false).describe('Whether the bookmark has been read (default: false).'),
  },
  async (args) => {
    const result = await executeInExtension('add_bookmark', args);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };
  }
);

server.tool(
  'list_tags',
  'List all available tags with their ID and name.',
  {},
  async () => {
    const result = await executeInExtension('list_tags', {});
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };
  }
);

server.tool(
  'delete_bookmark',
  'Move a bookmark to Trash by its ID. It can be restored later.',
  {
    id: z.string().describe('The ID of the bookmark to delete.'),
  },
  async (args) => {
    const result = await executeInExtension('delete_bookmark', args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.tool(
  'list_trash',
  'List deleted bookmarks and tags available for restoration.',
  {
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  },
  async (args) => {
    const result = await executeInExtension('list_trash', args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.tool(
  'restore_trash_item',
  'Restore a deleted bookmark or tag using its Trash item ID.',
  { id: z.string().min(1) },
  async (args) => {
    const result = await executeInExtension('restore_trash_item', args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.tool(
  'update_bookmark',
  'Update an existing bookmark. Only provided fields will be updated.',
  {
    id: z.string().describe('The ID of the bookmark to update.'),
    expectedUpdatedAt: z.number().int().nonnegative().optional().describe('Reject the edit if the bookmark changed since this updatedAt timestamp.'),
    title: z.string().optional().describe('New title for the bookmark.'),
    description: z.string().optional().describe('New description.'),
    url: bookmarkUrl.optional().describe('New HTTP or HTTPS URL.'),
    read: z.boolean().optional().describe('Set read status.'),
    pinned: z.boolean().optional().describe('Set pinned status.'),
    tagNames: z.array(z.string()).optional().describe('Replace tags with these tag names. Tags will be created if they don\'t exist.'),
  },
  async (args) => {
    const result = await executeInExtension('update_bookmark', args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

if (!daemonMode) {
  const transport = new StdioServerTransport();
  server.connect(transport).then(() => {
    console.error('[MCP Proxy] MCP Server listening on stdio');
  }).catch((error) => {
    console.error('[MCP Proxy] Failed to start MCP Server', error);
    process.exit(1);
  });
}
