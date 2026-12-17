import { useState } from "react";
import { DatabaseBackup, RefreshCw } from "lucide-react";
import { useMirrorStatus } from "./useMirrorStatus";

async function send(type: string, payload?: Record<string, unknown>): Promise<unknown> {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) throw new Error("Disk mirroring requires the installed extension.");
  const result = await chrome.runtime.sendMessage({ type, payload }) as { success?: boolean; error?: string; result?: unknown };
  if (result?.success !== true) throw new Error(result?.error || "The extension worker did not confirm the disk mirror action. Reload Dagger and retry.");
  return result?.result;
}

export function DiskMirrorPanel() {
  const mirror = useMirrorStatus();
  const [destinationOverride, setDestinationOverride] = useState<string | null>(null);
  const [intervalOverride, setIntervalOverride] = useState<number | null>(null);
  const destination = destinationOverride ?? mirror.path ?? "";
  const intervalMinutes = intervalOverride ?? mirror.intervalMinutes ?? 60;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const act = async (operation: () => Promise<unknown>, success: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await operation();
      setMessage(typeof result === "string" && result ? `${success} Browser archive: ${result}` : success);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Disk mirror action failed.");
    } finally { setBusy(false); }
  };

  const resolveBrowser = () => {
    if (!window.confirm("Replace the disk mirror with the current browser copy? The previous disk snapshot will be kept beside it.")) return;
    void act(() => send("MIRROR_USE_BROWSER"), "Disk mirror replaced with browser data.");
  };
  const resolveDisk = () => {
    if (!window.confirm("Restore the disk copy into this browser? Current browser data will first be archived beside the disk mirror.")) return;
    void act(() => send("MIRROR_USE_DISK"), "Browser restored from disk.");
  };
  const recoverPrevious = () => {
    if (!window.confirm("Recover the previous verified disk snapshot? The current file, if present, will be archived beside it first.")) return;
    void act(() => send("MIRROR_RECOVER_PREVIOUS"), "Previous disk snapshot recovered. Check whether browser and disk now match.");
  };

  const label = mirror.state === "healthy" ? "In sync" : mirror.state === "checking" ? "Checking…" :
    mirror.state === "conflict" ? "Mismatch" : mirror.state === "error" ? "Error" :
      mirror.state === "empty" ? "No snapshot yet" : "Disconnected";

  return (
    <div className="card space-y-4 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-text-primary"><DatabaseBackup size={16} className="text-accent-text" /> Disk mirror</h3>
          <p className="mt-1 text-[11.5px] leading-relaxed text-text-secondary">The local proxy writes verified snapshots up to 50 MiB. Daily recovery files are kept beside the mirror. The proxy must stay connected for automatic protection.</p>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-1 text-[11px] font-medium ${mirror.state === "healthy" ? "bg-green-900/40 text-green-300" : "bg-amber-900/30 text-amber-200"}`}>{label}</span>
      </div>

      {mirror.state === "empty" && <p role="status" className="text-sm text-text-secondary">Connected. Save your first bookmark to create the disk mirror.</p>}
      {mirror.error && <p role="alert" className="rounded-lg border border-amber-700/50 bg-amber-950/25 p-2.5 text-[11.5px] text-amber-200">{mirror.error}</p>}

      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <div>
          <label htmlFor="mirror-destination" className="field-label">Destination on the proxy computer</label>
          <input id="mirror-destination" className="field-input !text-[12px]" value={destination} onChange={(event) => setDestinationOverride(event.target.value)}
            placeholder="/home/you/Documents/dagger-bookmarks.json" disabled={busy || mirror.state === "disconnected"} />
          <p className="field-hint">Uses Documents by default. Enter an absolute .json path to change it.</p>
        </div>
        <div>
          <label htmlFor="mirror-interval" className="field-label">Verification</label>
          <select id="mirror-interval" className="field-input !text-[12px]" value={intervalMinutes} onChange={(event) => setIntervalOverride(Number(event.target.value))}
            disabled={busy || mirror.state === "disconnected"}>
            <option value={0}>On changes</option>
            <option value={60}>Hourly</option>
            <option value={1440}>Daily</option>
          </select>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="soft-btn settings-btn" disabled={busy || mirror.state === "disconnected" || !destination.trim()}
          onClick={() => void act(async () => {
            await send("MIRROR_CONFIGURE", { path: destination.trim(), intervalMinutes });
            setDestinationOverride(null);
            setIntervalOverride(null);
          }, "Disk mirror settings saved.")}>Save settings</button>
        <button type="button" className="soft-btn settings-btn" disabled={busy || mirror.state === "disconnected"}
          onClick={() => void act(() => send("MIRROR_FLUSH"), "Verification complete.")}><RefreshCw size={13} /> Verify now</button>
        {mirror.state === "conflict" && <>
          <button type="button" className="soft-btn settings-btn" disabled={busy} onClick={resolveBrowser}>Use browser copy</button>
          {mirror.diskChecksum && <button type="button" className="soft-btn settings-btn" disabled={busy} onClick={resolveDisk}>Use disk copy</button>}
        </>}
        {((mirror.state === "error" && mirror.error && /checksum|invalid|unsupported|read/i.test(mirror.error)) ||
          (mirror.state === "conflict" && mirror.diskChecksum === null)) &&
          <button type="button" className="soft-btn settings-btn" disabled={busy} onClick={recoverPrevious}>Recover previous disk copy</button>}
      </div>

      <div className="grid gap-1 text-[11px] text-text-muted sm:grid-cols-2">
        <span className="truncate" title={mirror.localChecksum ?? ""}>Browser checksum: {mirror.localChecksum?.slice(0, 16) ?? "—"}</span>
        <span className="truncate" title={mirror.diskChecksum ?? ""}>Disk checksum: {mirror.diskChecksum?.slice(0, 16) ?? "—"}</span>
        <span className="sm:col-span-2">Last disk write: {mirror.lastFlushAt ? new Date(mirror.lastFlushAt).toLocaleString() : "Never"}</span>
      </div>
      {!mirror.configured && <p className="text-[11.5px] text-text-secondary">Connect the proxy in MCP Integration below to start disk mirroring.</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      {message && <p role="status" className="text-[11.5px] text-green-300">{message}</p>}
    </div>
  );
}
