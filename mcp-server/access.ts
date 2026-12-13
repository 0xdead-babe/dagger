const readTools = new Set(["list_bookmarks", "search_bookmarks", "list_tags", "list_trash"]);
const writeTools = new Set(["add_bookmark", "update_bookmark", "delete_bookmark", "restore_trash_item"]);

export function clientAccess(extensionToken?: string, clientToken?: string, grant = "read") {
  if (!["off", "read", "write"].includes(grant)) throw new Error("DAGGER_MCP_ACCESS must be off, read, or write.");
  if (!clientToken) return "off";
  if (clientToken === extensionToken || clientToken.length < 16) throw new Error("Use a separate MCP client token of at least 16 characters.");
  return grant as "off" | "read" | "write";
}

export function authorizeTool(tool: string, grant: string) {
  if (grant === "write" && writeTools.has(tool)) return;
  if ((grant === "read" || grant === "write") && readTools.has(tool)) return;
  throw new Error("The proxy access grant does not permit this tool.");
}
