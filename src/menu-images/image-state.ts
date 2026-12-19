import type { ImageCredit } from "./types";
export type ImageAssignment = {
  libraryId?: string;
  imageUrl?: string;
  imageObjectId?: string;
  thumbnailUrl?: string;
  thumbnailObjectId?: string;
  imageCredit?: ImageCredit;
};
export function effectiveMenuImage(
  payload: Record<string, unknown>,
  branchId?: string,
): ImageAssignment {
  const overrides = payload["branchImages"] as Record<string, ImageAssignment> | undefined;
  const image = (branchId && overrides?.[branchId]) || (payload as ImageAssignment);
  return {
    ...(typeof image.libraryId === "string" ? { libraryId: image.libraryId } : {}),
    ...(typeof image.imageUrl === "string" ? { imageUrl: image.imageUrl } : {}),
    ...(typeof image.imageObjectId === "string" ? { imageObjectId: image.imageObjectId } : {}),
    ...(typeof image.thumbnailUrl === "string" ? { thumbnailUrl: image.thumbnailUrl } : {}),
    ...(typeof image.thumbnailObjectId === "string"
      ? { thumbnailObjectId: image.thumbnailObjectId }
      : {}),
    ...(image.imageCredit ? { imageCredit: image.imageCredit } : {}),
  };
}
