import { createFileRoute, redirect } from "@tanstack/react-router";

// Keep old rider links and bookmarks working in the combined workspace.
export const Route = createFileRoute("/riders")({
  beforeLoad: () => {
    throw redirect({ to: "/delivery", search: { tab: "riders" }, replace: true });
  },
});
