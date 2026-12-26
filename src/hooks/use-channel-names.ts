import { useCallback, useMemo } from "react";
import { useAppContext } from "@/lib/app-context";
import { channelName } from "@/lib/channel-names";

/** Looks up channel names ("Uber Eats") for this business, disabled channels included. */
export function useChannelNames() {
  const { platformState, activeTenantId } = useAppContext();
  const channels = useMemo(
    () => platformState.orderChannels.filter((channel) => channel.tenantId === activeTenantId),
    [platformState.orderChannels, activeTenantId],
  );
  return useCallback((code: string | undefined) => channelName(channels, code), [channels]);
}
