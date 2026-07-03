// Lightweight line diff (LCS) + a renderer, used for diff-gated tool approval.

export type DiffLine = { type: "add" | "del" | "ctx"; text: string };

export function lineDiff(oldStr: string, newStr: string): DiffLine[] {
  const a = oldStr.length ? oldStr.split("\n") : [];
  const b = newStr.length ? newStr.split("\n") : [];
  const n = a.length;
  const m = b.length;
  // Guard against pathologically large inputs — just show full replace.
  if (n * m > 4_000_000) {
    return [
      ...a.map((t) => ({ type: "del" as const, text: t })),
      ...b.map((t) => ({ type: "add" as const, text: t })),
    ];
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: "del", text: a[i] });
      i++;
    } else {
      out.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: "del", text: a[i++] });
  while (j < m) out.push({ type: "add", text: b[j++] });
  return out;
}

export interface ToolDiff {
  fileName?: string;
  blocks: { oldStr: string; newStr: string }[];
}

// Extract a diffable view from a file-editing tool's input, or null otherwise.
export function toolDiff(toolName: string, input: any): ToolDiff | null {
  if (!input || typeof input !== "object") return null;
  switch (toolName) {
    case "Write":
      return { fileName: input.file_path, blocks: [{ oldStr: "", newStr: String(input.content ?? "") }] };
    case "Edit":
      return {
        fileName: input.file_path,
        blocks: [{ oldStr: String(input.old_string ?? ""), newStr: String(input.new_string ?? "") }],
      };
    case "MultiEdit":
      if (Array.isArray(input.edits)) {
        return {
          fileName: input.file_path,
          blocks: input.edits.map((e: any) => ({
            oldStr: String(e.old_string ?? ""),
            newStr: String(e.new_string ?? ""),
          })),
        };
      }
      return null;
    case "NotebookEdit":
      return {
        fileName: input.notebook_path,
        blocks: [{ oldStr: String(input.old_source ?? ""), newStr: String(input.new_source ?? "") }],
      };
    default:
      return null;
  }
}

export function DiffView({ diff }: { diff: ToolDiff }) {
  return (
    <div className="diff-view">
      {diff.fileName && <div className="diff-file">{diff.fileName}</div>}
      {diff.blocks.map((b, bi) => {
        const lines = lineDiff(b.oldStr, b.newStr);
        return (
          <pre key={bi} className="diff-block">
            {lines.map((l, i) => (
              <div key={i} className={`diff-line diff-${l.type}`}>
                <span className="diff-gutter">{l.type === "add" ? "+" : l.type === "del" ? "-" : " "}</span>
                {l.text || " "}
              </div>
            ))}
          </pre>
        );
      })}
    </div>
  );
}
