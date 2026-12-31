import { createFileRoute } from "@tanstack/react-router";
import { ItemCountsPage } from "@/components/app/ItemCountsPage";

export const Route = createFileRoute("/portions")({
  head: () => ({
    meta: [
      { title: "Portions - Seramet" },
      { name: "description", content: "How many portions of each dish are ready." },
    ],
  }),
  component: () => <ItemCountsPage kind="FOOD" />,
});
