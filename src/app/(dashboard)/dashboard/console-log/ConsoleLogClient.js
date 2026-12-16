"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

// The console panel is always dark (regardless of the dashboard theme), so
// colors are fixed to a vivid dark-terminal palette (mirrors NestJS Logger:
// log=green, error=red, warn=yellow, debug=magenta, verbose=cyan).
const LOG_LEVEL_COLORS = {
  LOG: "text-green-400",
  INFO: "text-cyan-400",
  WARN: "text-yellow-400",
  ERROR: "text-red-400",
  DEBUG: "text-fuchsia-400",
};

// The buffer tags each entry with the console method that produced it; older
// plain-string entries only carry a [TAG] token, so keep that as a fallback.
const LEVEL_BY_CONSOLE_METHOD = {
  log: "LOG",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
  debug: "DEBUG",
};

// Distance from the bottom (px) within which the view still counts as "at bottom".
const AT_BOTTOM_THRESHOLD_PX = 24;

function ensureBottom(el) {
  el.scrollTop = el.scrollHeight;
}

function isAtBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_THRESHOLD_PX;
}

function hasSelection() {
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed);
}

// Entries arrive as { line, level } from consoleLogBuffer; plain strings from
// an older buffer still work via the [TAG] fallback.
function normalizeEntry(entry) {
  if (entry && typeof entry === "object" && typeof entry.line === "string") {
    return {
      line: entry.line,
      level: LEVEL_BY_CONSOLE_METHOD[entry.level] || null,
    };
  }
  return { line: String(entry ?? ""), level: null };
}

function colorLine(entry) {
  const { line, level } = normalizeEntry(entry);
  const tagMatch = line.match(/\[(\w+)\]/g);
  const tagLevel = level || (tagMatch ? tagMatch[1]?.replace(/\[|\]/g, "") : null);
  const color = LOG_LEVEL_COLORS[tagLevel] || LOG_LEVEL_COLORS.LOG;
  return <span className={color}>{line}</span>;
}

export default function ConsoleLogClient() {
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const [followingState, setFollowingState] = useState(true);
  const logRef = useRef(null);
  // `followingRef` is the source of truth for auto-scroll. It is a ref (not
  // state) so SSE handlers and the scroll listener read/write it without
  // re-subscribing; the state mirror only drives the pill UI.
  const followingRef = useRef(true);
  const followingStateRef = useRef(true);

  const setFollowing = (value) => {
    followingRef.current = value;
    if (followingStateRef.current !== value) {
      followingStateRef.current = value;
      setFollowingState(value);
    }
  };

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream");

    es.onopen = () => {
      setConnected(true);
      setFollowing(true);
      setHasNewBelow(false);
      if (logRef.current) ensureBottom(logRef.current);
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
        if (!followingRef.current) setHasNewBelow(true);
      } else if (msg.type === "lines") {
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
        if (!followingRef.current) setHasNewBelow(true);
      } else if (msg.type === "clear") {
        setLogs([]);
        setHasNewBelow(false);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
     
  }, []);

  // Follow/unfollow tracking. The scroll handler is the primary signal:
  // it fires for wheel, touch, keyboard, scrollbar drag, find-in-page and
  // programmatic scrolls alike, and it runs *after* the browser has moved
  // scrollTop — so "not at bottom => unfollow" holds even when the user
  // scrolled up by less than the stick threshold. Selection and pointer
  // interactions unfollow immediately (before any scroll happens), so a
  // selection in progress can never be yanked. Unfollowed state clears
  // the "new below" pill only when the user returns to the bottom.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return undefined;

    const unpin = () => setFollowing(false);

    const handleScroll = () => {
      // At-bottom wins over an active selection: if the user (or the
      // "New logs" jump) deliberately brought the viewport to the bottom,
      // re-pin even while a selection is still active. Otherwise the
      // scroll event fired by ensureBottom() would undo jumpToBottom().
      // Selection protection applies whenever the viewport is *away*
      // from the bottom — which is where reading/selection happens.
      const atBottom = isAtBottom(el);
      if (atBottom) {
        setFollowing(true);
        setHasNewBelow(false);
        return;
      }
      if (hasSelection()) {
        setFollowing(false);
        return;
      }
      setFollowing(false);
    };

    const handleSelectionChange = () => {
      if (hasSelection()) setFollowing(false);
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("mousedown", unpin, { passive: true });
    el.addEventListener("touchstart", unpin, { passive: true });
    el.addEventListener("selectstart", unpin, { passive: true });
    el.addEventListener("wheel", unpin, { passive: true });
    el.addEventListener("keydown", unpin, { passive: true });
    document.addEventListener("selectionchange", handleSelectionChange);

    return () => {
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("mousedown", unpin);
      el.removeEventListener("touchstart", unpin);
      el.removeEventListener("selectstart", unpin);
      el.removeEventListener("wheel", unpin);
      el.removeEventListener("keydown", unpin);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
     
  }, []);

  // Append => follow only if pinned. While paused this effect is a no-op,
  // which is the entire point: reading position and selection never move.
  useEffect(() => {
    if (!logRef.current || !followingRef.current) return;
    ensureBottom(logRef.current);
  }, [logs]);

  const jumpToBottom = () => {
    setFollowing(true);
    setHasNewBelow(false);
    if (logRef.current) ensureBottom(logRef.current);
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
            role="log" aria-live="off" className="bg-[#262626] rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto select-text"
          >
            {logs.length === 0 ? (
              <span className="text-white/50">No console logs yet.</span>
            ) : (
              <div className="space-y-0.5">
                {logs.map((line, i) => (
                  <div key={i}>{colorLine(line)}</div>
                ))}
              </div>
            )}
          </div>
          {hasNewBelow && !followingState && (
            <button
              type="button"
              onClick={jumpToBottom}
              className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-full bg-neutral-700 border border-white/15 px-2.5 py-1 text-[11px] font-medium text-white shadow-sm transition-colors hover:bg-neutral-600"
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
