import { useEffect, useState } from "react";
import { Clock3 } from "lucide-react";
import { elapsedTime, orderTiming } from "@/lib/service-timing";
import type { TransactionOrder } from "@/lib/transaction-engine";

export function ServiceTimer({
  openedAt,
  bookedAt,
  orders = [],
  lateMinutes = 20,
}: {
  openedAt?: string | null;
  bookedAt?: string | null;
  orders?: TransactionOrder[];
  lateMinutes?: number;
}) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const interval = window.setInterval(update, 1000);
    return () => window.clearInterval(interval);
  }, []);
  if (now === null) return null;
  const waiting = orders
    .map((order) => ({ order, timing: orderTiming(order, now, lateMinutes) }))
    .filter((row) => row.timing !== null);
  return (
    <div className="mt-2 space-y-1 text-[11px] tabular-nums">
      {openedAt && elapsedTime(openedAt, now) !== null && (
        <p className="flex items-center gap-1">
          <Clock3 className="h-3 w-3" />
          Occupied {elapsedTime(openedAt, now)}
        </p>
      )}
      {!openedAt && bookedAt && elapsedTime(bookedAt, now) !== null && (
        <p>Booked {elapsedTime(bookedAt, now)}</p>
      )}
      {waiting.map(
        ({ order, timing }) =>
          timing && (
            <p
              key={order.id}
              className={timing.late ? "font-bold text-danger" : "text-muted-foreground"}
            >
              {timing.late ? "Late order" : timing.label} · {timing.elapsed} · {order.id}
              {order.externalSource?.scheduledReadyAt && (
                <span>
                  {" "}
                  · due{" "}
                  {new Date(timing.due).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              )}
            </p>
          ),
      )}
      {waiting.some((row) => row.timing?.late) && (
        <span role="status" className="sr-only">
          Late order needs attention
        </span>
      )}
    </div>
  );
}
