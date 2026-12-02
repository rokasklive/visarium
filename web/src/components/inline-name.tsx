import { useState } from 'react';

/**
 * A name turned into a field where it stands (shell/renaming): prefilled and
 * selected; Enter or leaving it saves, Esc or an empty name keeps the old one.
 * No browser dialog, which the desktop app's webview does not have anyway.
 */
export function InlineName({
  value,
  label,
  onSave,
  onDone,
  className = '',
}: {
  value: string;
  /** The field's accessible name, e.g. "Board name". */
  label: string;
  onSave: (next: string) => void;
  onDone: () => void;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const finish = (save: boolean) => {
    const next = draft.trim();
    if (save && next && next !== value) onSave(next);
    onDone();
  };
  return (
    <input
      aria-label={label}
      value={draft}
      // Mounted because somebody asked to rename: typing straight away is the point.
      ref={(el) => {
        if (el && document.activeElement !== el) {
          el.focus();
          el.select();
        }
      }}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
      className={`min-w-0 rounded border border-line-strong bg-surface-sunken px-1 text-ink ${className}`}
    />
  );
}
