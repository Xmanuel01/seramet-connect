import type { CulinaryItem, PhotoCandidate } from "./types";

// Longer phrases win. Operators can extend this dictionary in server configuration.
export const culinaryTerms: Record<string, string> = {
  "beef pilau": "Kenyan Swahili beef pilau rice",
  "chicken biryani": "East African chicken biryani",
  "samaki wa kupaka": "Swahili coconut grilled fish",
  maharagwe: "East African coconut beans",
  ugali: "Kenyan ugali maize meal",
  "flat white": "flat white coffee ceramic cup",
  "vanilla latte": "vanilla latte coffee",
  "mint lemonade": "fresh mint lemonade drink",
  "stir fry liver": "cooked beef liver stir fry",
  "passion mojito": "passion fruit mint mojito",
  "nyama choma": "Kenyan grilled beef nyama choma",
  sukuma: "Kenyan sukuma wiki collard greens",
  chapati: "East African chapati flatbread",
  mandazi: "Swahili mandazi fried bread",
  mukimo: "Kenyan mukimo potatoes peas maize",
  shawarma: "Middle Eastern chicken shawarma",
  hummus: "Middle Eastern chickpea hummus",
  falafel: "Middle Eastern falafel chickpeas",
  sushi: "Japanese sushi rice fish",
  ramen: "Japanese ramen noodles soup",
  "pad thai": "Thai stir fried rice noodles pad thai",
  dal: "Indian lentil dal",
  risotto: "Italian risotto rice",
  carbonara: "Italian spaghetti carbonara pasta",
  croissant: "French butter croissant pastry",
  burger: "beef burger sandwich",
  cappuccino: "cappuccino coffee cup",
};
export function words(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}
export function buildPhotoQuery(item: CulinaryItem, dictionary = culinaryTerms) {
  const name = words(item.name).join(" ");
  const term = Object.keys(dictionary)
    .sort((a, b) => b.length - a.length)
    .find((key) => ` ${name} `.includes(` ${key} `));
  return (
    term
      ? dictionary[term]!
      : [
          item.name,
          item.cuisine,
          item.preparation,
          item.ingredients,
          item.category,
          item.description,
        ]
          .filter(Boolean)
          .join(" ")
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}
const generic = new Set([
  "food",
  "drink",
  "fresh",
  "cooked",
  "with",
  "and",
  "the",
  "of",
  "a",
  "in",
  "on",
]);
export function rankPhotos(item: CulinaryItem, query: string, candidates: PhotoCandidate[]) {
  const seen = new Set<string>();
  const identity = words(item.name).filter((word) => !generic.has(word));
  const terms = new Set(
    words(
      [query, item.category, item.description, item.cuisine, item.ingredients, item.preparation]
        .filter(Boolean)
        .join(" "),
    ).filter((word) => !generic.has(word)),
  );
  return candidates
    .map((photo) => {
      const tokens = new Set(words(photo.title));
      const exact = words(photo.title).join(" ").includes(words(item.name).join(" "));
      const relevant = identity.filter((word) => tokens.has(word)).length;
      const synonyms = [...terms].filter((word) => tokens.has(word)).length;
      // Resolution cannot make an unrelated photograph a match.
      const matches = exact || relevant >= Math.min(2, identity.length) || synonyms >= 2;
      const score = matches
        ? (exact ? 40 : 0) +
          relevant * 12 +
          synonyms * 4 +
          (/^(CC0|Public domain)/i.test(photo.license)
            ? 2
            : /^CC BY /i.test(photo.license)
              ? 1
              : 0) +
          (Math.min(photo.width, photo.height) >= 800 ? 5 : 0) +
          (photo.width / photo.height > 0.7 && photo.width / photo.height < 1.5 ? 3 : 0)
        : 0;
      return { ...photo, score };
    })
    .filter((photo) => {
      const key = photo.commonsPageId
        ? `commons:${photo.commonsPageId}`
        : `${photo.provider}:${photo.providerId}`;
      if (!photo.score || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);
}
