/** Opens where an app order goes, for apps that send a place instead of a written address. */
export function MapLink({ url }: { url: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-block text-sm font-semibold text-primary underline"
    >
      Open the address on a map
    </a>
  );
}
