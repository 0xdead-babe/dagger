import React, { useRef, useState, useEffect } from "react";
import { importBackup, importBrowserBookmarks } from "./importExportData";
import { db } from "../db/client";
import { browserHtml, previewBrowserImport } from "./browserMigration";
import { BACKUP_LIMIT_BYTES } from "../durability/snapshot";
import { downloadFile, downloadBackup, downloadRepairCopy } from "@/recovery/backup";
import { RecoveryCenter } from "@/recovery/RecoveryCenter";
import { useBackupReminder } from "@/recovery/useBackupReminder";
import { Download, Upload, AlertCircle, CheckCircle, Compass, Copy, Check } from "lucide-react";

function getOrCreateMcpToken(): string {
  try {
    let token = localStorage.getItem("mcp-token");
    if (!token) {
      token = crypto.randomUUID();
      localStorage.setItem("mcp-token", token);
    }
    return token;
  } catch {
    return "";
  }
}

function readMcpHistory(): string[] {
  try {
    const history: unknown = JSON.parse(localStorage.getItem("mcp-history") || "[]");
    return Array.isArray(history) ? history.filter((url): url is string => typeof url === "string") : [];
  } catch {
    return [];
  }
}

function ImportExport() {
  const reminder = useBackupReminder();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileMode = useRef<"merge" | "restore">("restore");
  const importInProgress = useRef(false);
  const [pendingBrowserImport, setPendingBrowserImport] = useState<{
    tree: chrome.bookmarks.BookmarkTreeNode[]; source: string; summary: string; skipped: string[];
  } | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [importStatus, setImportStatus] = useState({ message: "", type: "" });
  const [mcpUrl, setMcpUrl] = useState("ws://127.0.0.1:3004");
  const [mcpStatus, setMcpStatus] = useState("disconnected");
  const [mcpError, setMcpError] = useState("");
  const [mcpHistory, setMcpHistory] = useState(readMcpHistory);
  const [mcpToken, setMcpToken] = useState(getOrCreateMcpToken);
  const [copied, setCopied] = useState(false);

  const inExtension = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
  useEffect(() => {
    if (!inExtension) return;
    let active = true;
    let receivedEvent = false;
    type Status = { state: string; error?: string; url?: string };
    function apply(status: Status) {
      setMcpStatus(status.state);
      setMcpError(status.error || "");
      if (status.url) setMcpUrl(status.url);
    }
    const listener = (msg: { type?: string; payload?: Status }) => {
      if (msg?.type === "MCP_STATE_CHANGED" && msg.payload) {
        receivedEvent = true;
        apply(msg.payload);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    void chrome.runtime.sendMessage({ type: "MCP_STATUS" }).then(res => {
      if (active && !receivedEvent && res?.state) apply(res);
    }).catch(() => {
      if (active && !receivedEvent) setMcpError("The extension worker is unavailable. Reload Dagger on the browser’s extensions page.");
    });
    return () => { active = false; chrome.runtime.onMessage.removeListener(listener); };
  }, [inExtension]);

  async function handleConnect() {
    const url = mcpUrl.trim();
    const token = mcpToken.trim();
    if (!url || !token || !inExtension) return;
    setMcpStatus("connecting");
    setMcpError("");
    try {
      const result = await chrome.runtime.sendMessage({ type: "MCP_CONNECT", payload: { url, token } });
      if (result?.success !== true) throw new Error(result?.error || "The extension worker did not confirm pairing. Reload Dagger and retry.");
      setMcpStatus("connected");
      setMcpToken(token);
      const history = [url, ...mcpHistory.filter(previous => previous !== url)].slice(0, 5);
      setMcpHistory(history);
      try {
        localStorage.setItem("mcp-token", token);
        localStorage.setItem("mcp-history", JSON.stringify(history));
      } catch { /* The worker also persists the authenticated connection. */ }
    } catch (error) {
      setMcpStatus("disconnected");
      setMcpError(error instanceof Error ? error.message : "Proxy pairing failed.");
    }
  }

  async function handleDisconnect() {
    if (!inExtension) return;
    try {
      const result = await chrome.runtime.sendMessage({ type: "MCP_DISCONNECT" });
      if (result?.success !== true) throw new Error(result?.error || "The extension worker did not confirm disconnection.");
      setMcpStatus("disconnected");
      setMcpError("");
    } catch (error) { setMcpError(error instanceof Error ? error.message : "Could not disconnect."); }
  }

  const handleRegenerateToken = () => {
    try {
      const newToken = crypto.randomUUID();
      localStorage.setItem('mcp-token', newToken);
      setMcpToken(newToken);
      setMcpError("");
      handleDisconnect();
    } catch {
      setMcpError("Could not save a new pairing token.");
    }
  };

  const handleCopyToken = async () => {
    if (mcpToken) {
      try {
        await navigator.clipboard.writeText(mcpToken);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {
        setMcpError("Could not copy the pairing token.");
      }
    }
  };

  const handleBrowserImport = async () => {
    if (importInProgress.current) return;
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      setImportStatus({ message: "Browser bookmarks API not available (requires extension context).", type: "error" });
      return;
    }

    importInProgress.current = true;
    setIsImporting(true);
    setImportStatus({ message: "Importing browser bookmarks...", type: "info" });

    try {
      if (!await chrome.permissions.request({ permissions: ["bookmarks"] })) throw new Error("Browser bookmark access was declined.");
      const tree = await new Promise<chrome.bookmarks.BookmarkTreeNode[]>((resolve, reject) => {
        chrome.bookmarks.getTree((nodes) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(nodes);
        });
      });
      const source = await navigator.locks.request("dagger:browser-import-source", () => {
        const existing = localStorage.getItem("dagger:browser-import-source");
        if (existing) return existing;
        const id = crypto.randomUUID();
        localStorage.setItem("dagger:browser-import-source", id);
        return id;
      });
      const preview = await previewBrowserImport(tree, source);
      const summary = `${preview.bookmarks.length} bookmarks and ${preview.tags.length} folders ready to import.`;
      setPendingBrowserImport({ tree, source, summary, skipped: [
        ...preview.previouslyImported.map(label => `Already imported: ${label}`),
        ...preview.skipped.map(label => `Unsupported URL: ${label}`),
      ] });
      setImportStatus({ message: "", type: "" });
    } catch (error) {
      setImportStatus({
        message: `Browser import failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        type: "error"
      });
    } finally {
      importInProgress.current = false;
      setIsImporting(false);
    }
  };

  async function confirmBrowserImport() {
    if (!pendingBrowserImport || importInProgress.current) return;
    importInProgress.current = true;
    setIsImporting(true);
    try {
      const { tree, source } = pendingBrowserImport;
      const result = await importBrowserBookmarks(tree, source);
      setImportStatus({ type: "success", message: `Added ${result.bookmarksAdded} bookmarks and ${result.tagsAdded} folders. Skipped ${result.duplicatesSkipped} previously imported nodes and ${result.unsupportedSkipped} unsupported links.` });
      setPendingBrowserImport(null);
    } catch (error) { setImportStatus({ type: "error", message: String(error) }); }
    finally { importInProgress.current = false; setIsImporting(false); }
  }

  async function requestDownload(download: () => Promise<void>, label: string) {
    try {
      await download();
      setImportStatus({ message: `${label} download requested. Check your Downloads folder.`, type: "success" });
    } catch (error) {
      setImportStatus({ message: error instanceof Error ? error.message : "Could not start the download.", type: "error" });
    }
  }

  async function exportBrowserHtml() {
    const html = await db.transaction("r", db.bookmarks, db.tags, async () =>
      browserHtml(await db.bookmarks.toArray(), await db.tags.toArray()));
    downloadFile(new Blob([html], { type: "text/html" }), "dagger-bookmarks.html");
  }

  function chooseBackupFile(mode: "restore" | "merge") {
    fileMode.current = mode;
    fileInputRef.current?.click();
  }

  const handleImportFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (importInProgress.current) return;

    importInProgress.current = true;
    setIsImporting(true);
    setImportStatus({ message: "Importing...", type: "info" });
    try {
      if (file.size > BACKUP_LIMIT_BYTES) throw new Error("Backup file exceeds the 50 MB limit.");
      const { bookmarksAdded, tagsAdded, duplicatesSkipped, unsupportedSkipped } = await importBackup(await file.text(), fileMode.current);
      setImportStatus({
        message: `Import complete. Added ${bookmarksAdded} bookmarks and ${tagsAdded} tags. ${duplicatesSkipped} duplicates and ${unsupportedSkipped} unsupported URLs skipped.`,
        type: "success",
      });
    } catch (error) {
      setImportStatus({
        message: `Import failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        type: "error",
      });
    } finally {
      event.target.value = "";
      importInProgress.current = false;
      setIsImporting(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-2 pb-12 pt-4">
      <section aria-labelledby="settings-data-heading" className="space-y-4">
        <h2 id="settings-data-heading" className="text-[18px] font-semibold text-text-primary">Data</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="card space-y-4 p-4">
            <div>
              <h3 className="text-[13px] font-semibold text-text-primary">Dagger backups</h3>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">Save a JSON copy of your bookmarks, tags, and Trash.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="add-btn settings-btn" disabled={isImporting}
                onClick={() => void requestDownload(downloadBackup, "Full backup")}>
                <Download size={14} aria-hidden="true" /> Download full backup
              </button>
            </div>
            <div className="space-y-2 border-t border-border pt-4">
              <p className="text-xs leading-relaxed text-text-secondary">Restore a backup into an empty library, or merge active bookmarks into this library and skip duplicate URLs.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="soft-btn settings-btn" disabled={isImporting} onClick={() => chooseBackupFile("restore")}>
                  <Upload size={14} aria-hidden="true" /> Restore backup
                </button>
                <button type="button" className="soft-btn settings-btn" disabled={isImporting} onClick={() => chooseBackupFile("merge")}>Merge bookmarks</button>
              </div>
              <input type="file" accept=".json,.previous" ref={fileInputRef} onChange={handleImportFileChange} className="hidden" />
            </div>
            <p className="text-[11.5px] text-text-muted">
              {reminder.lastExportRequestedAt === null ? "No backup download requested yet." : `Last backup download requested ${new Date(reminder.lastExportRequestedAt).toLocaleString()}.`}
            </p>
            <details className="border-t border-border pt-3 text-xs text-text-secondary">
              <summary className="cursor-pointer">Export original records for repair</summary>
              <div className="mt-2 space-y-2">
                <p className="leading-relaxed">Use this if validation or the 50 MiB limit blocks a full backup.</p>
                <button type="button" className="soft-btn settings-btn" disabled={isImporting}
                  onClick={() => void requestDownload(downloadRepairCopy, "Original records")}>Download original records</button>
              </div>
            </details>
          </div>

          <div className="card space-y-4 p-4">
            <div>
              <h3 className="text-[13px] font-semibold text-text-primary">Browser bookmarks</h3>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">Preview and import bookmarks and folders from this browser.</p>
            </div>
            <button type="button" className="soft-btn settings-btn" disabled={isImporting} onClick={handleBrowserImport}>
              <Compass size={14} aria-hidden="true" /> Import from browser
            </button>
            <div className="space-y-2 border-t border-border pt-4">
              <p className="text-xs leading-relaxed text-text-secondary">Export active links and their original browser folders as an HTML file for another browser.</p>
              <button type="button" className="soft-btn settings-btn" disabled={isImporting}
                onClick={() => void requestDownload(exportBrowserHtml, "Browser HTML")}>
                <Download size={14} aria-hidden="true" /> Export browser HTML
              </button>
            </div>
          </div>
        </div>

        {pendingBrowserImport && <div className="card space-y-3 p-4 text-sm" aria-label="Browser import preview">
          <p>{pendingBrowserImport.summary}</p>
          {!!pendingBrowserImport.skipped.length && <details>
            <summary>{pendingBrowserImport.skipped.length} items will be skipped</summary>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{pendingBrowserImport.skipped.join("\n")}</pre>
          </details>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="add-btn settings-btn" disabled={isImporting} onClick={confirmBrowserImport}>Confirm import</button>
            <button type="button" className="soft-btn settings-btn" disabled={isImporting} onClick={() => setPendingBrowserImport(null)}>Cancel</button>
          </div>
        </div>}
        {importStatus.message && (
          <div role={importStatus.type === "error" ? "alert" : "status"} className="card flex w-full items-center gap-3 p-4 text-xs">
            {importStatus.type === "success" && <CheckCircle className="h-5 w-5 text-green-400" />}
            {importStatus.type === "error" && <AlertCircle className="h-5 w-5 text-red-400" />}
            <span
              className={
                importStatus.type === "error"
                  ? "text-red-400 font-medium"
                  : "text-[#EFE7DA]"
              }
            >
              {importStatus.message}
            </span>
          </div>
        )}
      </section>

      <RecoveryCenter />

      <section aria-labelledby="settings-integrations-heading" className="space-y-4">
        <h2 id="settings-integrations-heading" className="text-[18px] font-semibold text-text-primary">Integrations</h2>
        <div className="card p-4">
          <h3 className="text-[13px] font-semibold text-text-primary">MCP Integration</h3>
          <p className="mt-1 mb-4 max-w-2xl text-xs leading-relaxed text-text-secondary">
            Connect for automatic disk backups. AI access is disabled by default and requires a separate client credential and access grant on the proxy.
          </p>

          <div className="rounded-[9px] border border-border bg-surface p-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[12rem] flex-1">
                <label htmlFor="proxy-url" className="block text-[10px] font-semibold tracking-[0.07em] uppercase text-[#6E6455] mb-1.5">Proxy URL</label>
                <input
                  type="text"
                  id="proxy-url"
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  disabled={mcpStatus === 'connected' || mcpStatus === 'connecting'}
                  className="field-input font-mono disabled:opacity-50"
                  placeholder="ws://127.0.0.1:3004"
                />
              </div>

              {mcpStatus === 'connected' ? (
                <button
                  onClick={handleDisconnect}
                  className="soft-btn settings-btn"
                >
                  Disconnect
                </button>
              ) : (
                <button
                  onClick={handleConnect}
                  disabled={!inExtension || mcpStatus === 'connecting' || !mcpUrl.trim() || !mcpToken.trim()}
                  className="add-btn settings-btn"
                >
                  {mcpStatus === 'connecting' ? 'Connecting...' : 'Connect'}
                </button>
              )}
            </div>

            <div className="mb-4 mt-4 flex flex-wrap items-end gap-3">
              <div className="min-w-[12rem] flex-1">
                <label htmlFor="proxy-token" className="block text-[10px] font-semibold tracking-[0.07em] uppercase text-[#6E6455] mb-1.5">Pairing token</label>
                <div className="flex items-center gap-2">
                  <input id="proxy-token" type="password" autoComplete="off" spellCheck={false}
                    className="min-w-0 flex-1 field-input" value={mcpToken} onChange={event => setMcpToken(event.target.value)}
                    disabled={mcpStatus !== "disconnected"} />
                  <button onClick={handleCopyToken} aria-label={copied ? "Token copied" : "Copy pairing token"} title={copied ? "Copied!" : "Copy pairing token"} className="soft-btn settings-btn size-[42px] shrink-0 !p-0">
                    {copied ? <Check size={13} className="text-green-500" /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
              <button onClick={handleRegenerateToken} disabled={mcpStatus === "connecting"} className="soft-btn settings-btn">
                Regenerate
              </button>
            </div>

            <div className="text-[11px] text-[#6E6455] leading-[1.6] mb-4">
              Enter the token used by your installed service, or copy this token and rerun <code>scripts/install-user-service.sh</code> to pair the service with this profile.
            </div>

            {!inExtension && <p role="status" className="text-sm">Open Settings from the installed Dagger extension to connect to the disk mirror.</p>}
            {mcpError && (
              <div role="alert" className="mt-3 text-[12px] text-red-400 flex items-center gap-1.5">
                <AlertCircle size={14} className="shrink-0" /> {mcpError}
              </div>
            )}

            <div className="h-px bg-[#241F19] my-4"></div>

            <div className="flex items-center gap-2 text-[12px] text-[#9C9184]">
              {mcpStatus === 'connected' ? (
                <div className="w-2 h-2 rounded-full bg-[#8FA876] shadow-[0_0_0_3px_rgba(143,168,118,0.18)] shrink-0"></div>
              ) : mcpStatus === 'connecting' ? (
                <div className="w-2 h-2 rounded-full bg-[#D9A441] shadow-[0_0_0_3px_rgba(217,164,65,0.18)] shrink-0 animate-pulse"></div>
              ) : (
                <div className="w-2 h-2 rounded-full bg-[#544C40] shrink-0"></div>
              )}
              <span role="status" aria-label="Proxy connection">Status: <strong className={mcpStatus === 'connected' ? 'text-[#EFE7DA]' : mcpStatus === 'connecting' ? 'text-[#D9A441]' : 'text-[#9C9184] font-normal'}>{mcpStatus === 'connected' ? 'Connected' : mcpStatus === 'connecting' ? 'Connecting...' : 'Disconnected'}</strong></span>
            </div>
          </div>

          {mcpHistory.length > 0 && mcpStatus === 'disconnected' && (
            <div className="mt-5">
              <div className="text-[10px] font-semibold tracking-[0.07em] uppercase text-[#6E6455] mb-2.5">Previous connections</div>
              <div className="flex flex-wrap gap-2">
                {mcpHistory.map((url, i) => (
                  <div key={i} className="flex items-center gap-2 bg-[#201B14] border border-[#322B22] rounded-[7px] px-2.5 py-1.5 text-[11.5px] text-[#9C9184] font-mono group">
                    <button onClick={() => setMcpUrl(url)} className="hover:text-text-primary transition-colors text-left">{url}</button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        const newHist = mcpHistory.filter((_, idx) => idx !== i);
                        setMcpHistory(newHist);
                        localStorage.setItem('mcp-history', JSON.stringify(newHist));
                      }}
                      className="text-[#6E6455] hover:text-red-400 font-sans opacity-0 group-hover:opacity-100 transition-opacity ml-1"
                      title="Remove"
                    >
                      &#10005;
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export default ImportExport;
