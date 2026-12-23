import { useState } from "react";

/**
 * The message a form shows for what was sent, together with the fields it is about: it goes away as soon as one of them
 * changes, since it no longer says anything about what is typed. The caller sets it and never has to remember to clear it
 * in an onChange. `about` is the fields' values, the same number of them on every render.
 */
export function useErrorAbout(about: readonly unknown[]): [string | null, (message: string | null) => void] {
  const [error, setError] = useState<string | null>(null);
  const [seen, setSeen] = useState(about);
  if (about.some((v, i) => v !== seen[i])) {
    setSeen(about);
    setError(null);
  }
  return [error, setError];
}
