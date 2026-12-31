import { createFileRoute } from "@tanstack/react-router";
import { ItemCountsPage } from "@/components/app/ItemCountsPage";

export const Route = createFileRoute("/goods")({
  head: () => ({
    meta: [
      { title: "Drinks & Goods - Seramet" },
      { name: "description", content: "Sodas, water, alcohol and other goods in stock." },
    ],
  }),
  component: () => <ItemCountsPage kind="GOODS" />,
});
