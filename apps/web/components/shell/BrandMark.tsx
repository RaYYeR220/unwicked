/** The brand mark: a thread dips to a wick, the perp stops there as a grey stub, the protected one carries on. */
export function BrandMark({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 22 22" aria-hidden="true" className={className}>
      <path d="M2 9.5 L6 11 L9 15.2" fill="none" style={{ stroke: "var(--ink)" }} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9 15.2 L13 9 L20 5" fill="none" style={{ stroke: "var(--accent)" }} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11 15.2 H14" style={{ stroke: "var(--stub)" }} strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
