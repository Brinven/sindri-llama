import { useEffect, useState } from 'react';

// A repaint tick for elapsed / remaining time displays. Returns Date.now(),
// refreshed every `ms` while `active`; the pages used to each keep their own
// setInterval + counter state for this.
export function useNow(ms = 1000, active = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return now;
}
