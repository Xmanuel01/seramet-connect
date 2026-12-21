import { Outlet, createFileRoute } from "@tanstack/react-router";
import { guestPageTitle } from "@/guest/page-meta";

const description =
  "See the live menu, order for pickup or delivery, and reserve a table directly with the restaurant.";

// The app shell marks every page noindex; a child route's meta wins over its parent's,
// so the public restaurant pages opt back in here.
export const Route = createFileRoute("/guest/$restaurant")({
  head: () => ({
    meta: [
      { title: guestPageTitle() },
      { name: "robots", content: "index, follow" },
      { name: "description", content: description },
      { property: "og:title", content: guestPageTitle() },
      { property: "og:description", content: description },
      { property: "og:site_name", content: "Seramet" },
    ],
  }),
  component: Outlet,
});
