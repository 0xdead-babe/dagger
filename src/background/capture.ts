import { db, libraryWrite } from "../db/client";
import { addBookmark } from "../db/bookmarks";
import { bookmarkUrlKey, isSafeBookmarkUrl } from "../utils/url";

export type CaptureTab = { url?: string; title?: string };
const queueKey = "dagger:capture-pending";

export async function saveTabs(tabs: CaptureTab[]) {
  let saved = 0;
  let skipped = 0;
  const failed: CaptureTab[] = [];
  for (const tab of tabs) {
    if (!tab.url || !isSafeBookmarkUrl(tab.url)) { skipped++; continue; }
    const url = bookmarkUrlKey(tab.url);
    try {
      const added = await libraryWrite(async () => {
        if (await db.bookmarks.where("url").equals(url).count()) return false;
        await addBookmark({ url, title: tab.title?.trim() || url, tagIds: [], read: false });
        return true;
      });
      if (added) saved++; else skipped++;
    } catch { failed.push(tab); }
  }
  return { saved, skipped, failed };
}

let running: Promise<void> | undefined;
export function captureWindow() {
  if (!running) running = capture().finally(() => { running = undefined; });
  return running;
}

async function capture() {
  const pending = (await chrome.storage.local.get(queueKey))[queueKey] as CaptureTab[] | undefined;
  const tabs = pending?.length ? pending : (await chrome.tabs.query({ currentWindow: true })).map(({ url, title }) => ({ url, title }));
  await chrome.storage.local.set({ [queueKey]: tabs });
  const { saved, skipped, failed } = await saveTabs(tabs);
  if (failed.length) await chrome.storage.local.set({ [queueKey]: failed });
  else await chrome.storage.local.remove(queueKey);
  await chrome.notifications.create({ type: "basic", iconUrl: "/icons/icon-128.png", title: "Dagger",
    message: `Saved ${saved}, skipped ${skipped}, failed ${failed.length}.${failed.length ? " Use Save All Tabs again to retry failed tabs." : ""}` });
}
