import { captureWindow } from "./capture";
import { db, libraryMutation, libraryWrite } from "../db/client";
import Dexie from "dexie";
import { addBookmark, updateBookmark, deleteBookmark } from "../db/bookmarks";
import { addTag } from "../db/tags";
import { restoreTrashEntry } from "../db/trash";
import type { Bookmark } from "../types/entities";
import { MirrorController } from "../durability/mirror";

async function updateBadgeCount() {
  try {
    const count = await db.bookmarks.filter(b => !b.read).count();
    if (count > 0) {
      chrome.action.setBadgeText({ text: count.toString() });
      chrome.action.setBadgeBackgroundColor({ color: '#E2622E' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch (err) {
    console.error("Failed to update badge count:", err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  console.log("Dagger Extension Installed");
  updateBadgeCount();
});

let badgeUpdateTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleBadgeUpdate() {
  if (badgeUpdateTimer) clearTimeout(badgeUpdateTimer);
  badgeUpdateTimer = setTimeout(() => {
    badgeUpdateTimer = null;
    updateBadgeCount();
  }, 100);
}

Dexie.on.storagemutated.subscribe(parts => {
  if (!libraryMutation(parts)) return;
  scheduleBadgeUpdate();
  if (chrome.storage?.local) {
    void mirrorController.onMutation().catch((error) => console.error("Could not mark disk mirror dirty:", error));
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "add-all-tabs") {
    try { await captureWindow(); }
    catch (error) {
      await chrome.notifications.create({ type: "basic", iconUrl: "/icons/icon-128.png", title: "Dagger capture failed", message: String(error) });
    }
    return;
  }
  const params = new URLSearchParams();
  if (command === "add-current-page") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) return;
    params.set("action", "add");
    params.set("url", tab.url);
    params.set("title", tab.title || "");
  } else if (command === "open-command-palette") {
    params.set("action", "command-palette");
  } else return;
  await chrome.windows.create({ url: chrome.runtime.getURL("index.html") + "?" + params.toString(),
    type: "popup", width: 520, height: 650, focused: true });
});

async function readTitlePrefix(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let remaining = 128 * 1024;
  let html = "";
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, remaining);
      html += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
      if (/<\/title>/i.test(html)) break;
    }
    return html + decoder.decode();
  } finally { await reader.cancel(); }
}

// Message listener for title fetching and other background tasks
chrome.runtime.onMessage.addListener((request: { type: string; payload?: unknown }, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
  if (!request || typeof request !== 'object' || typeof request.type !== 'string') return;
  if (request.type === 'BADGE_REFRESH') {
    if (sender.id === chrome.runtime.id) scheduleBadgeUpdate();
    return;
  }
  if (request.type === "FETCH_TITLE") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
    const url = (request.payload as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string' || !isWebUrl(url)) {
      sendResponse({ title: null, error: 'Invalid URL' });
      return;
    }

    fetch(url, { signal: AbortSignal.timeout(5000), credentials: "omit", referrerPolicy: "no-referrer" })
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP error! status: ${res.status}`);
        }
        return readTitlePrefix(res);
      })
      .then((html) => {
        // Use a regex to extract the <title> tag's inner text
        const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (match && match[1]) {
          sendResponse({ title: match[1].trim() });
        } else {
          sendResponse({ title: null });
        }
      })
      .catch((error) => {
        console.error("Background fetch title error:", error);
        sendResponse({ title: null, error: error.message });
      });

    // Return true to indicate we wish to send a response asynchronously
    return true;
  }
  if (request.type === "MCP_CONNECT" || request.type === "MCP_DISCONNECT" || request.type === "MCP_STATUS" || request.type.startsWith("MIRROR_")) {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) {
      sendResponse({ success: false, error: 'Extension page required' });
      return;
    }
  }
  if (request.type === "MCP_CONNECT") {
    const payload = request.payload as { url?: unknown; token?: unknown } | undefined;
    ++manualConnectionRevision;
    void connectWebSocket(payload?.url, payload?.token).then(sendResponse);
    return true;
  }
  if (request.type === "MCP_DISCONNECT") {
    ++manualConnectionRevision;
    connectionError = '';
    killConnection();
    mirrorController.setConfigured(false);
    void chrome.storage.local.remove(PROXY_CONFIG_KEY).then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false, error: 'Disconnected, but could not clear the saved connection.' }));
    return true;
  }
  if (request.type === "MCP_STATUS") {
    sendResponse({ state: connectionState, error: connectionError, url: mcpUrl });
    return;
  }
  if (request.type === "MIRROR_DIRTY") {
    void mirrorController.onMutation().then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error instanceof Error ? error.message : "Could not mark mirror dirty." }));
    return true;
  }
  if (request.type === "MIRROR_STATUS") {
    void mirrorController.schedule();
    sendResponse(mirrorController.getView());
    return;
  }
  if (request.type === "MIRROR_FLUSH") {
    void mirrorController.schedule().then(() => {
      const view = mirrorController.getView();
      const verified = view.state === 'healthy' || view.state === 'empty';
      sendResponse(verified ? { success: true, result: view } : { success: false, error: view.error || 'Disk verification is incomplete.' });
    })
      .catch((error) => sendResponse({ success: false, error: error instanceof Error ? error.message : "Mirror check failed." }));
    return true;
  }
  if (request.type === "MIRROR_CONFIGURE" || request.type === "MIRROR_USE_BROWSER" || request.type === "MIRROR_USE_DISK" || request.type === "MIRROR_RECOVER_PREVIOUS") {
    const payload = request.payload as { path?: unknown; intervalMinutes?: unknown } | undefined;
    const operation = request.type === "MIRROR_CONFIGURE"
      ? mirrorController.configure(payload?.path as string, payload?.intervalMinutes as number)
      : request.type === "MIRROR_USE_BROWSER"
        ? mirrorController.resolveWithBrowser()
        : request.type === "MIRROR_USE_DISK"
          ? mirrorController.resolveWithDisk()
          : mirrorController.recoverPrevious();
    void operation.then((result) => sendResponse({ success: true, result }))
      .catch((error) => sendResponse({ success: false, error: error instanceof Error ? error.message : "Mirror action failed." }));
    return true;
  }
});

type ConnectResult = { success: boolean; error?: string };
let completeHandshake: ((result: ConnectResult) => void) | null = null;
let manualConnectionRevision = 0;
let ws: WebSocket | null = null;
const PROXY_CONFIG_KEY = 'dagger:proxy-config';
let mcpUrl = '';
let connectionState: 'connecting' | 'connected' | 'disconnected' = 'disconnected';
let connectionError = '';
let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectToken = '';
let toolAccess: 'off' | 'read' | 'write' = 'off';
const mirrorPending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout> }>();

function sendMirrorRequest(action: string, fields: Record<string, unknown> = {}): Promise<unknown> {
  const socket = ws;
  if (!socket || connectionState !== 'connected' || socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('Dagger proxy is disconnected.'));
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      mirrorPending.delete(id);
      reject(new Error('Disk mirror request timed out.'));
    }, 30_000);
    mirrorPending.set(id, { resolve, reject, timeout });
    try { socket.send(JSON.stringify({ type: 'mirror_request', id, action, ...fields })); }
    catch (error) {
      clearTimeout(timeout);
      mirrorPending.delete(id);
      reject(error);
    }
  });
}

const mirrorController = new MirrorController(sendMirrorRequest, (view) => {
  chrome.runtime.sendMessage({ type: 'MIRROR_STATE_CHANGED', payload: view }).catch(() => {});
});

function rejectMirrorPending(reason: string): void {
  for (const [id, pending] of mirrorPending) {
    clearTimeout(pending.timeout);
    pending.reject(new Error(reason));
    mirrorPending.delete(id);
  }
}

function isWebUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function publishMcpState() {
  chrome.runtime.sendMessage({ type: 'MCP_STATE_CHANGED', payload: { state: connectionState, error: connectionError, url: mcpUrl } }).catch(() => {});
}

function settleHandshake(result: ConnectResult) {
  completeHandshake?.(result);
  completeHandshake = null;
}

function killConnection() {
  settleHandshake({ success: false, error: connectionError || 'Connection attempt canceled.' });
  if (handshakeTimer) clearTimeout(handshakeTimer);
  handshakeTimer = null;
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  rejectMirrorPending('Dagger proxy disconnected.');
  connectionState = 'disconnected';
  mirrorController.onDisconnected(connectionError || 'Proxy disconnected.');
  publishMcpState();
}

async function connectWebSocket(url: unknown, token: unknown): Promise<ConnectResult> {
  killConnection();
  if (typeof url !== 'string' || typeof token !== 'string' || token.length < 16) {
    connectionError = 'Enter a valid proxy URL and pairing token';
    publishMcpState();
    return { success: false, error: connectionError };
  }
  let socketUrl = url;
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'ws:' || !['localhost', '127.0.0.1'].includes(endpoint.hostname)) {
      throw new Error('Use a local ws://localhost or ws://127.0.0.1 proxy URL');
    }
    if (endpoint.protocol === 'ws:' && endpoint.hostname === 'localhost') {
      endpoint.hostname = '127.0.0.1';
      socketUrl = endpoint.toString();
    }
  } catch (error) {
    connectionError = error instanceof Error ? error.message : 'Invalid proxy URL';
    publishMcpState();
    return { success: false, error: connectionError };
  }
  mcpUrl = url;
  reconnectToken = token;
  connectionState = 'connecting';
  connectionError = '';
  publishMcpState();

  const handshake = new Promise<ConnectResult>(resolve => { completeHandshake = resolve; });
  try {
    const socket = new WebSocket(socketUrl);
    ws = socket;

    handshakeTimer = setTimeout(() => {
      if (ws === socket && connectionState === 'connecting') {
        connectionError = 'Timed out opening the local proxy. Check the address and allow local device access if your browser prompts.';
        killConnection();
      }
    }, 30_000);

    socket.onopen = () => {
      if (ws !== socket) return;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = setTimeout(() => {
        if (ws !== socket || connectionState !== 'connecting') return;
        connectionError = 'The listener did not answer the Dagger handshake. Check the proxy URL and port.';
        killConnection();
      }, 5000);
      console.log("[MCP Bridge] Connected to proxy server, sending handshake");
      socket.send(JSON.stringify({ type: 'handshake', client: 'dagger-extension', token }));
    };

    socket.onmessage = async (event) => {
      if (ws !== socket) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'handshake_error') {
          if (handshakeTimer) clearTimeout(handshakeTimer);
          handshakeTimer = null;
          connectionError = /token/i.test(String(data.error)) ? 'Pairing token rejected. Enter the token used by the installed proxy, or copy this token and rerun scripts/install-user-service.sh.' : String(data.error || 'Handshake failed.');
          killConnection();
          return;
        }
        if (data.type === 'handshake_ack' && data.server === 'dagger-mcp-proxy') {
          if (handshakeTimer) clearTimeout(handshakeTimer);
          handshakeTimer = null;
          connectionState = 'connected';
          settleHandshake({ success: true });
          toolAccess = data.access === 'read' || data.access === 'write' ? data.access : 'off';
          mirrorController.setConfigured(true);
          publishMcpState();
          mirrorController.onConnected();
          if (chrome.storage?.local) {
            void chrome.storage.local.set({ [PROXY_CONFIG_KEY]: { url: mcpUrl, token: reconnectToken } })
              .catch((error) => {
                connectionError = `Could not save proxy connection: ${error instanceof Error ? error.message : String(error)}`;
                publishMcpState();
              });
          }
          console.log("[MCP Bridge] Handshake successful");
          return;
        }

        if (connectionState !== 'connected') return;

        if (data.type === 'heartbeat') {
          socket.send(JSON.stringify({ type: 'heartbeat_ack' }));
          return;
        }
        if (data.type === 'mirror_check') {
          void mirrorController.schedule();
          return;
        }
        if (data.type === 'mirror_response' && typeof data.id === 'string') {
          const pending = mirrorPending.get(data.id);
          if (pending) {
            clearTimeout(pending.timeout);
            mirrorPending.delete(data.id);
            if (typeof data.error === 'string') pending.reject(new Error(data.error));
            else pending.resolve(data.payload);
          }
          return;
        }

        if (data.type === 'request' && typeof data.id === 'string' && typeof data.tool === 'string' && data.args && typeof data.args === 'object' && !Array.isArray(data.args)) {
          const { id, tool, args } = data;
          try {
            if (toolAccess === 'off' || (toolAccess === 'read' && !['search_bookmarks', 'list_bookmarks', 'list_tags', 'list_trash'].includes(tool))) throw new Error('AI tool access is disabled for this connection.');
            const payload = await executeMcpTool(tool, args);
            if (ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'response', id, payload }));
          } catch (e) {
            if (ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'response', id, error: e instanceof Error ? e.message : 'Unknown error' }));
          }
        }
      } catch (err) {
        console.error("[MCP Bridge] Error processing message", err);
      }
    };

    socket.onclose = (event) => {
      if (ws !== socket) return;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      if (connectionState !== 'disconnected') {
        console.log("[MCP Bridge] Disconnected from proxy server");
        connectionState = 'disconnected';
        connectionError = connectionError || (event.reason === 'Extension already connected' ? 'Another Dagger extension is connected. Disconnect it before pairing this profile.' : event.reason || 'The proxy closed the connection.');
        settleHandshake({ success: false, error: connectionError });
        rejectMirrorPending(connectionError);
        mirrorController.onDisconnected(connectionError);
        publishMcpState();
        ws = null;
      }
    };

    socket.onerror = (err) => {
      if (ws !== socket) return;
      console.error("[MCP Bridge] WebSocket error", err);
      connectionError = `Could not reach ${socketUrl}. Check the service and port, and allow access to local apps if your browser prompts.`;
    };
  } catch (err) {
    connectionError = err instanceof Error ? err.message : 'Error creating WebSocket';
    killConnection();
    return { success: false, error: connectionError };
  }
  return handshake;
}

function reconnectFromStorage(): void {
  if (!chrome.storage?.local) return;
  const revision = manualConnectionRevision;
  void chrome.storage.local.get(PROXY_CONFIG_KEY).then((stored) => {
    if (revision !== manualConnectionRevision || connectionState !== 'disconnected') return;
    const config = stored[PROXY_CONFIG_KEY] as { url?: unknown; token?: unknown } | undefined;
    mirrorController.setConfigured(Boolean(config?.url && config?.token));
    if (config?.url && config?.token && connectionState === 'disconnected') connectWebSocket(config.url, config.token);
  }).catch((error) => console.error('Could not load proxy connection:', error));
}

if (chrome.storage?.local) {
  if (chrome.storage.local.setAccessLevel) {
    void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
  reconnectFromStorage();
}

if (chrome.alarms) {
  void chrome.alarms.create('dagger-proxy-reconnect', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'dagger-proxy-reconnect' || connectionState !== 'disconnected') return;
    reconnectFromStorage();
  });
}
chrome.runtime.onStartup?.addListener(() => {
  reconnectFromStorage();
  if (chrome.alarms) void chrome.alarms.create('dagger-proxy-reconnect', { periodInMinutes: 1 });
});

const getBookmarksWithResolvedTags = async (bookmarks: Bookmark[]) => {
  if (bookmarks.length === 0) return [];
  const allTags = await db.tags.toArray();
  const tagMap = new Map(allTags.map(tag => [tag.id, tag.name]));

  return bookmarks.map(bookmark => ({
    ...bookmark,
    tags: bookmark.tagIds.map(tagId => tagMap.get(tagId)).filter(Boolean) as string[],
  }));
};

async function resolveTagIds(tagNames: string[]): Promise<string[]> {
  const tags = await db.tags.toArray();
  const byName = new Map(tags.map(tag => [tag.name.toLocaleLowerCase(), tag.id]));
  const ids = new Set<string>();
  for (const rawName of tagNames) {
    const name = rawName.trim();
    if (!name) continue;
    const key = name.toLocaleLowerCase();
    let id = byName.get(key);
    if (!id) {
      id = await addTag({ name });
      byName.set(key, id);
    }
    ids.add(id);
  }
  return [...ids];
}

export async function executeMcpTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
  if (toolName === 'search_bookmarks') {
    const { query, read, tagNames, limit = 10 } = args as { query?: string, read?: boolean, tagNames?: string[], limit?: number };
    let filteredBookmarks: Bookmark[] = await db.bookmarks.orderBy('createdAt').reverse().toArray();

    if (query) {
      const lowerCaseQuery = query.toLowerCase();
      filteredBookmarks = filteredBookmarks.filter(b =>
        (typeof b.title === 'string' && b.title.toLowerCase().includes(lowerCaseQuery)) ||
        (typeof b.url === 'string' && b.url.toLowerCase().includes(lowerCaseQuery)) ||
        (typeof b.description === 'string' && b.description.toLowerCase().includes(lowerCaseQuery))
      );
    }

    if (read !== undefined) {
      filteredBookmarks = filteredBookmarks.filter(b => Boolean(b.read) === read);
    }

    if (tagNames && tagNames.length > 0) {
      const tagsToFilter = await db.tags.toArray();
      const names = new Set(tagNames.map(name => name.toLocaleLowerCase()));
      const tagIdsToFilter = new Set(
        tagsToFilter
          .filter(t => names.has(t.name.toLocaleLowerCase()))
          .map(t => t.id)
      );
      filteredBookmarks = filteredBookmarks.filter(b =>
        b.tagIds.some(tagId => tagIdsToFilter.has(tagId))
      );
    }

    filteredBookmarks = filteredBookmarks.slice(0, limit);
    return await getBookmarksWithResolvedTags(filteredBookmarks);
  }

  if (toolName === 'list_bookmarks') {
    const { limit = 10, offset = 0, read, tagNames } = args as { limit?: number, offset?: number, read?: boolean, tagNames?: string[] };
    let collection = db.bookmarks.orderBy('createdAt').reverse();

    if (read !== undefined) {
      collection = collection.filter(b => Boolean(b.read) === read);
    }

    if (tagNames && tagNames.length > 0) {
      const tagsToFilter = await db.tags.toArray();
      const names = new Set(tagNames.map(name => name.toLocaleLowerCase()));
      const tagIdsToFilter = new Set(
        tagsToFilter
          .filter(t => names.has(t.name.toLocaleLowerCase()))
          .map(t => t.id)
      );
      collection = collection.filter(b =>
        b.tagIds.some(tagId => tagIdsToFilter.has(tagId))
      );
    }

    const bookmarks = await collection.offset(offset).limit(limit).toArray();
    return await getBookmarksWithResolvedTags(bookmarks);
  }

  if (toolName === 'add_bookmark') {
    const { url, title, description, tagNames, read = false } = args as { url: string, title?: string, description?: string, tagNames?: string[], read?: boolean };
    if (!isWebUrl(url)) throw new Error('Bookmark URL must use HTTP or HTTPS');
    const bookmarkId = await libraryWrite(async () => {
      const resolvedTagIds = await resolveTagIds(tagNames ?? []);
      return addBookmark({
        url,
        title: title?.trim() || url,
        description,
        tagIds: resolvedTagIds,
        read,
      });
    });
    const newBookmark = await db.bookmarks.get(bookmarkId);
    return (await getBookmarksWithResolvedTags(newBookmark ? [newBookmark] : []))[0];
  }

  if (toolName === 'delete_bookmark') {
    const { id } = args as { id: string };
    const existing = await db.bookmarks.get(id);
    if (!existing) throw new Error(`Bookmark with id '${id}' not found`);
    const trashedId = await deleteBookmark(id);
    return { success: true, deletedId: id, trashedId };
  }

  if (toolName === 'list_trash') {
    const { limit = 20, offset = 0 } = args as { limit?: number, offset?: number };
    return db.trash.orderBy('deletedAt').reverse().offset(offset).limit(limit).toArray();
  }

  if (toolName === 'restore_trash_item') {
    const { id } = args as { id: string };
    await restoreTrashEntry(id);
    return { success: true, restoredTrashId: id };
  }

  if (toolName === 'update_bookmark') {
    const { id, title, description, url, read, pinned, tagNames, expectedUpdatedAt } = args as { id: string, expectedUpdatedAt?: number, title?: string, description?: string, url?: string, read?: boolean, pinned?: boolean, tagNames?: string[] };
    const existing = await db.bookmarks.get(id);
    if (!existing) throw new Error(`Bookmark with id '${id}' not found`);

    const updates: Record<string, unknown> = {};
    if (title !== undefined) updates.title = title;
    if (description !== undefined) updates.description = description;
    if (url !== undefined) {
      if (!isWebUrl(url)) throw new Error('Bookmark URL must use HTTP or HTTPS');
      updates.url = url;
    }
    if (read !== undefined) updates.read = read;
    if (pinned !== undefined) updates.pinned = pinned;

    await libraryWrite(async () => {
      if (tagNames !== undefined) updates.tagIds = await resolveTagIds(tagNames);
      await updateBookmark(id, updates, expectedUpdatedAt ?? existing.updatedAt);
    });
    const updated = await db.bookmarks.get(id);
    return (await getBookmarksWithResolvedTags(updated ? [updated] : []))[0];
  }

  if (toolName === 'list_tags') {
    return await db.tags.toArray();
  }

  throw new Error(`Unknown tool: ${toolName}`);
}
