import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import Markdown, { highlightToHtml, langFromExt } from "./Markdown";

export interface OpenDoc {
  path: string;
  name: string;
  ext: string;
  sessionName: string;
}

export default function DocViewer({ doc, onClose }: { doc: OpenDoc; onClose: () => void }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setContent(null);
    invoke<string>("read_file", { path: doc.path })
      .then((c) => {
        if (!cancelled) {
          setContent(c);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(String(e));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [doc.path]);

  // Close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const isMd = /^(md|markdown|mdx)$/i.test(doc.ext);

  return (
    <div className="doc-overlay" onClick={onClose}>
      <div className="doc-modal" onClick={(e) => e.stopPropagation()}>
        <div className="doc-modal-header">
          <div className="doc-modal-titles">
            <span className="doc-modal-name">📄 {doc.name}</span>
            <span className="doc-modal-session">session “{doc.sessionName}”</span>
          </div>
          <button className="doc-modal-close" title="Close (Esc)" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="doc-modal-body">
          {loading && <div className="doc-modal-status">Loading…</div>}
          {error && <div className="doc-modal-status doc-modal-error">{error}</div>}
          {content != null &&
            (isMd ? (
              <div className="chat-message-content doc-md">
                <Markdown>{content}</Markdown>
              </div>
            ) : (
              <pre className="doc-code">
                <code
                  className="hljs"
                  dangerouslySetInnerHTML={{ __html: highlightToHtml(content, langFromExt(doc.ext)) }}
                />
              </pre>
            ))}
        </div>
        <div className="doc-modal-footer">
          <span className="doc-modal-path" title={doc.path}>
            {doc.path}
          </span>
          {doc.ext && <span className="doc-modal-ext">{doc.ext}</span>}
        </div>
      </div>
    </div>
  );
}
