import { useEffect, useMemo, useRef, useState } from "react";
import type { Bookmark } from "../types/entities";
import type { WorkerIncomingMessage, WorkerOutgoingMessage } from "../types/worker";

const EMPTY_BOOKMARKS: Bookmark[] = [];

export const useSearch = (
  searchTerm: string,
  filterRead?: boolean,
  filterTagIds: string[] = [],
  allBookmarks: Bookmark[] = EMPTY_BOOKMARKS,
) => {
  const [resultIds, setResultIds] = useState<string[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [ready, setReady] = useState(false);
  const [workerUnavailable, setWorkerUnavailable] = useState(false);
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const snapshotRef = useRef<Map<string, string>>(new Map());
  const filterTagIdsKey = JSON.stringify(filterTagIds);
  const hasSearch = allBookmarks.length > 0 && (searchTerm.trim().length > 0 || filterRead !== undefined || filterTagIds.length > 0);

  useEffect(() => {
    let worker: Worker;
    try { worker = new Worker(new URL("../workers/searchWorker.ts", import.meta.url), { type: "module" }); }
    catch {
      // Worker creation can be unavailable in restricted browser contexts.
      queueMicrotask(() => setWorkerUnavailable(true));
      return;
    }
    const startupTimer = setTimeout(() => setWorkerUnavailable(true), 4000);
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<WorkerOutgoingMessage>) => {
      const message = event.data;
      if (message.type === "READY") {
        clearTimeout(startupTimer);
        setWorkerUnavailable(false);
        setReady(true);
      } else if (message.type === "SEARCH_RESULTS" && message.payload.requestId === requestIdRef.current) {
        setResultIds(message.payload.ids);
        setIsSearching(false);
      } else if (message.type === "ERROR") {
        console.error("Search worker error:", message.payload.message);
        setWorkerUnavailable(true);
        setIsSearching(false);
      }
    };
    worker.onerror = (error) => {
      console.error("Search worker crashed:", error);
      clearTimeout(startupTimer);
      setWorkerUnavailable(true);
      setIsSearching(false);
    };
    const requestId = requestIdRef;
    const snapshot = snapshotRef;
    return () => {
      clearTimeout(startupTimer);
      requestId.current++;
      worker.terminate();
      workerRef.current = null;
      snapshot.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!ready || workerUnavailable || !workerRef.current) return;
    const worker = workerRef.current;
    const next = new Map<string, string>();
    const initial = snapshotRef.current.size === 0;
    if (initial) worker.postMessage({ type: "INIT", payload: allBookmarks } satisfies WorkerIncomingMessage);
    for (const bookmark of allBookmarks) {
      const signature = JSON.stringify(bookmark);
      next.set(bookmark.id, signature);
      if (!initial && snapshotRef.current.get(bookmark.id) !== signature) {
        worker.postMessage({ type: "UPSERT", payload: bookmark } satisfies WorkerIncomingMessage);
      }
    }
    for (const id of snapshotRef.current.keys()) {
      if (!next.has(id)) worker.postMessage({ type: "DELETE", payload: { id } } satisfies WorkerIncomingMessage);
    }
    snapshotRef.current = next;

  }, [ready, workerUnavailable, allBookmarks]);

  useEffect(() => {
    if (!ready || workerUnavailable || !workerRef.current) return;
    const worker = workerRef.current;
    const requestId = ++requestIdRef.current;
    if (!hasSearch) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsSearching(true);
    const timeout = setTimeout(() => {
      worker.postMessage({
        type: "SEARCH",
        payload: { requestId, query: searchTerm, filterRead, filterTagIds: JSON.parse(filterTagIdsKey) as string[] },
      } satisfies WorkerIncomingMessage);
    }, searchTerm.trim() ? 150 : 0);
    return () => clearTimeout(timeout);
  }, [ready, workerUnavailable, allBookmarks, searchTerm, filterRead, filterTagIdsKey, hasSearch]);

  const byId = useMemo(() => new Map(allBookmarks.map(bookmark => [bookmark.id, bookmark])), [allBookmarks]);
  const results = useMemo(() => {
    if (!hasSearch) return allBookmarks;
    if (workerUnavailable) {
      const query = searchTerm.trim().toLowerCase();
      const tags: string[] = JSON.parse(filterTagIdsKey);
      return allBookmarks.filter(bookmark =>
        (filterRead === undefined || Boolean(bookmark.read) === filterRead) &&
        tags.every(id => bookmark.tagIds?.includes(id)) &&
        (!query || [bookmark.title, bookmark.url, bookmark.description].some(field => field?.toLowerCase().includes(query))));
    }
    return resultIds.map((id) => byId.get(id)).filter((bookmark): bookmark is Bookmark => bookmark !== undefined);
  }, [allBookmarks, resultIds, hasSearch, byId, workerUnavailable, searchTerm, filterRead, filterTagIdsKey]);

  return { results, isSearching: hasSearch && !workerUnavailable && (!ready || isSearching) };
};
