import { useState, useEffect, useRef } from "react";

interface Option {
  label: string;
  value: string;
}

interface DropdownProps {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  title?: string;
  // Extra class for per-control color theming (dd-model / dd-effort / dd-mode).
  variant?: string;
}

// Small, borderless, theme-matched dropdown. Opens UPWARD so it never gets
// clipped at the bottom of the window (it lives in the input toolbar).
export default function Dropdown({ value, options, onChange, title, variant }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  return (
    <div className={`dd ${variant || ""}`} ref={ref}>
      <button className="dd-trigger" title={title} onClick={() => setOpen((o) => !o)}>
        <span className="dd-value">{current?.label ?? value}</span>
        <span className="dd-arrow">▾</span>
      </button>
      {open && (
        <div className="dd-menu">
          {options.map((o) => (
            <button
              key={o.value}
              className={`dd-option ${o.value === value ? "selected" : ""}`}
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
