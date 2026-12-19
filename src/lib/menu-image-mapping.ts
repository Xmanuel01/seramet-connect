import type { Product } from "@/lib/menu-product";

export type MenuImageMapping = {
  fileName: string;
  itemKey: string;
  itemName?: string;
  productId?: string;
  status: "Matched" | "Unmatched";
  imageUrl?: string;
  compressedUrl?: string;
  originalBytes?: number;
  compressedBytes?: number;
};

const imageExtensions = /\.(png|jpe?g|webp|gif)$/i;

export function imageKeyFromFilename(fileName: string) {
  return fileName
    .replace(imageExtensions, "")
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .toLowerCase();
}

export function productImageKey(product: Product) {
  return [
    product.id,
    product.itemCode,
    product.sku,
    product.imageFilename,
    product.name,
    `${product.category}-${product.name}`,
  ]
    .filter(Boolean)
    .map((value) => imageKeyFromFilename(String(value)));
}

export function mapImageNamesToMenu(fileNames: string[], products: Product[]): MenuImageMapping[] {
  return fileNames.map((fileName) => {
    const itemKey = imageKeyFromFilename(fileName);
    const product = products.find((candidate) => productImageKey(candidate).includes(itemKey));
    return {
      fileName,
      itemKey,
      status: product ? "Matched" : "Unmatched",
      ...(product ? { itemName: product.name, productId: product.id } : {}),
    };
  });
}

export async function mapImageFilesToMenu(
  files: File[],
  products: Product[],
): Promise<MenuImageMapping[]> {
  const nameMappings = mapImageNamesToMenu(
    files.map((file) => file.name),
    products,
  );
  return Promise.all(
    nameMappings.map(async (mapping, index) => {
      const file = files[index];
      if (!file) return mapping;
      const imageUrl = URL.createObjectURL(file);
      const compressed = await compressMenuImage(file).catch(() => undefined);
      return {
        ...mapping,
        imageUrl,
        compressedUrl: compressed?.dataUrl ?? imageUrl,
        originalBytes: file.size,
        compressedBytes: compressed?.bytes ?? file.size,
      };
    }),
  );
}

export async function compressMenuImage(file: File, maxSize = 720, quality = 0.82) {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not compress menu image");
  context.drawImage(image, 0, 0, width, height);
  const dataUrl = canvas.toDataURL("image/webp", quality);
  return {
    dataUrl,
    width,
    height,
    bytes: Math.round((dataUrl.length * 3) / 4),
  };
}

const uploadExtensions: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
};

/**
 * Shrinks a photo for the menu (longest side `maxSize` px) and returns it as a file ready to
 * upload. Browsers that can't encode WebP fall back to PNG; the file name follows the real type.
 */
export async function menuImageUploadFile(file: File, maxSize = 720, quality = 0.82) {
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("That photo couldn't be read. Choose a JPG, PNG or WebP image.");
  }
  const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare the photo");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", quality),
  );
  const extension = blob ? uploadExtensions[blob.type] : undefined;
  if (!blob || !extension) throw new Error("Could not prepare the photo");
  return new File([blob], `menu-item.${extension}`, { type: blob.type });
}
