import { useEffect, useState } from "react";
import { Clock3 } from "lucide-react";
import { elapsedTime } from "@/lib/service-timing";

/**
 * How long a table has been occupied or booked. Per-order waiting and late-order lines were
 * removed at the owner's request (26 Dec 2026); the kitchen screen keeps its own timers.
 */
export function ServiceTimer({
  openedAt,
  bookedAt,
}: {
  openedAt?: string | null;
  bookedAt?: string | null;
}) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const interval = window.setInterval(update, 1000);
    return () => window.clearInterval(interval);
  }, []);
  if (now === null) return null;
  const occupied = openedAt ? elapsedTime(openedAt, now) : null;
  const booked = !openedAt && bookedAt ? elapsedTime(bookedAt, now) : null;
  if (occupied === null && booked === null) return null;
  return (
    <div className="mt-2 space-y-1 text-[11px] tabular-nums">
      {occupied !== null && (
        <p className="flex items-center gap-1">
          <Clock3 className="h-3 w-3" />
          Occupied {occupied}
        </p>
      )}
      {booked !== null && <p>Booked {booked}</p>}
    </div>
  );
}
