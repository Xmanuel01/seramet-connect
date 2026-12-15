import { useRef, useState } from "react";
import { Btn } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCrmApi } from "@/crm/use-crm";
import { branchLocalTimeToIso } from "@/orders/scheduled-orders";

const field = "mt-1 h-9 w-full rounded-md border border-border bg-card px-3";

export function GuestBookingDialog({
  kind,
  branchId,
  timeZone,
  onCreated,
}: {
  kind: "reservation" | "waitlist";
  branchId: string;
  timeZone: string;
  onCreated: () => void;
}) {
  const { command } = useCrmApi();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [party, setParty] = useState(2);
  const [starts, setStarts] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const intent = useRef("");
  const title = kind === "reservation" ? "New reservation" : "Add to waitlist";
  const submit = async () => {
    if (submitting.current || !name.trim() || !Number.isInteger(party) || party < 1 || party > 100)
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const common = {
        branchId,
        guestName: name.trim(),
        partySize: party,
        ...(phone.trim() ? { contactPhone: phone.trim() } : {}),
      };
      if (kind === "reservation") {
        const startsAt = branchLocalTimeToIso(starts, timeZone);
        if (!startsAt) throw new Error("Choose a valid reservation date and time.");
        await command("/api/seramet/guest-admin/reservations", {
          ...common,
          startsAt,
          idempotencyKey: intent.current,
        });
      } else {
        await command("/api/seramet/guest-admin/waitlist", { ...common, entryId: intent.current });
      }
      setOpen(false);
      onCreated();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not confirm creation. Check the list before retrying.",
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <Btn
        variant="primary"
        onClick={() => {
          intent.current = crypto.randomUUID();
          setName("");
          setPhone("");
          setParty(2);
          setStarts("");
          setError("");
          setOpen(true);
        }}
      >
        {title}
      </Btn>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!submitting.current) setOpen(value);
        }}
      >
        <DialogContent className="max-w-[440px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <label className="text-sm">
              Guest name
              <input
                required
                disabled={busy}
                maxLength={120}
                className={field}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="text-sm">
              Phone (optional)
              <input
                disabled={busy}
                type="tel"
                maxLength={40}
                className={field}
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
              />
            </label>
            <label className="text-sm">
              Party size
              <input
                required
                disabled={busy}
                type="number"
                min={1}
                max={100}
                className={field}
                value={party}
                onChange={(event) => setParty(Number(event.target.value))}
              />
            </label>
            {kind === "reservation" && (
              <label className="text-sm">
                Date and time ({timeZone})
                <input
                  required
                  disabled={busy}
                  type="datetime-local"
                  className={field}
                  value={starts}
                  onChange={(event) => setStarts(event.target.value)}
                />
              </label>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={busy}
              className="h-10 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            >
              {busy ? "Saving…" : title}
            </button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
