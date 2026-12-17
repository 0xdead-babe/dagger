import { useEffect, useState } from "react";
import type { MirrorView } from "./mirror";

export function useMirrorStatus(): MirrorView {
  const [status, setStatus] = useState<MirrorView>({ configured: false, state: "disconnected",
    path: null, intervalMinutes: null, diskChecksum: null, localChecksum: null,
    lastFlushAt: null, error: null });

  useEffect(() => {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) return;
    let active = true;
    let receivedEvent = false;
    const listener = (message: { type?: string; payload?: MirrorView }) => {
      if (message.type === "MIRROR_STATE_CHANGED" && message.payload) {
        receivedEvent = true;
        setStatus(message.payload);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    void chrome.runtime.sendMessage({ type: "MIRROR_STATUS" }).then((response: MirrorView) => {
      if (active && !receivedEvent && response?.state) setStatus(response);
    }).catch(() => {});
    return () => { active = false; chrome.runtime.onMessage.removeListener(listener); };
  }, []);

  return status;
}
