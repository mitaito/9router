"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

// NestJS ConsoleLogger palette: log=green, warn=yellow, error=red,
// debug=magenta. Hues follow the VS Code terminal, with lightness tuned for
// the panel, which stays gray in both themes (so no dark: variants here).
const GREEN = "text-[#23D18B]";
const YELLOW = "text-[#E5E510]";
const RED = "text-[#F87171]";
const MAGENTA = "text-[#D9A9EC]";
const MUTED = "text-[#9CA3AF]";

// Keyed by the console method that emitted the line (see consoleLogBuffer).
const LEVEL_COLORS = {
  log: GREEN,
  info: GREEN,
  warn: YELLOW,
  error: RED,
  debug: MAGENTA,
};

// The [Context] tag has one color whatever the level. Nest uses yellow, but that
// reads as a warning here, so use a soft cyan (Nest's verbose hue, unused above).
const CONTEXT_COLOR = "text-[#7FB4CA]";

// "[12:34:56] " | symbols before the tag | "[CONTEXT]" | message
const LINE_RE = /^(\[\d{1,2}:\d{2}:\d{2}\]\s*)?(?:([^\w[\]]*)(\[[A-Za-z][^\]\n]*\]))?([\s\S]*)$/;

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

function renderEntry({ line, level }) {
  const [, time, symbol, context, message] = line.match(LINE_RE);
  return (
    <span className={LEVEL_COLORS[level] || LEVEL_COLORS.log}>
      {time && <span className={MUTED}>{time}</span>}
      {symbol}
      {context && <span className={CONTEXT_COLOR}>{context}</span>}
      {message}
    </span>
  );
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
            role="log" aria-live="off" className="bg-[#38383A] rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto select-text"
          >
            {logs.length === 0 ? (
              <span className={MUTED}>No console logs yet.</span>
            ) : (
              <div className="space-y-0.5">
                {logs.map((entry, i) => (
                  <div key={i}>{renderEntry(entry)}</div>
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
