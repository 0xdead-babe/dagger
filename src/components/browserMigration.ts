import { db, libraryWrite } from "../db/client";
import type { Bookmark, BrowserPlacement, Tag } from "../types/entities";
import { isSafeBookmarkUrl } from "../utils/url";

interface Node extends Pick<chrome.bookmarks.BookmarkTreeNode, "id" | "title" | "url" | "index" | "dateAdded"> { children?: Node[] }
interface Migration {
  bookmarks: Bookmark[];
  tags: Tag[];
  skipped: string[];
  previouslyImported: string[];
}

async function plan(tree: Node[], source: string): Promise<Migration> {
  const [bookmarks, tags] = await Promise.all([db.bookmarks.toArray(), db.tags.toArray()]);
  const folderIds = new Map(tags.filter(t => t.browserFolder).map(t => [t.browserFolder!.key, t.id]));
  const seen = new Set(bookmarks.map(b => b.browserNode?.key));
  const result: Migration = { bookmarks: [], tags: [], skipped: [], previouslyImported: [] };
  function visit(nodes: Node[], parent: string, ancestors: string[]) {
    nodes.forEach((node, index) => {
      const placement: BrowserPlacement = { key: JSON.stringify([source, node.id]), parent, index: node.index ?? index };
      const createdAt = node.dateAdded ?? Date.now();
      if (node.url !== undefined) {
        if (!isSafeBookmarkUrl(node.url)) { result.skipped.push(node.title || node.url); return; }
        if (seen.has(placement.key)) { result.previouslyImported.push(node.title || node.url); return; }
        seen.add(placement.key);
        result.bookmarks.push({ id: crypto.randomUUID(), url: node.url, title: node.title.trim() || node.url,
          tagIds: ancestors, read: false, createdAt, updatedAt: createdAt, browserNode: placement });
      } else if (node.id === "0" && !node.title) {
        visit(node.children ?? [], "", []);
      } else {
        let id = folderIds.get(placement.key);
        if (!id) {
          id = crypto.randomUUID();
          folderIds.set(placement.key, id);
          result.tags.push({ id, name: node.title.trim() || "Untitled folder", browserFolder: placement, createdAt });
        }
        visit(node.children ?? [], placement.key, [...ancestors, id]);
      }
    });
  }
  visit(tree, "", []);
  return result;
}

export function previewBrowserImport(tree: Node[], source: string) {
  return db.transaction("r", db.tags, db.bookmarks, () => plan(tree, source));
}

export function importBrowserBookmarks(tree: Node[], source = "browser") {
  return libraryWrite(async () => {
    const { bookmarks, tags, previouslyImported, skipped } = await plan(tree, source);
    await db.tags.bulkAdd(tags);
    await db.bookmarks.bulkAdd(bookmarks);
    return { bookmarksAdded: bookmarks.length, tagsAdded: tags.length, duplicatesSkipped: previouslyImported.length, unsupportedSkipped: skipped.length };
  });
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function browserHtml(bookmarks: Bookmark[], tags: Tag[]) {
  type Entry = { folder: Tag; placement: BrowserPlacement } | { bookmark: Bookmark; placement?: BrowserPlacement };
  const folders = new Set(tags.flatMap(t => t.browserFolder ? [t.browserFolder.key] : []));
  const children = new Map<string, Entry[]>();
  function add(entry: Entry) {
    const parent = entry.placement?.parent ?? "";
    const key = folders.has(parent) ? parent : "";
    const group = children.get(key) ?? [];
    group.push(entry);
    children.set(key, group);
  }
  for (const folder of tags) if (folder.browserFolder) add({ folder, placement: folder.browserFolder });
  for (const bookmark of bookmarks) if (isSafeBookmarkUrl(bookmark.url)) add({ bookmark, placement: bookmark.browserNode });
  function render(parent: string): string {
    const items = children.get(parent) ?? [];
    children.delete(parent);
    return items.sort((a,b) => (a.placement?.index ?? Infinity) - (b.placement?.index ?? Infinity)).map(item => {
      if ("folder" in item) return `<DT><H3>${escapeHtml(item.folder.name)}</H3>\n<DL><p>\n${render(item.placement.key)}</DL><p>\n`;
      const b = item.bookmark;
      return `<DT><A HREF="${escapeHtml(b.url)}" ADD_DATE="${Math.floor(b.createdAt / 1000)}">${escapeHtml(b.title)}</A>\n`;
    }).join("");
  }
  let entries = render("");
  for (const key of children.keys()) entries += render(key);
  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${entries}</DL><p>\n`;
}
