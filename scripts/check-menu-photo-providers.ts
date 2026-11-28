import { searchPhotoProvider } from "../src/menu-images/providers";
import { rankPhotos } from "../src/menu-images/matching";

// Read-only public metadata probe. Never downloads or assigns a photograph.
for (const provider of ["pexels", "commons"] as const) {
  if (provider === "pexels" && !process.env.PEXELS_API_KEY) {
    console.log("Pexels: not verified live (PEXELS_API_KEY absent)");
    continue;
  }
  try {
    const result = await searchPhotoProvider(provider, "ugali", {
      apiKey: process.env.PEXELS_API_KEY,
    });
    const matched = rankPhotos({ name: "Ugali" }, "Kenyan ugali maize meal", result.photos);
    console.log(
      JSON.stringify({
        provider,
        licensedCandidates: result.photos.length,
        relevantCandidates: matched.length,
        sources: matched.map((photo) => ({ source: photo.sourceUrl, license: photo.license })),
      }),
    );
  } catch (error) {
    console.error(`${provider}: ${error instanceof Error ? error.message : "request failed"}`);
    process.exitCode = 1;
  }
}
