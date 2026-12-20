import { useRef, type PointerEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const START_DISTANCE = 6;
const CLOSE_DISTANCE = 120;
const FLICK_VELOCITY = 0.5; // px per ms

/**
 * Top of a phone bottom sheet: a grab handle plus the sheet header. Dragging it down moves the
 * whole sheet with the finger; letting go far enough (or flicking) closes it, otherwise it
 * springs back. Buttons inside keep working because a drag only starts after a few pixels.
 */
export function SheetDragArea({
  onClose,
  className,
  children,
}: {
  onClose: () => void;
  className?: string;
  children?: ReactNode;
}) {
  const drag = useRef<null | {
    id: number;
    y: number;
    t: number;
    dy: number;
    active: boolean;
    sheet: HTMLElement;
  }>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const sheet = event.currentTarget.closest<HTMLElement>("[role=dialog]");
    if (!sheet) return;
    drag.current = {
      id: event.pointerId,
      y: event.clientY,
      t: event.timeStamp,
      dy: 0,
      active: false,
      sheet,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    const dy = event.clientY - state.y;
    if (!state.active) {
      if (dy < START_DISTANCE) return;
      state.active = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      state.sheet.style.transition = "none";
    }
    state.dy = Math.max(0, dy);
    state.sheet.style.transform = `translateY(${state.dy}px)`;
  };
  const finish = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const state = drag.current;
    drag.current = null;
    if (!state?.active) return;
    const velocity = state.dy / Math.max(1, event.timeStamp - state.t);
    const close = !cancelled && (state.dy > CLOSE_DISTANCE || velocity > FLICK_VELOCITY);
    state.sheet.style.transition = "";
    if (close) {
      onClose();
      return;
    }
    state.sheet.style.transform = "";
  };

  return (
    <div
      className={cn("seramet-sheet-drag", className)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event, false)}
      onPointerCancel={(event) => finish(event, true)}
    >
      <span className="seramet-sheet-grabber" aria-hidden="true" />
      {children}
    </div>
  );
}
