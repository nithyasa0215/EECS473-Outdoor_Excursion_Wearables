/** A small spinning ring in the current text colour, for anything still in progress. */
export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

/** Text with a spinner in front while `active`, for busy buttons and status lines. */
export function Busy({ active, children }: { active: boolean; children: React.ReactNode }) {
  return <>{active && <Spinner />}{children}</>;
}
