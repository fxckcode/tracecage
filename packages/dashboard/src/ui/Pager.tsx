/** Position in a paginated list; renders nothing while everything fits on one page. */
export function Pager({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (total <= pageSize && page === 0) return null;
  const first = page * pageSize;
  return (
    <div className="toolbar">
      <span className="mono muted">
        {Math.min(first + 1, total)}–{Math.min(first + pageSize, total)} of {total}
      </span>
      <button
        type="button"
        className="button push"
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >
        Previous
      </button>
      <button
        type="button"
        className="button"
        disabled={first + pageSize >= total}
        onClick={() => onPage(page + 1)}
      >
        Next
      </button>
    </div>
  );
}
