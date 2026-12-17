// Run against the packaged extension with disposable profiles. CHROME_BIN can
// point to Chromium or Chrome for Testing when Chrome disables unpacked flags.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mirrorChecksum } from "../src/durability/snapshot.ts";

const root = await mkdtemp(path.join(tmpdir(), "dagger-restore-drill-"));
const extension = path.resolve("dist");

async function waitFor(operation, label) {
  const deadline = Date.now() + 30_000;
  do {
    const value = await operation();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

async function inBrowser(profile, operation) {
  await rm(path.join(profile, "DevToolsActivePort"), { force: true });
  const child = spawn(process.env.CHROME_BIN || "google-chrome", [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-sync", "--remote-debugging-port=0", "--disable-gpu",
    "--load-extension=" + extension, "--disable-extensions-except=" + extension,
    "--user-data-dir=" + profile, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = "";
  child.stderr.on("data", data => { diagnostic = (diagnostic + data).slice(-3000); });
  const exited = once(child, "exit");
  let socket;
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    const endpoint = await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode) throw new Error("Browser exited: " + diagnostic);
      try {
        const [port, endpoint] = (await readFile(portFile, "utf8")).trim().split("\n");
        if (port && endpoint) return `ws://127.0.0.1:${port}${endpoint}`;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }, "Chrome startup");
    socket = new WebSocket(endpoint);
    await once(socket, "open");
    let nextId = 0;
    const pending = new Map();
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      const receiver = pending.get(message.id);
      if (receiver) {
        pending.delete(message.id);
        if (message.error) receiver.reject(new Error(message.error.message));
        else receiver.resolve(message.result);
      }
    };
    function call(method, params = {}, sessionId) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error("Timeout: " + method)); }, 20_000);
        pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); } });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    }
    const worker = await waitFor(async () => (await call("Target.getTargets")).targetInfos.find(
      target => target.type === "service_worker" && target.url.endsWith("/background.js")), "extension worker");
    const { targetId } = await call("Target.createTarget", { url: new URL("index.html", worker.url).href });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => call(method, params, sessionId);
    async function evaluate(expression) {
      const response = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result.value;
    }
    await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"Settings\"]')"), "dashboard");
    await operation({ evaluate, page, call });
    await call("Browser.close");
  } finally {
    socket?.close();
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await exited;
  }
}

async function settings(browser) {
  await browser.evaluate("document.querySelector('[aria-label=\"Settings\"]').click()");
  await waitFor(() => browser.evaluate("!!document.querySelector('input[type=file]')"), "restore control");
}

async function waitForMirror(browser, operation, label) {
  try {
    await waitFor(operation, label);
  } catch (error) {
    const diagnostics = await browser.evaluate(`Promise.all(["MCP_STATUS", "MIRROR_STATUS"].map(type => chrome.runtime.sendMessage({ type })))`);
    throw new Error(error.message + " " + JSON.stringify(diagnostics), { cause: error });
  }
}

async function clickButton(browser, label) {
  await browser.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent.trim() === ${JSON.stringify(label)});
    if (!button || button.disabled) throw new Error("Button unavailable: " + ${JSON.stringify(label)});
    button.click();
  })()`);
}

async function enterInput(browser, id, value) {
  await browser.evaluate(`(() => { const input = document.getElementById(${JSON.stringify(id)}); input.focus(); input.select(); })()`);
  await browser.page("Input.insertText", { text: value });
}

async function restore(browser, file) {
  const { root: document } = await browser.page("DOM.getDocument");
  const { nodeId } = await browser.page("DOM.querySelector", { nodeId: document.nodeId, selector: "input[type=file]" });
  await browser.page("DOM.setFileInputFiles", { files: [file], nodeId });
  await waitFor(() => browser.evaluate("document.body.innerText.includes('Import complete.')"), "restore completion");
}

async function exportFile(browser, directory) {
  await mkdir(directory);
  await browser.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
  await browser.evaluate("Array.from(document.querySelectorAll('button')).find(button => button.textContent.includes('Download full backup')).click()");
  const name = await waitFor(async () => (await readdir(directory)).find(name => name.endsWith(".json")), "completed backup download");
  return path.join(directory, name);
}

let proxy;
try {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const configHome = path.join(root, "config");
  const mirrorPath = path.join(root, "mirror.json");
  await mkdir(path.join(configHome, "dagger"), { recursive: true });
  await writeFile(path.join(configHome, "dagger", "mirror-config.json"), JSON.stringify({ path: mirrorPath, intervalMinutes: 0 }));
  const token = randomUUID();
  proxy = spawn(process.execPath, ["--import", "tsx", "mcp-server/server.ts", "--daemon"], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome, DAGGER_TOKEN: token, DAGGER_PORT: String(port), DAGGER_MCP_TOKEN: "", DAGGER_MCP_ACCESS: "off" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  proxy.stderr.on("data", data => { log = (log + data).slice(-2000); });
  await waitFor(() => {
    if (proxy.exitCode !== null) throw new Error(log);
    return log.includes("WebSocket server listening");
  }, "isolated mirror process");
  const count = Number(process.env.DAGGER_DRILL_BOOKMARKS || 100);
  const bookmark = { url: "https://example.invalid/repeated", title: "Repeated", tagIds: ["folder"],
    createdAt: 1000, updatedAt: 1000, description: "Keep my notes", pinned: true, read: false };
  const data = {
    bookmarks: Array.from({ length: count }, (_, i) => ({ ...bookmark, id: "b" + i, pinned: i === 0, title: i === 0 ? "Unique drill match" : "Item " + i })),
    tags: [{ id: "folder", name: "Folder", createdAt: 1, browserFolder: { key: "f", parent: "", index: 0 } },
      { id: "empty", name: "Empty", createdAt: 2, browserFolder: { key: "g", parent: "f", index: 0 } }],
    trash: [{ id: "trash", kind: "bookmark", deletedAt: 3, bookmark: { ...bookmark, id: "deleted" } }],
  };
  const fixture = path.join(root, "fixture.json");
  const checksum = await mirrorChecksum(data);
  await writeFile(fixture, JSON.stringify({ format: "dagger-backup", version: 2, checksum, data }));
  const primary = path.join(root, "primary");
  let exported;
  let editedChecksum;
  await inBrowser(primary, async browser => {
    const emptyLibrary = () => browser.evaluate("document.body.innerText.includes('Save your first page to get started')");
    await waitFor(emptyLibrary, "empty library");
    await clickButton(browser, "Unread");
    await waitFor(emptyLibrary, "empty library with an active filter");
    await clickButton(browser, "All");
    await settings(browser);
    for (const width of [450, 900]) {
      await browser.page("Emulation.setDeviceMetricsOverride", { width, height: 700, deviceScaleFactor: 1, mobile: false });
      const layout = await browser.evaluate(`(() => {
        const data = document.querySelector('section[aria-labelledby="settings-data-heading"]');
        const rect = data.getBoundingClientRect();
        const actions = [...data.querySelectorAll(".settings-btn")].filter(button => !button.closest("details:not([open])"));
        return {
          backupButtons: [...document.querySelectorAll("button")].filter(button => button.textContent.trim() === "Download full backup").length,
          actions: actions.map(button => {
            const box = button.getBoundingClientRect();
            return { height: box.height, fits: box.left >= rect.left && box.right <= rect.right };
          }),
        };
      })()`);
      assert.equal(layout.backupButtons, 1);
      assert.equal(layout.actions.length, 5);
      assert.equal(new Set(layout.actions.map(action => action.height)).size, 1);
      assert.ok(layout.actions.every(action => action.height >= 42 && action.fits), `Settings buttons fit at ${width}px`);
    }
    await browser.page("Emulation.clearDeviceMetricsOverride");
    await browser.page("ServiceWorker.enable");
    await browser.page("ServiceWorker.stopAllWorkers");
    await enterInput(browser, "proxy-url", `ws://localhost:${port}`);
    await enterInput(browser, "proxy-token", randomUUID());
    await clickButton(browser, "Connect");
    await waitFor(() => browser.evaluate("document.body.innerText.includes('Pairing token rejected')"), "rejected pairing feedback");
    await enterInput(browser, "proxy-token", token);
    await clickButton(browser, "Connect");
    const connected = () => browser.evaluate(`document.querySelector('[aria-label="Proxy connection"] strong')?.textContent === "Connected"`);
    await waitFor(connected, "Connect button handshake confirmation");
    await waitFor(() => browser.evaluate("document.body.innerText.includes('No snapshot yet')"), "empty mirror status");
    await clickButton(browser, "Verify now");
    await waitFor(() => browser.evaluate("document.body.innerText.includes('Verification complete.')"), "empty mirror verification");
    await clickButton(browser, "Disconnect");
    await waitFor(() => browser.evaluate(`document.querySelector('[aria-label="Proxy connection"] strong')?.textContent === "Disconnected"`), "manual disconnect");
    await clickButton(browser, "Connect");
    await waitFor(connected, "reconnection from Settings");
    await restore(browser, fixture);
    const diskMatches = async expected => {
      try { return JSON.parse(await readFile(mirrorPath, "utf8")).checksum === expected; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    };
    await waitFor(() => diskMatches(checksum), "first verified disk snapshot");
    await browser.evaluate(`document.querySelector('[aria-label="Bookmarks"]').click()`);
    const unpin = "document.querySelector('[aria-label=\"Unpin Unique drill match\"]')";
    await waitFor(() => browser.evaluate(`!!${unpin}`), "bookmark to edit");
    await browser.page("ServiceWorker.stopAllWorkers");
    const editStart = performance.now();
    await browser.evaluate(`${unpin}.click()`);
    await waitFor(() => browser.evaluate(`!${unpin}`), "committed edit");
    await settings(browser);
    exported = await exportFile(browser, path.join(root, "first-export"));
    const edited = JSON.parse(await readFile(exported, "utf8"));
    const changed = edited.data.bookmarks.find(row => row.id === "b0");
    assert.equal(changed.pinned, false);
    const expected = structuredClone(data);
    Object.assign(expected.bookmarks[0], { pinned: false, updatedAt: changed.updatedAt });
    editedChecksum = await mirrorChecksum(expected);
    assert.equal(edited.checksum, editedChecksum);
    await waitForMirror(browser, () => diskMatches(editedChecksum), "mirror flush following worker termination");
    console.log(`Edit, export, and verified disk flush across worker restart: ${Math.round(performance.now() - editStart)} ms.`);
  });
  await inBrowser(primary, async browser => {
    const start = performance.now();
    await browser.evaluate(`(() => {
      const field = document.querySelector('[aria-label="Search bookmarks"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Unique drill match');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(() => browser.evaluate("!!document.querySelector('[aria-label=\"Open Unique drill match\"]') && !document.querySelector('[aria-label^=\"Open Item \"]')"), "unique search result");
    console.log(`Search across ${count} records after restart: ${Math.round(performance.now() - start)} ms including debounce and result polling.`);
  });
  await inBrowser(path.join(root, "fresh"), async browser => {
    await settings(browser);
    await restore(browser, exported);
    const second = JSON.parse(await readFile(await exportFile(browser, path.join(root, "second-export")), "utf8"));
    assert.equal(second.checksum, editedChecksum);
    assert.equal(await mirrorChecksum(second.data), editedChecksum);
  });
  console.log("Fresh-profile restore preserved all fields, IDs, duplicates, folders, and Trash.");
  await inBrowser(path.join(root, "disk-recovery"), async browser => {
    await settings(browser);
    await enterInput(browser, "proxy-url", `ws://127.0.0.1:${port}`);
    await enterInput(browser, "proxy-token", token);
    await clickButton(browser, "Connect");
    await waitForMirror(browser, () => browser.evaluate(`(() => {
      const alert = document.querySelector('[role="alert"]');
      if (alert && /mismatch|differ|rejected|failed/i.test(alert.textContent)) throw new Error(alert.textContent);
      return document.body.innerText.includes('In sync');
    })()`), "automatic recovery from disk");
    const recovered = JSON.parse(await readFile(await exportFile(browser, path.join(root, "disk-export")), "utf8"));
    assert.equal(await mirrorChecksum(recovered.data), editedChecksum);
  });
  console.log("Pairing an empty profile restored the verified disk snapshot.");
} finally {
  if (proxy && proxy.exitCode === null && !proxy.signalCode) {
    const exited = once(proxy, "exit");
    proxy.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
