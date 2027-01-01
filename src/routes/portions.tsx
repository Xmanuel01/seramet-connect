import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/app/AppShell";
import { ItemCounts } from "@/components/app/ItemCounts";

export const Route = createFileRoute("/portions")({
  head: () => ({
    meta: [
      { title: "Portions - Seramet" },
      { name: "description", content: "How many portions of each dish are ready." },
    ],
  }),
  component: () => (
    <AppShell title="Portions">
      <ItemCounts kind="FOOD" />
    </AppShell>
  ),
});
