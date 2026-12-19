export type PhotoProvider = "openverse" | "pexels" | "commons";
export type ProviderSetting = {
  provider: PhotoProvider | "unsplash" | "ai";
  enabled: boolean;
  priority: number;
};
export type ProviderFilter = PhotoProvider | "auto";
export type PhotoCandidate = {
  id: string;
  provider: PhotoProvider;
  providerId: string;
  title: string;
  imageUrl: string;
  originalImageUrl?: string;
  thumbnailUrl: string;
  sourceUrl: string;
  photographer: string;
  photographerUrl?: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  width: number;
  height: number;
  score: number;
  commonsPageId?: string;
  libraryId?: string;
  discoveredVia?: string;
};
export type CulinaryItem = {
  name: string;
  description?: string | null;
  category?: string;
  ingredients?: string;
  cuisine?: string;
  preparation?: string;
};
export type ImageCredit = Pick<
  PhotoCandidate,
  "sourceUrl" | "photographer" | "license" | "licenseUrl" | "attribution" | "provider"
> & { representative: true };
export type ImageSearch = {
  id: string;
  item_id: string;
  branch_id: string;
  query: string;
  status:
    | "QUEUED"
    | "SEARCHING"
    | "REVIEW"
    | "NO_MATCH"
    | "FAILED"
    | "CANCELLED"
    | "REJECTED"
    | "APPROVED";
  candidates: PhotoCandidate[];
  error: string | null;
  retry_at?: string | null;
  created_at: string;
};
export type ImageMenuItem = CulinaryItem & {
  id: string;
  imageUrl: string | null;
  imageCredit?: ImageCredit;
  branches: { id: string; name: string }[];
};
export type ImageHistory = {
  id: string;
  item_id: string;
  branch_id: string;
  imageUrl: string | null;
  thumbnailUrl?: string;
  credit?: ImageCredit;
  approved_by: string;
  created_at: string;
  action: string;
};
