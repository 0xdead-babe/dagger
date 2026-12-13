import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { RecoveryBoundary } from "./recovery/RecoveryBoundary";
import App from './App.tsx'
import { TagsProvider } from "@/contexts/TagsContext";
import { BookmarksProvider } from "@/contexts/BookmarksContext";
import Dexie from "dexie";
import { libraryMutation } from "./db/client";

if (typeof navigator !== "undefined" && navigator.storage?.persist) {
  void navigator.storage.persist().catch(() => false);
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) {
  Dexie.on.storagemutated.subscribe(parts => {
    if (!libraryMutation(parts)) return;
    void chrome.runtime.sendMessage({ type: "MIRROR_DIRTY" }).catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RecoveryBoundary>
      <BookmarksProvider>
        <TagsProvider>
          <App />
        </TagsProvider>
      </BookmarksProvider>
    </RecoveryBoundary>
  </StrictMode>,
)
