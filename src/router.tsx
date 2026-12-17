import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { PageError } from "@/components/app/PageError";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  const queryClient = new QueryClient();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    // Start loading a page's code when the pointer rests on its link, so it opens at once.
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    // Each page gets its own error boundary, so one failing page keeps the app around it.
    defaultErrorComponent: PageError,
  });

  return router;
};
