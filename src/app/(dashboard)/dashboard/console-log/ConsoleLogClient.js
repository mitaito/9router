"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

const LOG_LEVEL_COLORS = {
  LOG: "text-green-600 dark:text-green-400",
  INFO: "text-blue-700 dark:text-blue-400",
  WARN: "text-amber-700 dark:text-amber-400",
  ERROR: "text-red-700 dark:text-red-400",
  DEBUG: "text-purple-700 dark:text-purple-400",
};

// Distance from the bottom (px) within which the view still counts as "at bottom".
const AT_BOTTOM_THRESHOLD_PX = 24;

// Pin auto-scroll to the latest line, but only while the stick-to-bottom flag
// is on — i.e. the user has not scrolled up / selected text / used find-in-page.
function scrollToBottom(el) {
  el.scrollTop = el.scrollHeight;
}

function isAtBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_THRESHOLD_PX;
}

function colorLine(line) {
  const match = line.match(/\[(\w+)\]/g);
  const levelTag = match ? match[1]?.replace(/\[|\]/g, "") : null;
  const color = LOG_LEVEL_COLORS[levelTag] || "text-green-600 dark:text-green-400";
  return <span className={color}>{line}</span>;
}

export default function ConsoleLogClient() {
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const logRef = useRef(null);
  // Stick-to-bottom flag: true on (re)mount/reconnect and whenever the user
  // scrolls back to the bottom; false as soon as they scroll up or interact
  // (selection / find-in-page anchor). Kept in a ref so the SSE handlers and
  // scroll listener read the live value without re-subscribing.
  const stickRef = useRef(true);

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  useEffect(() => {
    // Fresh (re)mount starts pinned to the bottom (stickRef initial value).
    // Every reconnect re-pins in es.onopen below.
    const es = new EventSource("/api/translator/console-logs/stream");

    es.onopen = () => {
      setConnected(true);
      stickRef.current = true;
      setHasNewBelow(false);
      if (logRef.current) scrollToBottom(logRef.current);
    };

    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        setLogs(msg.logs.slice(-CONSOLE_LOG_CONFIG.maxLines));
      } else if (msg.type === "line") {
        setLogs((prev) => {
          const next = [...prev, msg.line];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
        if (!stickRef.current) setHasNewBelow(true);
      } else if (msg.type === "lines") {
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
        if (!stickRef.current) setHasNewBelow(true);
      } else if (msg.type === "clear") {
        setLogs([]);
        setHasNewBelow(false);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
  }, []);

  // Auto-scroll only while pinned. Scrolling up (wheel/touch/keyboard),
  // starting a text selection, or opening find-in-page unpins; scrolling
  // back within AT_BOTTOM_THRESHOLD_PX of the bottom re-pins. The listener
  // is passive and never prevents the user's own scroll.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;

    const handleScroll = () => {
      // An active text selection or a find-in-page anchor always wins over
      // the at-bottom check: scrolling the match into view must not re-pin.
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) {
        stickRef.current = false;
        return;
      }
      const atBottom = isAtBottom(el);
      stickRef.current = atBottom;
      if (atBottom) setHasNewBelow(false);
    };

    const unpinOnInteract = () => {
      stickRef.current = false;
    };

    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) stickRef.current = false;
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("mousedown", unpinOnInteract, { passive: true });
    el.addEventListener("touchstart", unpinOnInteract, { passive: true });
    el.addEventListener("selectstart", unpinOnInteract, { passive: true });
    document.addEventListener("selectionchange", handleSelectionChange);

    return () => {
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("mousedown", unpinOnInteract);
      el.removeEventListener("touchstart", unpinOnInteract);
      el.removeEventListener("selectstart", unpinOnInteract);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);

  // Scroll to bottom on new logs only when pinned (ref, not state, so this
  // doesn't depend on the flag toggling and never fights a selection).
  useEffect(() => {
    if (!logRef.current || !stickRef.current) return;
    scrollToBottom(logRef.current);
  }, [logs]);

  const jumpToBottom = () => {
    stickRef.current = true;
    setHasNewBelow(false);
    if (logRef.current) scrollToBottom(logRef.current);
  };

  return (
    <div className="">
      <Card>
        <div className="flex items-center justify-end px-4 pt-3 pb-2">
          <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
            Clear
          </Button>
        </div>
        <div className="relative">
          <div
            ref={logRef}
            role="log" aria-live="polite" className="bg-surface-2 rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto select-text"
          >
            {logs.length === 0 ? (
              <span className="text-text-muted">No console logs yet.</span>
            ) : (
              <div className="space-y-0.5">
                {logs.map((line, i) => (
                  <div key={i}>{colorLine(line)}</div>
                ))}
              </div>
            )}
          </div>
          {hasNewBelow && (
            <button
              type="button"
              onClick={jumpToBottom}
              className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-full bg-surface border border-border px-2.5 py-1 text-[11px] font-medium text-text-main shadow-sm transition-colors hover:bg-surface-2"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[14px]">arrow_downward</span>
              New logs
            </button>
          )}
        </div>
      </Card>
    </div>
  );
}
