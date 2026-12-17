import { createFileRoute, redirect } from "@tanstack/react-router";

// Preserve the legacy address without requiring broader payment access.
export const Route = createFileRoute("/returns")({
  beforeLoad: () => {
    throw redirect({ to: "/refunds", replace: true });
  },
});
