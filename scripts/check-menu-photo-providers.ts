import { searchPhotoProvider } from "../src/menu-images/providers";
import { rankPhotos } from "../src/menu-images/matching";

// Read-only public metadata probe. Never downloads or assigns a photograph.
for (const provider of ["openverse", "commons"] as const) {
  try {
    const result = await searchPhotoProvider(provider, "ugali", {
      accessToken: process.env.OPENVERSE_ACCESS_TOKEN,
      contact: process.env.SERAMET_WIKIMEDIA_CONTACT,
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
