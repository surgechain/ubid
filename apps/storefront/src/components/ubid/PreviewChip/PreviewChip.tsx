/**
 * Marks a module whose content is placeholder rather than live marketplace data.
 * Visible on purpose: a shell that looks operational teaches people to trust
 * something that does not exist yet.
 */
export const PreviewChip = ({ label = "Preview" }: { label?: string }) => (
  <span className="rounded-full border border-accent bg-accent-secondary px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
    {label}
  </span>
)
