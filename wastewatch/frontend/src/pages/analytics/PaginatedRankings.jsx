import { useState } from 'react'

const PAGE_SIZE = 10

export default function PaginatedRankings({ items, renderRow, label = 'Rankings pagination' }) {
  const [page, setPage] = useState(1)
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const firstIndex = (currentPage - 1) * PAGE_SIZE

  return (
    <>
      <div className="ac-ranking-list">
        {items.slice(firstIndex, firstIndex + PAGE_SIZE).map((item, index) => renderRow(item, firstIndex + index))}
      </div>
      {pageCount > 1 && (
        <nav className="ac-ranking-pagination" aria-label={label}>
          <button type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>
            Previous
          </button>
          <span role="status">Page {currentPage} of {pageCount}</span>
          <button type="button" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>
            Next
          </button>
        </nav>
      )}
    </>
  )
}
