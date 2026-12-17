# Dagger - Advanced Bookmark & Resource Manager

Dagger is a modern, high-performance bookmark and resource manager built as a Browser Extension. It utilizes a true dark glassmorphism aesthetic and is engineered with cutting-edge web technologies including React 19, Vite, and Dexie.js for lightning-fast IndexedDB storage. 

It uniquely features a robust background-synced architecture and native **Model Context Protocol (MCP)** integration, allowing AI assistants to query and manage your bookmarks securely through a local proxy.

## 🚀 Key Features

- **Full-Page Dashboard**: A spacious and powerful view to manage bookmarks, tags, and settings.
- **True Dark Glassmorphism UI**: A visually stunning aesthetic with beautiful gradients, custom scrollbars, and modern typography.
- **Fast Full-Text Search**: Instantly find what you need using robust client-side web worker search with full substring matching.
- **Command Palette**: Quick-open spotlight search (`Ctrl/Cmd+Shift+K`) for lightning-fast navigation.
- **Analytics Dashboard**: Comprehensive visual overview with activity timelines, top domains, and tag distributions.
- **Reading Queue**: Manage your reading list with unread badges, pinning capabilities, and advanced sorting/filtering.
- **Tag Management**: Color-coded tagging system with bulk filtering capabilities.
- **Smart Validation**: Opt-in page title lookup via background service workers and intelligent duplicate URL detection.
- **Import / Export**: Easily backup and transfer your bookmarks via full JSON backups or browser-compatible HTML.
- **Recovery Center**: Restore deleted bookmarks and tags, inspect data health, and export a backup from Settings.
- **Disk Mirror**: The local proxy writes atomic, checksummed JSON snapshots of bookmarks, tags, and Trash after changes and checks them periodically.
- **Backup Reminder**: When disk mirroring is not configured, a dismissible reminder prompts for manual JSON exports. Mirror failures and conflicts get their own alert.
- **Global Keyboard Shortcuts**:
  - `Alt/Opt + Shift + D`: Open Extension Dashboard (from browser)
  - `Alt + Shift + S`: Quick Save Current Page (from browser)
  - `Alt + Shift + A`: Save All Open Tabs (from browser)
  - `Cmd/Ctrl + Shift + K`: Open Command Palette / Quick Open (in app)
  - `/`: Focus Search (in app)
  - `Esc`: Close Modals / Clear Search (in app)
  - `?`: Open Shortcuts Help Menu (in app)
- **MCP Integration**: Expose your bookmarks to Claude or Cursor via a secure WebSocket proxy with full CRUD capabilities.

---

## Recovery and data health

Open **Settings → Recovery center** to restore items from Trash or run a local data health scan. Open **Settings → Data → Dagger backups** to download or restore a JSON backup. Deleting a bookmark or tag moves it to Trash. Restoring a tag also restores its links to bookmarks. Trash is kept until you explicitly delete its items or empty it.

The health scan checks duplicate and unsafe URLs, duplicate tag names, and tag references that cannot be restored from Trash. It makes no network requests. You can review problem bookmarks before editing or moving them to Trash; removing orphan tag references requires confirmation.

The manual backup reminder tracks when an export was **requested**, not whether the browser saved the file. Check your Downloads folder. Full JSON backups include bookmarks, tags, Trash, original IDs, and a checksum. Restore into an empty library for an exact copy. **Merge bookmarks** imports active records and skips duplicate URLs. Legacy version 1 exports remain readable. The maximum full backup and restore file size is 50 MiB. The disk mirror includes Trash and can be imported into an empty library with **Restore backup** if the browser profile is lost.

### Durable disk mirror

Connect the extension to the local proxy in **Settings → MCP Integration**. The proxy writes `~/Documents/dagger-bookmarks.json` by default once the library has data. **Settings → Recovery center → Disk mirror** shows the actual path, checksums, last disk write, and status. Change the destination to an absolute `.json` path if needed; its parent directory must exist and be writable. Choose on-change only, hourly, or daily verification. Committed library writes record their intent in IndexedDB. The worker coalesces notifications for 250 ms; the interval also checks for missed changes. The proxy must be running and connected for a flush to reach disk. If the browser is closed or the proxy is offline, it catches up on reconnection.

The proxy writes a temporary file, flushes it, then atomically renames it over the current mirror. It retains the prior version as `dagger-bookmarks.json.previous` and the first replaced version each UTC day as `dagger-bookmarks.json.day-YYYY-MM-DD.json`. Daily checkpoints remain until you remove them. Restore one through **Restore backup**. Automatic replacement of an existing file requires the transaction journal to explain the entire difference from its verified checksum. A SHA-256 checksum is verified on both sides. If IndexedDB is wholly empty and there are no pending local changes, the extension restores the verified disk copy automatically. If a partial library differs, an empty browser library has pending changes, or a previously synced disk file disappears, it stops for review in Recovery center. Restoring the disk copy first archives the current browser data beside the mirror. Replacing the disk copy retains its previous version. A corrupt disk file is never silently overwritten; Recovery center can restore the verified previous version and archives the damaged file first.

The disk mirror is a second local copy, not protection from device or disk failure. Keep an additional copy elsewhere for that case. If the entire browser profile is lost, the pairing token is lost too; re-pair the proxy or import the mirror JSON into an empty library. Do not edit the mirror file by hand; checksum verification will detect changes.

---

## 🛠 Tech Stack

- **Framework**: React 19 + TypeScript
- **Bundler**: Vite (Multi-entry config for frontend & background workers)
- **Styling**: Tailwind CSS v4 (Glassmorphism + Animations)
- **Database**: Dexie.js (IndexedDB wrapper)
- **Icons**: Lucide React
- **Validation**: Zod + React Hook Form
- **MCP Protocol**: `@modelcontextprotocol/sdk`

---

## 📦 How to Build & Install

### 1. Prerequisites
- Node.js 22.13 or newer
- NPM or PNPM

### 2. Development Mode
To run the app as a standard web application for UI development:
```bash
npm install
npm run dev
```
Load the packaged extension to use browser migration, keyboard capture, and on-demand page title lookup.

### 3. Build the Extension
To generate the production-ready extension bundle:
```bash
npm run build
```
This will compile the React app and background scripts into the `dist` directory.

### 4. Install as a Browser Extension
1. Open Google Chrome (or any Chromium-based browser like Brave or Edge).
2. Navigate to `chrome://extensions/`.
3. Enable **Developer mode** in the top right corner.
4. Click **Load unpacked**.
5. Select the `dist` folder generated from the build step.
6. **Done!** You can now use the global shortcuts or pin the extension for easy access.

---

## 🤖 MCP Configuration (AI Assistant Integration)

Dagger comes with a built-in **Model Context Protocol (MCP)** Server that acts as a secure bridge between your local IndexedDB bookmarks and AI desktop apps (like Claude Desktop or Cursor).

### Start the proxy manually
Copy the pairing token from **Settings → MCP Integration**. In the root directory of the project, run:
```bash
DAGGER_TOKEN="paste-pairing-token-here" npm run proxy
```
The token is required. The proxy listens only on `127.0.0.1:3004`. Connect the extension to `ws://127.0.0.1:3004` in MCP Integration. The extension remembers the authenticated connection and retries after browser restarts or proxy downtime.

### Run the proxy at startup on Linux

With dependencies installed, run `./scripts/install-user-service.sh` from this checkout. It prompts privately for the pairing token, writes a user systemd unit and a mode-`0600` token file, enables the service, and attempts to enable user lingering so it also starts before login. If lingering is unavailable, the service starts when you log in. The installer can also read a raw token from `--token-file PATH`; rerun it after changing the pairing token or moving the checkout. No root service is installed.

Use `systemctl --user status dagger-proxy.service` for status and `journalctl --user -u dagger-proxy.service -f` for logs. `journalctl` reads the service logs; `systemctl` manages the service. The Node.js path and this checkout must remain available after reboot.

Open **Settings → MCP Integration** in the installed extension and select **Connect**. **Connected** confirms that the proxy accepted the pairing token. If it rejects the token, paste the one used during installation into **Pairing token**, or copy the extension’s token and rerun the installer with it. Open **Recovery center → Disk mirror** and select **Verify now**. With an empty library and no existing snapshot, the panel shows **No snapshot yet**. Save a bookmark to create the first snapshot and check for **In sync**.

### Configure Claude Desktop
The default proxy is mirror-only. To grant an assistant access, generate a separate random secret (for example with `openssl rand -hex 32`). Set `DAGGER_MCP_TOKEN` in both the proxy and the client. Keep `DAGGER_TOKEN` exclusively on the extension and proxy. The proxy grants read access by default when a client token exists. Set `DAGGER_MCP_ACCESS=write` on the proxy to allow mutation, or `off` to disable AI access. For the user service, put these optional variables in a private, mode-0600 `~/.config/dagger/mcp.env` and restart the service. Existing AI clients must switch to the separate token.

Edit your `claude_desktop_config.json` to include the Dagger MCP server:

```json
{
  "mcpServers": {
    "dagger-bookmarks": {
      "command": "npm",
      "args": ["--silent", "run", "mcp:client"],
      "cwd": "/path/to/your/dagger/project",
      "env": { "DAGGER_MCP_TOKEN": "paste-separate-client-secret-here" }
    }
  }
}
```

Replace the project path and token with your own values. `mcp:client` connects to the already running proxy, so the systemd service and the AI client can run together. Without the service, `npm run mcp` remains available as a combined proxy and stdio MCP server. Regenerating the token requires rerunning the service installer and updating this configuration.

Once configured, Claude can use tools like `search_bookmarks`, `list_bookmarks`, `add_bookmark`, `list_tags`, `list_trash`, and `restore_trash_item` to help manage your resources. `delete_bookmark` moves an item to Trash.

---

## 🔒 Privacy & Security

Dagger stores bookmarks and tags in the browser's IndexedDB and waits for writes to commit before reporting success. It requests persistent storage where the browser supports it. The local proxy can keep a verified disk mirror, including Trash, while connected. The pairing token is stored in the extension and in a private service environment file; the proxy listens only on loopback. Fetch page title requests optional access to that site when clicked. Shortcuts open an extension window. The dashboard is private to the extension.

## Browser migration and recovery checks

**Import from Browser** previews the number of bookmarks, folders, previously imported nodes, and unsupported URLs. Imported folder IDs and sibling order keep repeated URLs and empty folders distinct. Repeating the import in the same profile skips known native IDs. This is a one-time migration, so later native edits require manual review. **Export browser HTML** writes the active links and native folder hierarchy for a browser importer. Use the JSON backup to preserve Dagger notes, pins, tags, and Trash.

Run `npm test -- --run`, `npm run lint`, and `npm run build`. Then run `npm run test:restore` with Chrome for Testing or Chromium available (`CHROME_BIN` selects the executable). The drill uses disposable profiles, stops the service worker before a restore and before an edit, verifies the edit on an isolated disk mirror, restarts the browser, and compares a fresh-profile restore with the expected checksum. Set `DAGGER_DRILL_BOOKMARKS=10000` to exercise a larger library.
