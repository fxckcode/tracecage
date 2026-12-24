import { type KeyboardEvent, useRef } from "react";
import { SpanIcon } from "./components.js";
import { formatMs } from "./lib/state.js";
import { type FlatSpan, type Span, spanOffset } from "./lib/trace.js";

/** Keyboard-navigable trace tree. Up/Down move, Left/Right collapse and expand. */
export function TraceTree({
  rows,
  root,
  selected,
  collapsed,
  onSelect,
  onToggle,
}: {
  rows: FlatSpan[];
  root: Span;
  selected: string;
  collapsed: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
}) {
  const treeRef = useRef<HTMLDivElement>(null);
  // Filtering can hide the selected row; keep the tree reachable with Tab anyway.
  const tabStop = rows.some((r) => r.span.id === selected) ? selected : rows[0]?.span.id;

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const row = rows[index];
    if (!row) return;
    const { span, depth } = row;
    const hasChildren = span.children.length > 0;
    let target = -1;
    if (event.key === "ArrowDown") target = Math.min(index + 1, rows.length - 1);
    else if (event.key === "ArrowUp") target = Math.max(index - 1, 0);
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = rows.length - 1;
    else if (event.key === "ArrowRight" && hasChildren) {
      if (collapsed.has(span.id)) onToggle(span.id);
      else target = index + 1;
    } else if (event.key === "ArrowLeft") {
      if (hasChildren && !collapsed.has(span.id)) onToggle(span.id);
      else target = rows.slice(0, index).findLastIndex((r) => r.depth < depth);
    } else return;
    event.preventDefault();
    const next = rows[target];
    if (!next) return;
    onSelect(next.span.id);
    treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[target]?.focus();
  };

  return (
    <div className="tree" role="tree" aria-label="Trace" ref={treeRef}>
      {rows.map(({ span, depth }, index) => {
        const { left, width } = spanOffset(span, root);
        const hasChildren = span.children.length > 0;
        const duration = span.kind === "run" ? span.end - span.start : span.latencyMs;
        return (
          // biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: treeitem is a widget role and HTML has no native equivalent
          <button
            key={span.id}
            type="button"
            role="treeitem"
            className={span.failed && span.kind !== "run" ? "tree-row tree-failed" : "tree-row"}
            aria-level={depth + 1}
            aria-selected={span.id === selected}
            aria-expanded={hasChildren ? !collapsed.has(span.id) : undefined}
            tabIndex={span.id === tabStop ? 0 : -1}
            onClick={() => onSelect(span.id)}
            onDoubleClick={() => hasChildren && onToggle(span.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <span className="tree-indent" style={{ width: depth * 21 }} />
            <SpanIcon kind={span.kind} failed={span.failed} />
            <span className="tree-label ellipsis">
              {span.label}
              {span.failed && <span className="sr-only"> (error)</span>}
            </span>
            <span className={`bar bar-${span.kind}`} aria-hidden="true">
              {span.kind !== "diff" && <i style={{ left: `${left}%`, width: `${width}%` }} />}
            </span>
            <span className="mono tree-time">{duration === null ? "" : formatMs(duration)}</span>
          </button>
        );
      })}
    </div>
  );
}
