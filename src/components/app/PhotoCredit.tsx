import type { ImageCredit } from "@/menu-images/types";
export function PhotoCredit({ credit }: { credit?: ImageCredit }) {
  if (!credit) return null;
  return (
    <div
      className="mt-1 text-[10px] leading-snug text-muted-foreground break-words"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <span>Representative photo. </span>
      <a href={credit.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline">
        {credit.photographer} / {credit.provider === "pexels" ? "Pexels" : "Wikimedia Commons"}
      </a>{" "}
      <a href={credit.licenseUrl} target="_blank" rel="noopener noreferrer" className="underline">
        {credit.license}
      </a>
      {credit.provider !== "pexels" && <span> (resized)</span>}
      {credit.provider === "openverse" && (
        <>
          {" "}
          /{" "}
          <a
            href="https://openverse.org"
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Openverse
          </a>
        </>
      )}
    </div>
  );
}
