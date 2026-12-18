import type { PublicBranchProfile } from "@/guest/types";

export const GUEST_SITE_NAME = "Seramet Guest";

/** The browser and search title for a restaurant's public page. */
export function guestPageTitle(
  profile?: Pick<PublicBranchProfile, "publicName" | "branchName">,
): string {
  const name = profile?.publicName.trim();
  if (!name) return `Order or reserve - ${GUEST_SITE_NAME}`;
  const branch = profile?.branchName.trim();
  const place = branch && branch.toLowerCase() !== name.toLowerCase() ? `${name}, ${branch}` : name;
  return `${place} - Order or reserve`;
}
