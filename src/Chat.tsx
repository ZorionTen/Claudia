import { useEffect, useRef, useState, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Dropdown from "./Dropdown";
import Markdown from "./Markdown";

export interface ChatMessage {
  role: string;
  content: string;
  timestamp?: string;
  model?: string;
  id?: string;
  tokens_used?: number;
  total_tokens?: number;
  context_tokens?: number;
}

interface ActivityState {
  type: "thinking" | "tool_use" | "responding";
  toolName?: string;
  toolCount?: number;
}

export interface SelectOption {
  label: string;
  value: string;
}

export interface SessionConfig {
  model: string;
  effort: string;
  mode: string;
}

// One rolling-limit window's local tally (Claudia's own usage), for the footer.
export interface UsageWindow {
  tokens: number;
  cost: number;
  resetLabel: string;
  approx: boolean; // true = window boundary unknown, using a rolling fallback
}
export interface UsageSummary {
  fiveH: UsageWindow | null;
  weekly: UsageWindow | null;
}
export interface UsageEvent {
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
}
export interface RateLimitInfo {
  resetsAt?: number; // epoch seconds
  rateLimitType?: string;
  status?: string;
}

interface ChatProps {
  directory: string;
  sessionId?: string;
  initialMessages?: ChatMessage[];
  onMessageSent?: (msg: ChatMessage) => void;
  // Tools the user has chosen to "always allow" (owned by App, persisted there).
  allowedTools: string[];
  // Fired once when a brand-new chat gets its session id, so the parent can
  // select it in the sidebar without remounting this component mid-stream.
  onSessionStarted?: (sid: string) => void;
  // Reload this session's transcript from disk (e.g. another agent appended to it).
  onRefresh?: () => void;
  // Absolute paths of files selected in the file tree, sent as context on send.
  contextFiles?: string[];
  onClearContext?: () => void;
  // Per-session config (model/effort/mode) shown in the input toolbar.
  config: SessionConfig;
  modelOptions: SelectOption[];
  effortOptions: SelectOption[];
  modeOptions: SelectOption[];
  onConfigChange: (patch: Partial<SessionConfig>) => void;
  onOpenPermissions: () => void;
  permsCount: number;
  // Rolling-window usage tracking (global, owned by App).
  onUsage?: (u: UsageEvent) => void;
  onRateLimit?: (info: RateLimitInfo) => void;
  usageSummary?: UsageSummary | null;
  // Fired when Claude writes/edits a file, so App can list it under the session.
  onDocument?: (doc: { sessionId: string; path: string }) => void;
}

// The path a file-writing tool targets, or null for non-file tools.
function docPathFromTool(name: string, input: any): string | null {
  if (!input || typeof input !== "object") return null;
  if (name === "Write" || name === "Edit" || name === "MultiEdit") {
    return typeof input.file_path === "string" ? input.file_path : null;
  }
  if (name === "NotebookEdit") {
    return typeof input.notebook_path === "string" ? input.notebook_path : null;
  }
  return null;
}

// List prices per million tokens (input/output), for an approximate cost.
// Source: Anthropic pricing as of 2026-06. Cache discounts are ignored, so
// this is an upper-bound estimate, not a bill.
function modelRates(model?: string): { input: number; output: number } {
  const s = (model || "").toLowerCase();
  if (s.includes("fable") || s.includes("mythos")) return { input: 10, output: 50 };
  if (s.includes("sonnet")) return { input: 3, output: 15 };
  if (s.includes("haiku")) return { input: 1, output: 5 };
  // Opus, or unknown/"default" (the app's default tier).
  return { input: 5, output: 25 };
}

// Tool results arrive as either a plain string or an array of content blocks.
function extractToolResult(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (typeof b === "string") parts.push(b);
      else if (b && typeof b === "object") {
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
        else if (typeof b.content === "string") parts.push(b.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

// A spinning ouroboros (snake eating its tail) used as the live "working" spinner.
// The body is a circular ribbon that tapers from a thick head to a thin tail,
// with the head's snout facing the tail across the gap. It spins counter-
// clockwise — the direction the head points — so it reads as chasing the tail.
function Ouroboros() {
  const cx = 12;
  const cy = 12;
  const r = 8.3; // centerline radius of the body
  const N = 40;
  const aHead = 6; // head sits just clockwise of the top
  const aTail = 330; // tail ends just counter-clockwise of the top (gap at top)
  const wHead = 3.6;
  const wTail = 0.5;
  const rad = (d: number) => (d * Math.PI) / 180;
  const pt = (a: number, rr: number): [number, number] => [
    +(cx + rr * Math.sin(rad(a))).toFixed(2),
    +(cy - rr * Math.cos(rad(a))).toFixed(2),
  ];

  // Build the tapering ribbon: outer edge forward, inner edge back, then close.
  const outer: [number, number][] = [];
  const inner: [number, number][] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const a = aHead + t * (aTail - aHead);
    const w = wHead + (wTail - wHead) * t;
    outer.push(pt(a, r + w / 2));
    inner.push(pt(a, r - w / 2));
  }
  let body = `M ${outer[0][0]} ${outer[0][1]} `;
  for (let i = 1; i <= N; i++) body += `L ${outer[i][0]} ${outer[i][1]} `;
  for (let i = N; i >= 0; i--) body += `L ${inner[i][0]} ${inner[i][1]} `;
  body += "Z";

  // Snout: a point extending from the head into the gap, toward the tail.
  const snoutTip = pt(aHead - 13, r);
  const headOut = pt(aHead, r + wHead / 2);
  const headIn = pt(aHead, r - wHead / 2);
  const snout = `M ${headOut[0]} ${headOut[1]} L ${snoutTip[0]} ${snoutTip[1]} L ${headIn[0]} ${headIn[1]} Z`;
  const eye = pt(aHead + 9, r + wHead * 0.2);

  return (
    <svg className="ouroboros" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path d={body} fill="#00e0f0" />
      <path d={snout} fill="#00e0f0" />
      <circle cx={eye[0]} cy={eye[1]} r="0.72" fill="#0a1418" />
    </svg>
  );
}

export default function Chat({ directory, sessionId, initialMessages, onMessageSent, allowedTools, onSessionStarted, onRefresh, contextFiles, onClearContext, config, modelOptions, effortOptions, modeOptions, onConfigChange, onOpenPermissions, permsCount, onUsage, onRateLimit, usageSummary, onDocument }: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages || []);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [activity, setActivity] = useState<ActivityState | null>(null);
  const [thinkingOutput, setThinkingOutput] = useState("");
  const [toolCalls, setToolCalls] = useState<string[]>([]);
  // CLI stderr (API errors / retries / countdowns) surfaced to the UI.
  const [apiNotice, setApiNotice] = useState<string | null>(null);
  const [statusLog, setStatusLog] = useState<string[]>([]);
  const streamLogRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  // Messages typed while a stream is running, dispatched one-by-one on completion.
  const [queue, setQueue] = useState<string[]>([]);
  const dispatchingRef = useRef(false);
  // Count of cancelled-run "done" events to swallow (from "send now" interrupts),
  // so they don't prematurely clear the loading state of the run we just started.
  const ignoreDonesRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activeSessionIdRef = useRef<string | undefined>(sessionId);
  const streamMsgIdRef = useRef<string | undefined>(undefined);
  // Typewriter buffer for thinking: deltas accrue in the target ref; an interval
  // reveals characters at a steady rate so bursty output reads as continuous typing.
  const thinkingTargetRef = useRef("");
  const thinkingShownRef = useRef(0);
  // Keep latest callbacks/config reachable from the stable stream listener.
  const onUsageRef = useRef(onUsage);
  const onRateLimitRef = useRef(onRateLimit);
  const onDocumentRef = useRef(onDocument);
  const configRef = useRef(config);
  useEffect(() => {
    onUsageRef.current = onUsage;
    onRateLimitRef.current = onRateLimit;
    onDocumentRef.current = onDocument;
    configRef.current = config;
  });

  useEffect(() => {
    activeSessionIdRef.current = sessionId;
  }, [sessionId]);

  // Typewriter: while a stream is live, reveal buffered thinking text at a steady
  // pace. The step scales with backlog so it never falls far behind, but keeps a
  // floor so there's always visible motion — the "constant work" illusion.
  useEffect(() => {
    if (!isLoading) return;
    const id = setInterval(() => {
      const target = thinkingTargetRef.current;
      const shown = thinkingShownRef.current;
      if (shown >= target.length) return;
      const backlog = target.length - shown;
      const step = Math.min(16, Math.max(2, Math.ceil(backlog / 60)));
      const next = Math.min(target.length, shown + step);
      thinkingShownRef.current = next;
      setThinkingOutput(target.slice(0, next));
    }, 25);
    return () => clearInterval(id);
  }, [isLoading]);

  useEffect(() => {
    if (initialMessages) {
      setMessages(initialMessages);
    } else {
      setMessages([]);
    }
  }, [initialMessages]);

  // Auto-scroll only when the user is already near the bottom, so reading
  // earlier messages isn't interrupted by new output.
  useEffect(() => {
    if (atBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages]);

  const onMessagesScroll = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < 80;
    atBottomRef.current = near;
    setShowScrollBtn(!near);
  };

  const scrollToBottom = () => {
    atBottomRef.current = true;
    setShowScrollBtn(false);
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  // Listen for stream events
  useEffect(() => {
    const unlistenEvent = listen<{ event_type: string; data: string; session_id?: string }>(
      "claude-stream-event",
      (event) => {
        const { event_type, data, session_id } = event.payload;

        // Only handle events for this chat's own session. Requiring an exact
        // match keeps an idle "new chat" tab (no session id yet) from grabbing
        // another tab's stream.
        if (!session_id || session_id !== activeSessionIdRef.current) {
          return;
        }

        // stderr carries API-failure / retry / countdown messages.
        if (event_type === "stderr") {
          const clean = data
            .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
            .replace(/\r/g, "")
            .trim();
          if (!clean) return;
          setStatusLog((prev) => [...prev.slice(-7), clean]);
          if (/retry|retrying|api error|overload|rate.?limit|connection|time(d)?\s?out|timeout|network|unavailable|429|5\d\d|throttl|econn|enotfound|temporarily/i.test(clean)) {
            setApiNotice(clean);
          }
          return;
        }

        try {
          const json = JSON.parse(data);
          // Any stdout event means the stream is flowing again — clear the notice.
          setApiNotice(null);

          if (event_type === "stream_event") {
            // Live, token-by-token stream (needs --include-partial-messages).
            const ev = json.event || {};
            if (ev.type === "message_start") {
              streamMsgIdRef.current = ev.message?.id;
            } else if (ev.type === "content_block_delta") {
              const delta = ev.delta || {};
              if (delta.type === "text_delta" && delta.text) {
                const chunk: string = delta.text;
                const id = streamMsgIdRef.current;
                setActivity({ type: "responding" });
                setMessages((prev) => {
                  const last = prev[prev.length - 1];
                  if (last && last.role === "assistant" && last.id && id && last.id === id) {
                    return [...prev.slice(0, -1), { ...last, content: last.content + chunk }];
                  }
                  return [...prev, { role: "assistant", content: chunk, id }];
                });
              } else if (delta.type === "thinking_delta" && delta.thinking) {
                setActivity({ type: "thinking" });
                // Buffer it; the typewriter interval reveals it character-by-character.
                thinkingTargetRef.current += delta.thinking;
              }
            }
          } else if (event_type === "assistant") {
            if (json.message && json.message.content) {
              const msgId: string | undefined = json.message.id;
              const contentArr = json.message.content;
              let text = "";
              const toolNames: string[] = [];

              if (Array.isArray(contentArr)) {
                for (const item of contentArr) {
                  if (item.type === "text" && item.text) {
                    text += item.text;
                  } else if (item.type === "tool_use" && item.name) {
                    toolNames.push(item.name);
                    const toolInput = item.input ? JSON.stringify(item.input, null, 2) : "";
                    setToolCalls((prev) => [...prev, `🔧 ${item.name}${toolInput ? "\n" + toolInput : ""}`]);
                    // A file write/edit → register it as a session document.
                    const docPath = docPathFromTool(item.name, item.input);
                    const sid = activeSessionIdRef.current;
                    if (docPath && sid) onDocumentRef.current?.({ sessionId: sid, path: docPath });
                  } else if (item.type === "thinking") {
                    setActivity({ type: "thinking" });
                  }
                }
              }

              if (toolNames.length > 0) {
                if (toolNames.length === 1) {
                  setActivity({ type: "tool_use", toolName: toolNames[0] });
                } else {
                  setActivity({ type: "tool_use", toolCount: toolNames.length, toolName: toolNames.join(", ") });
                }
              } else if (text) {
                setActivity({ type: "responding" });
              }

              if (text) {
                setMessages((prev) => {
                  const last = prev[prev.length - 1];
                  const usage = json.message?.usage;
                  const out = usage?.output_tokens ?? json.message?.output_tokens;
                  const inp = usage?.input_tokens ?? json.message?.input_tokens;
                  const tokens_used = out;
                  const total_tokens = inp != null || out != null ? (inp ?? 0) + (out ?? 0) : undefined;
                  const context_tokens = inp;
                  if (last && last.role === "assistant" && last.id && msgId && last.id === msgId) {
                    return [...prev.slice(0, -1), { ...last, content: text, tokens_used, total_tokens, context_tokens }];
                  }
                  return [...prev, { role: "assistant", content: text, id: msgId, tokens_used, total_tokens, context_tokens }];
                });
              }
            }
          } else if (event_type === "user") {
            // Tool results = the output produced by each tool call.
            const content = json.message?.content;
            if (Array.isArray(content)) {
              for (const item of content) {
                if (item.type === "tool_result") {
                  const out = extractToolResult(item.content);
                  const trimmed = out.length > 1000 ? out.slice(0, 1000) + "\n…(truncated)" : out;
                  setToolCalls((prev) => [...prev, `↳ Result${trimmed ? "\n" + trimmed : ""}`]);
                }
              }
            }
          } else if (event_type === "result") {
            if (json.result && typeof json.result === "string") {
              const finalText: string = json.result;
              setMessages((prev) => {
                const last = prev[prev.length - 1];
                if (last && last.role === "assistant" && last.content === finalText) {
                  return prev;
                }
                return [...prev, { role: "assistant", content: finalText }];
              });
            }

            // Record authoritative per-turn usage + cost for rolling-window tracking.
            const u = json.usage;
            if (u) {
              const inTok = u.input_tokens ?? 0;
              const outTok = u.output_tokens ?? 0;
              const cacheRead = u.cache_read_input_tokens ?? 0;
              let cost = typeof json.total_cost_usd === "number" ? json.total_cost_usd : 0;
              if (!cost) {
                const r = modelRates(configRef.current.model);
                cost = (inTok / 1e6) * r.input + (outTok / 1e6) * r.output;
              }
              onUsageRef.current?.({ input: inTok, output: outTok, cacheRead, cost });
            }

            setIsLoading(false);
            setActivity(null);
            setThinkingOutput("");
            streamMsgIdRef.current = undefined;
          } else if (event_type === "rate_limit_event") {
            const info = json.rate_limit_info;
            if (info) {
              onRateLimitRef.current?.({
                resetsAt: info.resetsAt,
                rateLimitType: info.rateLimitType,
                status: info.status,
              });
            }
          }
        } catch {
          if (data.trim()) {
            setMessages((prev) => {
              const last = prev[prev.length - 1];
              if (last && last.role === "assistant") {
                return [...prev.slice(0, -1), { ...last, content: last.content + data }];
              }
              return [...prev, { role: "assistant", content: data }];
            });
          }
        }
      }
    );

    const unlistenDone = listen<{ success: boolean; session_id?: string }>(
      "claude-stream-done",
      (event) => {
        const { session_id } = event.payload;
        if (!session_id || session_id !== activeSessionIdRef.current) {
          return;
        }
        // Swallow the "done" emitted by a run we cancelled via "send now".
        if (ignoreDonesRef.current > 0) {
          ignoreDonesRef.current -= 1;
          return;
        }
        setIsLoading(false);
        setActivity(null);
        setThinkingOutput("");
        setToolCalls([]);
      }
    );

    return () => {
      unlistenEvent.then((f) => f());
      unlistenDone.then((f) => f());
    };
  }, [sessionId]);

  // Shared stream launcher used by both a normal send and a permission "continue".
  const runStream = useCallback(
    async (msg: string, resume: boolean, tools: string[], addUserBubble: boolean) => {
      if (addUserBubble) {
        setMessages((prev) => [...prev, { role: "user", content: msg }]);
      }
      setIsLoading(true);
      setError("");
      setThinkingOutput("");
      thinkingTargetRef.current = "";
      thinkingShownRef.current = 0;
      setToolCalls([]);
      setApiNotice(null);
      setStatusLog([]);
      setActivity({ type: "thinking" });
      streamMsgIdRef.current = undefined;

      let sid = activeSessionIdRef.current;
      let res = resume;
      if (!sid) {
        sid = crypto.randomUUID();
        activeSessionIdRef.current = sid;
        res = false;
        // Tell the parent so the new session highlights in the sidebar.
        onSessionStarted?.(sid);
      }

      try {
        await invoke("send_message_stream", {
          directory,
          message: msg,
          model: config.model !== "default" ? config.model : null,
          effort: config.effort !== "default" ? config.effort : null,
          mode: config.mode !== "default" ? config.mode : null,
          sessionId: sid,
          resume: res,
          allowedTools: tools.length ? tools : null,
        });
      } catch (e) {
        setError(String(e));
        setIsLoading(false);
        setActivity(null);
        setThinkingOutput("");
      }
    },
    [directory, config, onSessionStarted]
  );

  // Prepend any file-tree selection as a context preamble (relative paths).
  const buildFullMessage = useCallback(
    (text: string) => {
      if (contextFiles && contextFiles.length) {
        const rel = (p: string) => (p.startsWith(directory + "/") ? p.slice(directory.length + 1) : p);
        const list = contextFiles.map((f) => `- ${rel(f)}`).join("\n");
        return `Context files:\n${list}\n\n${text}`;
      }
      return text;
    },
    [contextFiles, directory]
  );

  const handleSend = useCallback(() => {
    if (!input.trim()) return;
    const text = input.trim();
    setInput("");
    // If a stream is in flight, queue it instead of blocking; it dispatches
    // automatically when the current run finishes.
    if (isLoading) {
      setQueue((q) => [...q, text]);
      return;
    }
    const full = buildFullMessage(text);
    onMessageSent?.({ role: "user", content: full });
    void runStream(full, true, allowedTools, true);
  }, [input, isLoading, allowedTools, onMessageSent, runStream, buildFullMessage]);

  // "Send now": interrupt the running stream and immediately dispatch a queued
  // message, keeping the rest of the queue intact. isLoading stays true across
  // the swap so the queue-drain effect doesn't fire, and the cancelled run's
  // "done" is swallowed via ignoreDonesRef.
  const sendNow = useCallback(
    async (index: number) => {
      const msg = queue[index];
      if (msg === undefined) return;
      setQueue((q) => q.filter((_, j) => j !== index));
      ignoreDonesRef.current += 1;
      try {
        await invoke("cancel_stream", { sessionId: activeSessionIdRef.current || null });
      } catch {
        // ignore
      }
      void runStream(buildFullMessage(msg), true, allowedTools, true);
    },
    [queue, allowedTools, runStream, buildFullMessage]
  );

  // Drain the queue: when the stream goes idle, dispatch the next queued message.
  useEffect(() => {
    if (isLoading) {
      dispatchingRef.current = false;
      return;
    }
    if (queue.length === 0 || dispatchingRef.current) return;
    dispatchingRef.current = true;
    const next = queue[0];
    setQueue((q) => q.slice(1));
    void runStream(buildFullMessage(next), true, allowedTools, true);
  }, [isLoading, queue, allowedTools, runStream, buildFullMessage]);

  const handleCancel = useCallback(async () => {
    try {
      await invoke("cancel_stream", { sessionId: activeSessionIdRef.current || null });
    } catch {
      // ignore
    }
    setIsLoading(false);
    setActivity(null);
    setThinkingOutput("");
    setToolCalls([]);
    // Stopping halts the whole run, including anything queued behind it.
    setQueue([]);
  }, []);

  // Auto-scroll stream log
  useEffect(() => {
    if (streamLogRef.current) {
      streamLogRef.current.scrollTop = streamLogRef.current.scrollHeight;
    }
  }, [thinkingOutput, toolCalls]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const formatTime = (ts?: string) => {
    if (!ts) return "";
    try {
      const d = new Date(ts);
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  };

  const formatTokens = (n?: number) => {
    if (n == null) return "";
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return `${n}`;
  };

  const fmtCost = (c: number) => (c >= 1 ? c.toFixed(2) : c.toFixed(3));

  const formatMinute = (ts?: string) => {
    if (!ts) return "";
    try {
      const d = new Date(ts);
      return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}_${d.getHours()}:${d.getMinutes()}`;
    } catch {
      return "";
    }
  };

  interface MessageGroup {
    role: string;
    contents: string[];
    timestamp?: string;
    model?: string;
    id?: string;
    tokens_used?: number;
    total_tokens?: number;
    context_tokens?: number;
  }

  const groupedMessages: MessageGroup[] = (() => {
    const groups: MessageGroup[] = [];
    for (const msg of messages) {
      const last = groups[groups.length - 1];
      const msgMin = formatMinute(msg.timestamp);
      const lastMin = formatMinute(last?.timestamp);
      if (last && last.role === msg.role && msgMin && lastMin && msgMin === lastMin) {
        last.contents.push(msg.content);
        last.timestamp = msg.timestamp;
        if (msg.id) last.id = msg.id;
        if (msg.model) last.model = msg.model;
        if (msg.tokens_used != null) last.tokens_used = msg.tokens_used;
        if (msg.total_tokens != null) last.total_tokens = msg.total_tokens;
        if (msg.context_tokens != null) last.context_tokens = msg.context_tokens;
      } else {
        groups.push({
          role: msg.role,
          contents: [msg.content],
          timestamp: msg.timestamp,
          model: msg.model,
          id: msg.id,
          tokens_used: msg.tokens_used,
          total_tokens: msg.total_tokens,
          context_tokens: msg.context_tokens,
        });
      }
    }
    return groups;
  })();

  const renderStreamLog = () => {
    if (!isLoading) return null;

    // The spinner + label stays visible the whole time the agent is working —
    // and the live thinking text streams below it, the way the CLI shows it.
    let label = "Working…";
    if (activity) {
      switch (activity.type) {
        case "thinking": label = "Thinking…"; break;
        case "tool_use": label = activity.toolCount && activity.toolCount > 1
          ? `Using ${activity.toolCount} tools: ${activity.toolName}`
          : `Using ${activity.toolName || "tool"}…`; break;
        case "responding": label = "Responding…"; break;
      }
    }

    const hasDetail = thinkingOutput.length > 0 || toolCalls.length > 0 || statusLog.length > 0;
    return (
      <div className="stream-status">
        <div className="stream-activity">
          <Ouroboros />
          <span className="stream-activity-label">{apiNotice ? "Waiting on API…" : label}</span>
        </div>
        {hasDetail && (
          <div className="stream-detail" ref={streamLogRef}>
            {thinkingOutput && <div className="stream-thinking">{thinkingOutput}</div>}
            {toolCalls.length > 0 && <div className="stream-log">{toolCalls.join("\n\n")}</div>}
            {statusLog.length > 0 && <div className="stream-stderr">{statusLog.join("\n")}</div>}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="chat-container">
      {onRefresh && (messages.length > 0 || sessionId) && (
        <button
          className="chat-refresh-btn"
          title="Reload this session from disk (pick up changes from another agent)"
          onClick={onRefresh}
          disabled={isLoading}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M23 4v6h-6" />
            <path d="M1 20v-6h6" />
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
          </svg>
        </button>
      )}

      <div className="chat-messages" ref={messagesContainerRef} onScroll={onMessagesScroll}>
        {messages.length === 0 && (
          <div className="chat-welcome">
            <div className="chat-welcome-icon">
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
            </div>
            <h3>Start a conversation</h3>
            <p>Type a message below to chat with Claude.</p>
          </div>
        )}

        {groupedMessages.map((group, idx) => {
          const isUser = group.role === "user";
          const displayName = isUser ? "You" : "Claude";
          const modelLabel = group.model && group.model !== "<synthetic>" ? group.model : null;
          const mergedContent = group.contents.join("\n\n");

          return (
            <div key={idx} className={`chat-message ${group.role}`}>
              <div className="chat-message-meta">
                <div className="chat-message-role">{displayName}</div>
                {modelLabel && (
                  <div className="chat-message-model">{modelLabel}</div>
                )}
                {(group.tokens_used != null || group.total_tokens != null) && (
                  <div className="chat-message-tokens">
                    {group.tokens_used != null && `${formatTokens(group.tokens_used)} tok`}
                    {group.total_tokens != null && group.tokens_used != null && ` / `}
                    {group.total_tokens != null && `${formatTokens(group.total_tokens)} total`}
                  </div>
                )}
                {group.timestamp && (
                  <div className="chat-message-time">{formatTime(group.timestamp)}</div>
                )}
              </div>
              <div className="chat-message-body">
                <div className="chat-message-content">
                  {isUser ? (
                    mergedContent.split("\n").map((line, i) => (
                      <p key={i}>{line || " "}</p>
                    ))
                  ) : (
                    <Markdown>{mergedContent}</Markdown>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {isLoading && groupedMessages[groupedMessages.length - 1]?.role !== "assistant" && !activity && (
          <div className="chat-message assistant">
            <div className="chat-message-meta">
              <div className="chat-message-role">Claude</div>
            </div>
            <div className="chat-message-body">
              <div className="chat-message-content">
                <div className="typing-indicator">
                  <span></span>
                  <span></span>
                  <span></span>
                </div>
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
        {showScrollBtn && (
          <button className="chat-scroll-btn" title="Scroll to bottom" onClick={scrollToBottom}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <polyline points="19 12 12 19 5 12" />
            </svg>
          </button>
        )}
      </div>

      {error && <div className="chat-error">{error}</div>}

      {usageSummary && (usageSummary.fiveH || usageSummary.weekly) && (
        <div
          className="chat-session-tokens"
          title="Tokens + cost spent through Claudia in each rolling window. Counts only this app's usage (not Claude Code / claude.ai); cost uses the CLI's own figure. The 5-hour window is anchored to the real reset; weekly is approximate unless the CLI reports it."
        >
          {usageSummary.fiveH && (
            <span>
              5h: {formatTokens(usageSummary.fiveH.tokens)} tok · ${fmtCost(usageSummary.fiveH.cost)}
              {usageSummary.fiveH.resetLabel ? ` · resets ${usageSummary.fiveH.resetLabel}` : ""}
            </span>
          )}
          {usageSummary.weekly && (
            <span className="chat-session-tokens-cost">
              Week{usageSummary.weekly.approx ? "≈" : ""}: {formatTokens(usageSummary.weekly.tokens)} tok · $
              {fmtCost(usageSummary.weekly.cost)}
            </span>
          )}
        </div>
      )}

      <div className="chat-input-area">
        {apiNotice && (
          <div className="api-notice">
            <span className="api-notice-ico">⚠</span>
            <span className="api-notice-text">{apiNotice}</span>
            <button className="api-notice-dismiss" title="Dismiss" onClick={() => setApiNotice(null)}>
              ×
            </button>
          </div>
        )}
        {renderStreamLog()}
        {contextFiles && contextFiles.length > 0 && (
          <div className="context-chip" title={contextFiles.join("\n")}>
            <span>📎 {contextFiles.length} file{contextFiles.length > 1 ? "s" : ""} as context</span>
            {onClearContext && (
              <button className="context-chip-clear" title="Clear context selection" onClick={onClearContext}>
                ×
              </button>
            )}
          </div>
        )}
        <div className="chat-config-bar">
          <Dropdown
            variant="dd-model"
            title="Model"
            value={config.model}
            options={modelOptions}
            onChange={(v) => onConfigChange({ model: v })}
          />
          <Dropdown
            variant="dd-effort"
            title="Reasoning effort"
            value={config.effort}
            options={effortOptions}
            onChange={(v) => onConfigChange({ effort: v })}
          />
          <Dropdown
            variant="dd-mode"
            title="Permission mode"
            value={config.mode}
            options={modeOptions}
            onChange={(v) => onConfigChange({ mode: v })}
          />
          <button className="chat-perms-btn" title="Allowed tools & rules" onClick={onOpenPermissions}>
            🔒{permsCount > 0 ? ` ${permsCount}` : ""}
          </button>
        </div>
        {queue.length > 0 && (
          <div className="queue-list">
            {queue.map((q, i) => (
              <div key={i} className="queue-item" title={q}>
                <span className="queue-item-badge">⏱ {i + 1}</span>
                <span className="queue-item-text">{q}</span>
                {i === 0 && (
                  <button
                    className="queue-item-now"
                    title="Send now — interrupt the current message"
                    onClick={() => sendNow(0)}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="5 4 15 12 5 20" />
                      <line x1="19" y1="5" x2="19" y2="19" />
                    </svg>
                    Now
                  </button>
                )}
                <button
                  className="queue-item-remove"
                  title="Remove from queue"
                  onClick={() => setQueue((prev) => prev.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="chat-input-row">
          <textarea
            ref={inputRef}
            className="chat-input"
            placeholder={isLoading ? "Queue a message… (Enter to queue)" : "Message Claude..."}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={1}
          />
          {isLoading ? (
            <button className="chat-send-btn chat-stop-btn" onClick={handleCancel} title="Stop">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          ) : (
            <button
              className="chat-send-btn"
              onClick={handleSend}
              disabled={!input.trim()}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="22" y1="2" x2="11" y2="13" />
                <polygon points="22 2 15 22 11 13 2 9 22 2" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
