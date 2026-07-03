import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Chat, { ChatMessage, UsageSummary, UsageWindow, UsageEvent, RateLimitInfo } from "./Chat";
import FileTree from "./FileTree";
import { toolDiff, DiffView } from "./Diff";
import DocViewer, { OpenDoc } from "./DocViewer";
import "./App.css";

interface ClaudeSessionInfo {
  session_id: string;
  name?: string;
  directory: string;
  created_at?: string;
}

interface SelectOption {
  label: string;
  value: string;
}

// Model / effort / mode — scoped to the open session, not global.
interface Config {
  model: string;
  effort: string;
  mode: string;
}

// One open directory = one tab, with its own session list + chat state.
interface Tab {
  id: string;
  directory: string;
  sessions: ClaudeSessionInfo[];
  selectedSessionId: string; // highlighted in the sidebar
  loadedSessionId: string; // transcript loaded into the Chat instance
  chatKey: number; // bumped to force a fresh Chat on explicit navigation
  chatMessages: ChatMessage[];
  visibleSessionCount: number;
  config: Config; // config for the session currently open in this tab
  contextFiles: string[]; // file-tree selection sent as context on next send
}

const CONFIG_STORAGE_KEY = "claudia.config"; // seed config for new chats (last used)
const SESSION_CONFIGS_KEY = "claudia.sessionConfigs"; // per-session id -> Config
const ALLOWED_TOOLS_KEY = "claudia.allowedTools";

function loadConfig(): Config {
  try {
    const saved = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (saved) return JSON.parse(saved);
  } catch {
    // ignore malformed storage
  }
  return { model: "default", effort: "default", mode: "default" };
}

function loadSessionConfigs(): Record<string, Config> {
  try {
    const s = localStorage.getItem(SESSION_CONFIGS_KEY);
    if (s) return JSON.parse(s);
  } catch {
    // ignore
  }
  return {};
}

// ---- Session documents (files Claude wrote, listed in the sidebar) ----
const SESSION_DOCS_KEY = "claudia.sessionDocs";

interface DocEntry {
  path: string;
  name: string;
  ext: string;
  ts: number;
}

function loadSessionDocs(): Record<string, DocEntry[]> {
  try {
    const s = localStorage.getItem(SESSION_DOCS_KEY);
    if (s) return JSON.parse(s);
  } catch {
    // ignore
  }
  return {};
}

// Extensions we can render as text; everything else is listed but not openable.
const TEXT_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "text", "rst", "html", "htm", "xml", "svg",
  "css", "scss", "sass", "less", "js", "jsx", "mjs", "cjs", "ts", "tsx", "json",
  "json5", "yml", "yaml", "toml", "ini", "cfg", "conf", "env", "properties",
  "py", "rs", "go", "java", "kt", "kts", "c", "h", "cc", "cpp", "hpp", "cs",
  "rb", "php", "sh", "bash", "zsh", "fish", "sql", "lua", "r", "pl", "swift",
  "dart", "vue", "svelte", "astro", "graphql", "gql", "proto", "csv", "tsv",
  "log", "diff", "patch", "gitignore", "dockerignore", "editorconfig",
  "makefile", "dockerfile", "license", "readme",
]);

function fileExt(name: string): string {
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
}
function isOpenable(name: string): boolean {
  const e = fileExt(name);
  return e ? TEXT_EXTS.has(e) : TEXT_EXTS.has(name.toLowerCase());
}

// ---- Rolling-window usage tracking (Claudia's own usage only) ----
const USAGE_LOG_KEY = "claudia.usageLog";
const LIMIT_INFO_KEY = "claudia.limitInfo";
const FIVE_H_MS = 5 * 3600 * 1000;
const WEEK_MS = 7 * 24 * 3600 * 1000;

interface LogEntry {
  t: number;
  i: number;
  o: number;
  cr: number;
  cost: number;
}
type LimitMap = Record<string, { resetsAt: number; status?: string }>; // resetsAt in ms

function loadUsageLog(): LogEntry[] {
  try {
    const s = localStorage.getItem(USAGE_LOG_KEY);
    if (s) return JSON.parse(s);
  } catch {
    // ignore
  }
  return [];
}
function loadLimitInfo(): LimitMap {
  try {
    const s = localStorage.getItem(LIMIT_INFO_KEY);
    if (s) return JSON.parse(s);
  } catch {
    // ignore
  }
  return {};
}

// Map the CLI's rateLimitType to our two canonical buckets.
function canonLimitType(t?: string): "five_hour" | "weekly" | null {
  const s = (t || "").toLowerCase();
  if (s.includes("hour")) return "five_hour";
  if (s.includes("day") || s.includes("week")) return "weekly";
  return null;
}

function fmtReset(resetMs: number, now: number): string {
  const d = resetMs - now;
  if (d <= 0) return "";
  const h = Math.floor(d / 3600000);
  const m = Math.floor((d % 3600000) / 60000);
  return h > 0 ? `${h}h${m}m` : `${m}m`;
}

// Sum Claudia's usage inside one window. Anchors to the real reset time when the
// CLI reported it; otherwise falls back to a rolling now-minus-duration window.
function windowStats(
  log: LogEntry[],
  info: { resetsAt: number } | undefined,
  durMs: number,
  now: number
): UsageWindow {
  let startMs: number;
  let resetMs: number;
  if (info?.resetsAt) {
    if (now >= info.resetsAt) {
      startMs = info.resetsAt; // window elapsed; new one began at the boundary
      resetMs = info.resetsAt + durMs;
    } else {
      startMs = info.resetsAt - durMs;
      resetMs = info.resetsAt;
    }
  } else {
    startMs = now - durMs;
    resetMs = now + durMs;
  }
  let tokens = 0;
  let cost = 0;
  for (const e of log) {
    if (e.t >= startMs) {
      tokens += e.i + e.o;
      cost += e.cost;
    }
  }
  return { tokens, cost, resetLabel: fmtReset(resetMs, now), approx: !info?.resetsAt };
}

// Tools the user chose to "always allow" — persisted so they survive restarts.
function loadAllowedTools(): string[] {
  try {
    const s = localStorage.getItem(ALLOWED_TOOLS_KEY);
    if (s) return JSON.parse(s);
  } catch {
    // ignore
  }
  return [];
}

function makeTab(id: string, directory: string, config: Config): Tab {
  return {
    id,
    directory,
    sessions: [],
    selectedSessionId: "",
    loadedSessionId: "",
    chatKey: 0,
    chatMessages: [],
    visibleSessionCount: 10,
    config,
    contextFiles: [],
  };
}

// Last path segment, for the tab label.
function baseName(dir: string): string {
  const parts = dir.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : dir;
}

// Compact, readable summary of a tool's input for the permission dialog.
function summarizeInput(input: any): string {
  if (input == null) return "";
  try {
    const s = typeof input === "string" ? input : JSON.stringify(input, null, 2);
    return s.length > 600 ? s.slice(0, 600) + "\n…" : s;
  } catch {
    return "";
  }
}

// Turn a model id/alias ("claude-opus-4-8", "opus") into a friendly label.
function prettyModel(id?: string): string | undefined {
  if (!id) return undefined;
  const s = id.toLowerCase();
  const fam = s.includes("opus")
    ? "Opus"
    : s.includes("sonnet")
    ? "Sonnet"
    : s.includes("haiku")
    ? "Haiku"
    : s.includes("fable")
    ? "Fable"
    : null;
  if (!fam) return id;
  const ver = s.match(/(\d+)-(\d+)/);
  return ver ? `${fam} ${ver[1]}.${ver[2]}` : fam;
}

function App() {
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);

  const [discoveredDirs, setDiscoveredDirs] = useState<string[]>([]);
  const [showDiscovery, setShowDiscovery] = useState<boolean>(false);

  const [models, setModels] = useState<SelectOption[]>([]);
  const [efforts, setEfforts] = useState<SelectOption[]>([]);
  const [modes, setModes] = useState<SelectOption[]>([]);
  const [defaultModel, setDefaultModel] = useState<string>("");

  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>("");
  // Seed config for new chats (remembers your last-used settings).
  const [defaultConfig, setDefaultConfig] = useState<Config>(loadConfig);
  // Per-session-id config, so reopening a session restores its settings.
  const [sessionConfigs, setSessionConfigs] = useState<Record<string, Config>>(loadSessionConfigs);
  const [allowedTools, setAllowedTools] = useState<string[]>(loadAllowedTools);
  const [showPerms, setShowPerms] = useState<boolean>(false);
  const [newRule, setNewRule] = useState<string>("");
  // Only one sidebar expanded at a time; the other shows as a thin rail.
  const [openSidebar, setOpenSidebar] = useState<"sessions" | "files" | null>("sessions");
  // Rolling-window usage state.
  const [usageLog, setUsageLog] = useState<LogEntry[]>(loadUsageLog);
  const [limitInfo, setLimitInfo] = useState<LimitMap>(loadLimitInfo);
  const [nowTick, setNowTick] = useState<number>(0);
  // Documents Claude wrote, keyed by session id; plus the doc open in the modal.
  const [sessionDocs, setSessionDocs] = useState<Record<string, DocEntry[]>>(loadSessionDocs);
  const [openDoc, setOpenDoc] = useState<OpenDoc | null>(null);
  const [pendingPermission, setPendingPermission] = useState<{
    request_id: string;
    tool_name: string;
    input: any;
  } | null>(null);

  // Keep live refs so global listeners / stable callbacks read fresh values.
  const tabsRef = useRef<Tab[]>(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  const defaultConfigRef = useRef<Config>(defaultConfig);
  useEffect(() => {
    defaultConfigRef.current = defaultConfig;
  }, [defaultConfig]);
  const sessionConfigsRef = useRef<Record<string, Config>>(sessionConfigs);
  useEffect(() => {
    sessionConfigsRef.current = sessionConfigs;
  }, [sessionConfigs]);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeDocs = activeTab ? sessionDocs[activeTab.selectedSessionId] || [] : [];
  const sessionNameFor = (sid: string): string => {
    if (!sid) return "New Chat";
    const cs = activeTab?.sessions.find((s) => s.session_id === sid);
    return cs?.name || sid.slice(0, 8);
  };
  const openDocItem = (d: DocEntry) =>
    setOpenDoc({
      path: d.path,
      name: d.name,
      ext: d.ext,
      sessionName: sessionNameFor(activeTab?.selectedSessionId || ""),
    });

  // Best-effort desktop notification (only when the window isn't focused).
  const notify = useCallback((title: string, body: string) => {
    try {
      if (typeof Notification === "undefined") return;
      if (document.hasFocus()) return;
      if (Notification.permission === "granted") new Notification(title, { body });
    } catch {
      // ignore
    }
  }, []);

  const showMessage = useCallback((msg: string) => {
    setMessage(msg);
    setError("");
    setTimeout(() => setMessage(""), 4000);
  }, []);

  const showError = useCallback((err: string) => {
    setError(err);
    setMessage("");
    setTimeout(() => setError(""), 6000);
  }, []);

  const updateTab = useCallback((tabId: string, partial: Partial<Tab>) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...partial } : t)));
  }, []);

  const refreshSessionsForTab = useCallback(async (tabId: string, dir: string) => {
    try {
      const data = await invoke<ClaudeSessionInfo[]>("list_claude_sessions", { directory: dir });
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, sessions: data } : t)));
    } catch {
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, sessions: [] } : t)));
    }
  }, []);

  const handleActivateTab = useCallback(
    async (tabId: string) => {
      setActiveTabId(tabId);
      const t = tabsRef.current.find((x) => x.id === tabId);
      if (t) {
        try {
          await invoke("set_current_directory", { directory: t.directory });
        } catch {
          // ignore
        }
        refreshSessionsForTab(tabId, t.directory);
      }
    },
    [refreshSessionsForTab]
  );

  // Open a directory: focus its existing tab, or create a new one.
  const openDirectoryInTab = useCallback(
    async (dir: string) => {
      // Pre-trust the folder (sets hasTrustDialogAccepted in ~/.claude.json) so
      // headless runs never hit the workspace-trust prompt.
      try {
        const newlyTrusted = await invoke<boolean>("trust_directory", { path: dir });
        if (newlyTrusted) showMessage(`Trusted directory: ${dir}`);
      } catch {
        // ignore — trust is best-effort
      }
      const existing = tabsRef.current.find((t) => t.directory === dir);
      if (existing) {
        await handleActivateTab(existing.id);
        return;
      }
      const id = crypto.randomUUID();
      setTabs((prev) => [...prev, makeTab(id, dir, defaultConfigRef.current)]);
      setActiveTabId(id);
      try {
        await invoke("set_current_directory", { directory: dir });
      } catch {
        // ignore
      }
      refreshSessionsForTab(id, dir);
    },
    [handleActivateTab, refreshSessionsForTab, showMessage]
  );

  // Load saved directory on mount (becomes the first tab)
  useEffect(() => {
    (async () => {
      try {
        const savedDir = await invoke<string | null>("get_current_directory");
        if (savedDir) {
          const id = crypto.randomUUID();
          setTabs([makeTab(id, savedDir, defaultConfigRef.current)]);
          setActiveTabId(id);
          invoke("trust_directory", { path: savedDir }).catch(() => {});
          refreshSessionsForTab(id, savedDir);
        }
      } catch {
        // ignore
      }
    })();
  }, [refreshSessionsForTab]);

  // Load selector options + the real configured default model
  useEffect(() => {
    (async () => {
      try {
        setModels(await invoke<SelectOption[]>("get_available_models"));
        setEfforts(await invoke<SelectOption[]>("get_effort_levels"));
        setModes(await invoke<SelectOption[]>("get_permission_modes"));
        const dm = await invoke<string | null>("get_default_model");
        if (dm) setDefaultModel(dm);
      } catch {
        // ignore
      }
    })();
  }, []);

  // Persist the seed config (last used) + per-session configs across restarts
  useEffect(() => {
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(defaultConfig));
    } catch {
      // ignore
    }
  }, [defaultConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(SESSION_CONFIGS_KEY, JSON.stringify(sessionConfigs));
    } catch {
      // ignore
    }
  }, [sessionConfigs]);

  // Persist the "always allow" tool list across restarts
  useEffect(() => {
    try {
      localStorage.setItem(ALLOWED_TOOLS_KEY, JSON.stringify(allowedTools));
    } catch {
      // ignore
    }
  }, [allowedTools]);

  // Persist + refresh rolling-window usage.
  useEffect(() => {
    try {
      localStorage.setItem(USAGE_LOG_KEY, JSON.stringify(usageLog));
    } catch {
      // ignore
    }
  }, [usageLog]);
  useEffect(() => {
    try {
      localStorage.setItem(LIMIT_INFO_KEY, JSON.stringify(limitInfo));
    } catch {
      // ignore
    }
  }, [limitInfo]);
  // Tick once a minute so window totals/countdowns refresh as time passes.
  useEffect(() => {
    const id = setInterval(() => setNowTick((n) => n + 1), 60000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(SESSION_DOCS_KEY, JSON.stringify(sessionDocs));
    } catch {
      // ignore
    }
  }, [sessionDocs]);

  const registerDoc = useCallback((d: { sessionId: string; path: string }) => {
    if (!d.sessionId || !d.path) return;
    const name = d.path.split("/").filter(Boolean).pop() || d.path;
    const ext = fileExt(name);
    setSessionDocs((prev) => {
      const list = prev[d.sessionId] || [];
      const without = list.filter((x) => x.path !== d.path); // dedupe by path
      return { ...prev, [d.sessionId]: [...without, { path: d.path, name, ext, ts: Date.now() }] };
    });
  }, []);

  const recordUsage = useCallback((u: UsageEvent) => {
    const now = Date.now();
    const entry: LogEntry = { t: now, i: u.input, o: u.output, cr: u.cacheRead, cost: u.cost };
    const cutoff = now - (WEEK_MS + 24 * 3600 * 1000); // keep ~8 days
    setUsageLog((prev) => [...prev.filter((e) => e.t >= cutoff), entry]);
  }, []);

  const updateLimit = useCallback((info: RateLimitInfo) => {
    const key = canonLimitType(info.rateLimitType);
    if (!key || !info.resetsAt) return;
    setLimitInfo((prev) => ({ ...prev, [key]: { resetsAt: info.resetsAt! * 1000, status: info.status } }));
  }, []);

  const usageSummary = useMemo<UsageSummary>(() => {
    const now = Date.now();
    void nowTick; // recompute on tick
    return {
      fiveH: windowStats(usageLog, limitInfo.five_hour, FIVE_H_MS, now),
      weekly: windowStats(usageLog, limitInfo.weekly, WEEK_MS, now),
    };
  }, [usageLog, limitInfo, nowTick]);

  const allowTool = useCallback((tool: string) => {
    setAllowedTools((prev) => Array.from(new Set([...prev, tool])));
  }, []);

  const revokeTool = useCallback((tool: string) => {
    setAllowedTools((prev) => prev.filter((t) => t !== tool));
  }, []);

  // Change the open session's config: update the tab, remember it as the seed
  // for future new chats, and (if a real session is open) persist it per-session.
  const applyConfig = useCallback((tab: Tab, patch: Partial<Config>) => {
    const cfg = { ...tab.config, ...patch };
    setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, config: cfg } : t)));
    setDefaultConfig(cfg);
    if (tab.selectedSessionId) {
      setSessionConfigs((sc) => ({ ...sc, [tab.selectedSessionId]: cfg }));
    }
  }, []);

  // Keep activeTabId valid as tabs come and go.
  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[0].id);
    }
  }, [tabs, activeTabId]);

  // Ask for notification permission once on startup.
  useEffect(() => {
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  // A finished stream may have created a new session — refresh every tab's list.
  useEffect(() => {
    const unlisten = listen<{ success?: boolean; session_id?: string }>("claude-stream-done", (event) => {
      for (const t of tabsRef.current) {
        refreshSessionsForTab(t.id, t.directory);
      }
      const sid = event.payload?.session_id;
      const tab = tabsRef.current.find((t) => t.selectedSessionId === sid);
      notify("Claude finished", tab ? `${baseName(tab.directory)} is ready` : "A session finished responding.");
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, [refreshSessionsForTab, notify]);

  // Live permission prompts from the in-app MCP server (any tab's stream).
  useEffect(() => {
    const un = listen<{ request_id: string; tool_name: string; input: any }>(
      "permission-request",
      (event) => {
        setPendingPermission(event.payload);
        notify("Permission needed", `Claude wants to use ${event.payload.tool_name}`);
      }
    );
    return () => {
      un.then((f) => f());
    };
  }, [notify]);

  // Shift+Tab cycles the permission mode; Ctrl+Tab cycles open tabs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      // Ctrl+Tab cycles open tabs.
      if (e.ctrlKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const cur = tabsRef.current;
        if (cur.length >= 2) {
          const idx = cur.findIndex((t) => t.id === activeTabId);
          const next = cur[(idx + (e.shiftKey ? cur.length - 1 : 1)) % cur.length];
          handleActivateTab(next.id);
        }
        return;
      }
      // Shift+Tab cycles permission mode. Always swallow it (before any guard)
      // so the webview can't run its native focus traversal instead.
      if (e.shiftKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const cur = tabsRef.current.find((t) => t.id === activeTabId);
        if (cur && modes.length > 0) {
          const idx = modes.findIndex((m) => m.value === cur.config.mode);
          const next = modes[(idx + 1) % modes.length];
          showMessage(`Mode: ${next.label}`);
          applyConfig(cur, { mode: next.value });
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [modes, showMessage, activeTabId, handleActivateTab, applyConfig]);

  const respondPermission = useCallback(
    async (behavior: "allow" | "deny", opts: { rememberTool?: boolean; addRule?: string } = {}) => {
      const p = pendingPermission;
      if (!p) return;
      setPendingPermission(null);
      if (behavior === "allow") {
        // Whole-tool "always allow" also registers server-side; a granular rule
        // only goes into the allow-list (it applies via --allowedTools next run).
        if (opts.rememberTool) allowTool(p.tool_name);
        if (opts.addRule) allowTool(opts.addRule);
      }
      try {
        await invoke("respond_permission", {
          requestId: p.request_id,
          behavior,
          remember: !!opts.rememberTool,
          toolName: p.tool_name,
        });
      } catch (e) {
        showError(String(e));
      }
    },
    [pendingPermission, allowTool, showError]
  );

  const toggleContextFile = useCallback(
    (path: string) => {
      if (!activeTab) return;
      const has = activeTab.contextFiles.includes(path);
      updateTab(activeTab.id, {
        contextFiles: has
          ? activeTab.contextFiles.filter((p) => p !== path)
          : [...activeTab.contextFiles, path],
      });
    },
    [activeTab, updateTab]
  );

  // Suggest a granular rule for a Bash command, e.g. "git status ..." -> Bash(git:*).
  const bashRuleSuggestion = (input: any): { prog: string; rule: string } | null => {
    const cmd = typeof input?.command === "string" ? input.command.trim() : "";
    if (!cmd) return null;
    const prog = cmd.split(/\s+/)[0];
    if (!prog || /[^a-zA-Z0-9._-]/.test(prog)) return null;
    return { prog, rule: `Bash(${prog}:*)` };
  };

  const handlePickDirectory = useCallback(async () => {
    setLoading(true);
    try {
      const dir = await invoke<string | null>("pick_directory");
      if (dir) {
        await openDirectoryInTab(dir);
        showMessage(`Opened: ${dir}`);
      }
    } catch (e) {
      showError(String(e));
    }
    setLoading(false);
  }, [openDirectoryInTab, showMessage, showError]);

  const handleDiscoverDirectories = useCallback(async () => {
    setLoading(true);
    try {
      const dirs = await invoke<string[]>("discover_claude_directories");
      setDiscoveredDirs(dirs);
      setShowDiscovery(true);
    } catch (e) {
      showError(String(e));
    }
    setLoading(false);
  }, [showError]);

  const handleSelectDiscoveredDir = useCallback(
    async (dir: string) => {
      setShowDiscovery(false);
      await openDirectoryInTab(dir);
      showMessage(`Opened: ${dir}`);
    },
    [openDirectoryInTab, showMessage]
  );

  const handleCloseTab = useCallback(
    (tabId: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      const cur = tabsRef.current;
      const idx = cur.findIndex((t) => t.id === tabId);
      const next = cur.filter((t) => t.id !== tabId);
      setTabs(next);
      if (tabId === activeTabId) {
        const fb = next[idx] || next[idx - 1] || next[0];
        setActiveTabId(fb ? fb.id : "");
        if (fb) invoke("set_current_directory", { directory: fb.directory }).catch(() => {});
      }
    },
    [activeTabId]
  );

  const handleSelectClaudeSession = useCallback(
    async (cs: ClaudeSessionInfo) => {
      const tabId = activeTabId;
      setLoading(true);
      try {
        const transcript = await invoke<ChatMessage[]>("load_claude_session_transcript", {
          directory: cs.directory,
          sessionId: cs.session_id,
        });
        const cfg = sessionConfigsRef.current[cs.session_id] || defaultConfigRef.current;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  selectedSessionId: cs.session_id,
                  loadedSessionId: cs.session_id,
                  chatMessages: transcript,
                  chatKey: t.chatKey + 1,
                  config: cfg,
                }
              : t
          )
        );
      } catch (e) {
        showError(String(e));
      }
      setLoading(false);
    },
    [activeTabId, showError]
  );

  const handleNewChat = useCallback(() => {
    const tabId = activeTabId;
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId
          ? {
              ...t,
              selectedSessionId: "",
              loadedSessionId: "",
              chatMessages: [],
              chatKey: t.chatKey + 1,
              config: defaultConfigRef.current,
            }
          : t
      )
    );
  }, [activeTabId]);

  const handleDeleteClaudeSession = useCallback(
    async (cs: ClaudeSessionInfo, e: React.MouseEvent) => {
      e.stopPropagation();
      const ok = window.confirm(
        `Delete session "${cs.name || cs.session_id.slice(0, 8)}"? This removes its transcript file.`
      );
      if (!ok) return;
      try {
        await invoke("delete_claude_session", { directory: cs.directory, sessionId: cs.session_id });
        setTabs((prev) =>
          prev.map((t) => {
            if (t.id !== activeTabId) return t;
            if (t.selectedSessionId !== cs.session_id) return t;
            return {
              ...t,
              selectedSessionId: "",
              loadedSessionId: "",
              chatMessages: [],
              chatKey: t.chatKey + 1,
            };
          })
        );
        await refreshSessionsForTab(activeTabId, cs.directory);
        showMessage("Session deleted");
      } catch (err) {
        showError(String(err));
      }
    },
    [activeTabId, refreshSessionsForTab, showMessage, showError]
  );

  // Reload a tab's open session from disk — picks up turns added by another
  // agent running in the same session elsewhere. Also refreshes the list.
  const handleRefreshSession = useCallback(
    async (tabId: string) => {
      const t = tabsRef.current.find((x) => x.id === tabId);
      if (!t) return;
      const sid = t.loadedSessionId || t.selectedSessionId;
      setLoading(true);
      try {
        if (sid) {
          const transcript = await invoke<ChatMessage[]>("load_claude_session_transcript", {
            directory: t.directory,
            sessionId: sid,
          });
          setTabs((prev) =>
            prev.map((x) =>
              x.id === tabId
                ? { ...x, loadedSessionId: sid, chatMessages: transcript, chatKey: x.chatKey + 1 }
                : x
            )
          );
        }
        await refreshSessionsForTab(tabId, t.directory);
        showMessage("Session refreshed");
      } catch (e) {
        showError(String(e));
      }
      setLoading(false);
    },
    [refreshSessionsForTab, showMessage, showError]
  );

  // A brand-new chat in a tab just got its session id — highlight it without
  // remounting that tab's Chat (so the live stream keeps flowing).
  const handleSessionStarted = useCallback(
    (tabId: string, sid: string) => {
      updateTab(tabId, { selectedSessionId: sid });
      const t = tabsRef.current.find((x) => x.id === tabId);
      if (t) setSessionConfigs((sc) => ({ ...sc, [sid]: t.config }));
    },
    [updateTab]
  );

  // Resolve concrete values to display instead of the bare word "Default".
  const sessionModel = [...(activeTab?.chatMessages || [])]
    .reverse()
    .find((m) => m.model && m.model !== "<synthetic>")?.model;
  const resolvedModel = prettyModel(defaultModel) || prettyModel(sessionModel) || "Auto";
  const relabelDefault = (opts: SelectOption[], label: string): SelectOption[] =>
    opts.map((o) => (o.value === "default" ? { ...o, label } : o));
  const modelOptions = relabelDefault(models, resolvedModel);
  const effortOptions = relabelDefault(efforts, "Auto");
  const modeOptions = relabelDefault(modes, "Normal");

  // Landing screen when no directory / tab is open
  if (tabs.length === 0) {
    return (
      <div className="app">
        <main className="main center">
          {loading && (
            <div className="loading-bar">
              <div className="loading-bar-inner" />
            </div>
          )}
          {message && <div className="alert alert-success">{message}</div>}
          {error && <div className="alert alert-error">{error}</div>}

          <div className="landing">
            <div className="landing-icon">
              <svg width="80" height="80" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
            </div>
            <h1 className="landing-title">Welcome to Claudia</h1>
            <p className="landing-subtitle">Choose a working directory to start using Claude Code.</p>

            <button className="btn btn-large btn-primary" onClick={handlePickDirectory}>
              <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor">
                <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z" />
                <path d="M7.646 1.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1-.708.708L8.5 2.707V11.5a.5.5 0 0 1-1 0V2.707L5.354 4.854a.5.5 0 1 1-.708-.708l3-3z" />
              </svg>
              Choose Directory
            </button>

            <button className="btn btn-large btn-secondary" onClick={handleDiscoverDirectories} style={{ marginTop: 12 }}>
              Discover Claude Projects
            </button>

            {showDiscovery && (
              <div className="discovery-panel">
                <h3>Discovered Projects</h3>
                {discoveredDirs.length === 0 ? (
                  <p className="discovery-empty">No Claude projects found on this system.</p>
                ) : (
                  <ul className="discovery-list">
                    {discoveredDirs.map((dir) => (
                      <li key={dir} className="discovery-item" onClick={() => handleSelectDiscoveredDir(dir)}>
                        <code>{dir}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </main>

        <footer className="statusbar">
          <div className="statusbar-left">Claudia</div>
          <div className="statusbar-right">No directory selected</div>
        </footer>
      </div>
    );
  }

  // Main screen
  return (
    <div className="app">
      <main className="main-chat">
        {loading && (
          <div className="loading-bar">
            <div className="loading-bar-inner" />
          </div>
        )}
        {message && <div className="alert alert-success" style={{ margin: "10px 12px 0" }}>{message}</div>}
        {error && <div className="alert alert-error" style={{ margin: "10px 12px 0" }}>{error}</div>}

        {/* Directory tabs */}
        <div className="tab-bar">
          {tabs.map((t) => (
            <div
              key={t.id}
              className={`tab ${t.id === activeTabId ? "active" : ""}`}
              role="button"
              tabIndex={0}
              title={t.directory}
              onClick={() => handleActivateTab(t.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleActivateTab(t.id);
                }
              }}
            >
              <span className="tab-label">{baseName(t.directory)}</span>
              <button className="tab-close" title="Close tab" onClick={(e) => handleCloseTab(t.id, e)}>
                ×
              </button>
            </div>
          ))}
          <button className="tab-add" title="Open another directory" onClick={handlePickDirectory}>
            +
          </button>
        </div>

        <div className="chat-layout">
          {/* Sessions sidebar (collapsible — only one open at a time) */}
          {openSidebar === "sessions" ? (
          <div className="claude-sessions-panel">
            <div className="claude-sessions-header">
              <span>Claude Sessions</span>
              <button className="sidebar-collapse" title="Collapse" onClick={() => setOpenSidebar(null)}>
                «
              </button>
            </div>
            <div className="claude-sessions-list">
              <div
                className={`claude-session-item ${activeTab && !activeTab.selectedSessionId ? "active" : ""}`}
                role="button"
                tabIndex={0}
                onClick={handleNewChat}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleNewChat();
                  }
                }}
              >
                <div className="claude-session-name">+ New Chat</div>
              </div>
              {(activeTab?.sessions || []).slice(0, activeTab?.visibleSessionCount ?? 10).map((cs) => (
                <div
                  key={cs.session_id}
                  className={`claude-session-item ${activeTab?.selectedSessionId === cs.session_id ? "active" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleSelectClaudeSession(cs)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleSelectClaudeSession(cs);
                    }
                  }}
                >
                  <div className="claude-session-row">
                    <div className="claude-session-name">{cs.name || cs.session_id.slice(0, 8)}</div>
                    <button
                      className="claude-session-delete"
                      title="Delete session"
                      onClick={(e) => handleDeleteClaudeSession(cs, e)}
                    >
                      ×
                    </button>
                  </div>
                  <div className="claude-session-meta">
                    {cs.created_at && new Date(cs.created_at).toLocaleDateString()}
                  </div>
                </div>
              ))}
              {activeTab && activeTab.visibleSessionCount < activeTab.sessions.length && (
                <div
                  className="claude-session-load-more"
                  onClick={() => updateTab(activeTab.id, { visibleSessionCount: activeTab.visibleSessionCount + 10 })}
                >
                  Load more ({activeTab.sessions.length - activeTab.visibleSessionCount} remaining)
                </div>
              )}
              {activeTab && activeTab.sessions.length === 0 && (
                <div className="claude-sessions-empty">No Claude sessions found for this directory.</div>
              )}
            </div>

            {/* Documents for the open session (bottom half) */}
            <div className="session-docs">
              <div className="session-docs-header">
                Documents{activeDocs.length > 0 ? ` (${activeDocs.length})` : ""}
              </div>
              <div className="session-docs-list">
                {activeDocs.length === 0 ? (
                  <div className="session-docs-empty">No documents in this session yet.</div>
                ) : (
                  activeDocs.map((d) => {
                    const openable = isOpenable(d.name);
                    return (
                      <div
                        key={d.path}
                        className={`session-doc-item ${openable ? "openable" : "readonly"}`}
                        role={openable ? "button" : undefined}
                        tabIndex={openable ? 0 : undefined}
                        title={openable ? d.path : `${d.path}\n(not a text file — can't preview)`}
                        onClick={openable ? () => openDocItem(d) : undefined}
                        onKeyDown={
                          openable
                            ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openDocItem(d);
                                }
                              }
                            : undefined
                        }
                      >
                        <span className="session-doc-name">{d.name}</span>
                        {d.ext && <span className="session-doc-ext">{d.ext}</span>}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
          ) : (
            <button className="sidebar-rail" title="Open sessions" onClick={() => setOpenSidebar("sessions")}>
              <span className="rail-icon">🗨</span>
              <span className="rail-label">Sessions</span>
            </button>
          )}

          {/* File-tree sidebar (collapsible) */}
          {activeTab &&
            (openSidebar === "files" ? (
              <FileTree
                key={activeTab.id}
                directory={activeTab.directory}
                selected={activeTab.contextFiles}
                onToggleSelect={toggleContextFile}
                onCollapse={() => setOpenSidebar(null)}
              />
            ) : (
              <button className="sidebar-rail" title="Open files" onClick={() => setOpenSidebar("files")}>
                <span className="rail-icon">🗂</span>
                <span className="rail-label">Files</span>
              </button>
            ))}

          {/* Main chat area — every tab stays mounted so background streams keep running */}
          <div className="chat-main">
            {tabs.map((t) => (
              <div
                key={t.id}
                className="chat-pane"
                style={{ display: t.id === activeTabId ? "flex" : "none" }}
              >
                <Chat
                  key={`${t.id}-${t.chatKey}`}
                  directory={t.directory}
                  sessionId={t.loadedSessionId || undefined}
                  initialMessages={t.chatMessages}
                  allowedTools={allowedTools}
                  onSessionStarted={(sid) => handleSessionStarted(t.id, sid)}
                  onRefresh={() => handleRefreshSession(t.id)}
                  contextFiles={t.contextFiles}
                  onClearContext={() => updateTab(t.id, { contextFiles: [] })}
                  config={t.config}
                  modelOptions={modelOptions}
                  effortOptions={effortOptions}
                  modeOptions={modeOptions}
                  onConfigChange={(patch) => applyConfig(t, patch)}
                  onOpenPermissions={() => setShowPerms(true)}
                  permsCount={allowedTools.length}
                  onUsage={recordUsage}
                  onRateLimit={updateLimit}
                  usageSummary={usageSummary}
                  onDocument={registerDoc}
                />
              </div>
            ))}
          </div>
        </div>

        {showPerms && (
          <div className="perm-overlay" onClick={() => setShowPerms(false)}>
            <div className="perm-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="perm-title">Allowed tools &amp; rules</div>
              <div className="perm-subtitle">
                Tools/patterns allowed without prompting. Use a bare tool name (<code>Edit</code>) or a
                granular rule like <code>Bash(git:*)</code> or <code>Read(src/**)</code>.
              </div>
              {allowedTools.length === 0 ? (
                <div className="perms-empty">No tools are always-allowed yet.</div>
              ) : (
                <ul className="perms-list">
                  {allowedTools.map((t) => (
                    <li key={t} className="perms-item">
                      <span className="perms-tool">{t}</span>
                      <button
                        className="perms-revoke"
                        title={`Stop always-allowing ${t}`}
                        onClick={() => revokeTool(t)}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <form
                className="perms-add"
                onSubmit={(e) => {
                  e.preventDefault();
                  const r = newRule.trim();
                  if (r) {
                    allowTool(r);
                    setNewRule("");
                  }
                }}
              >
                <input
                  className="perms-add-input"
                  placeholder="Add a rule, e.g. Bash(npm run test:*)"
                  value={newRule}
                  onChange={(e) => setNewRule(e.target.value)}
                />
                <button type="submit" className="perm-btn perm-allow-once" disabled={!newRule.trim()}>
                  Add
                </button>
              </form>
              <div className="perm-actions">
                {allowedTools.length > 0 && (
                  <button className="perm-btn perm-deny" onClick={() => setAllowedTools([])}>
                    Clear all
                  </button>
                )}
                <button className="perm-btn perm-allow-once" onClick={() => setShowPerms(false)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Live permission prompt (from any tab's stream) */}
        {pendingPermission && (() => {
          const diff = toolDiff(pendingPermission.tool_name, pendingPermission.input);
          const bash = pendingPermission.tool_name === "Bash" ? bashRuleSuggestion(pendingPermission.input) : null;
          return (
            <div className="perm-overlay">
              <div className="perm-dialog">
                <div className="perm-title">Permission required</div>
                <div className="perm-subtitle">
                  Claude wants to use <strong>{pendingPermission.tool_name}</strong>:
                </div>
                <div className="perm-list">
                  <div className="perm-item">
                    <div className="perm-tool">{pendingPermission.tool_name}</div>
                    {diff ? (
                      <DiffView diff={diff} />
                    ) : (
                      pendingPermission.input != null && (
                        <pre className="perm-input">{summarizeInput(pendingPermission.input)}</pre>
                      )
                    )}
                  </div>
                </div>
                <div className="perm-actions">
                  <button className="perm-btn perm-deny" onClick={() => respondPermission("deny")}>Deny</button>
                  <button className="perm-btn perm-allow-once" onClick={() => respondPermission("allow")}>Allow once</button>
                  {bash && (
                    <button
                      className="perm-btn perm-allow-once"
                      title={`Always allow ${bash.rule}`}
                      onClick={() => respondPermission("allow", { addRule: bash.rule })}
                    >
                      Always allow {bash.prog}
                    </button>
                  )}
                  <button className="perm-btn perm-allow" onClick={() => respondPermission("allow", { rememberTool: true })}>
                    Always allow {pendingPermission.tool_name}
                  </button>
                </div>
                <div className="perm-hint">
                  {bash
                    ? `“Always allow ${bash.prog}” adds ${bash.rule} (applies on the next run).`
                    : "“Always allow” remembers this tool for future calls."}
                </div>
              </div>
            </div>
          );
        })()}

        {openDoc && <DocViewer doc={openDoc} onClose={() => setOpenDoc(null)} />}
      </main>
    </div>
  );
}

export default App;
