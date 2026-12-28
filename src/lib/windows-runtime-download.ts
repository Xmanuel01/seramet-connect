/**
 * The branch hub installer offered in the navigation. `.github/workflows/windows-runtime-release.yml`
 * publishes this exact file and refuses a version that differs from LOCAL_RUNTIME_VERSION. It is not
 * code-signed yet (KI-P5-INSTALLER-UNSIGNED); the download dialog and the release say so.
 */
export const windowsRuntimeVersion = "0.5.4";

/** Kept as the download until windowsRuntimeVersion is published. Move it up with each new version. */
export const previousWindowsRuntimeVersion = "0.5.3";

const installerUrl = (version: string) =>
  `https://github.com/Xmanuel01/seramet-connect/releases/download/windows-runtime-v${version}/Seramet-${version}.exe`;

export const windowsRuntimeDownloadUrl = installerUrl(windowsRuntimeVersion);

/** Where the button points. The server sends it on to an installer that exists. */
export const windowsRuntimeDownloadPath = "/__seramet/download/windows";

/**
 * A new version's site is live several minutes before its installer is published, so GitHub answers
 * 404 for it. Until then this offers the previous version. When GitHub can't be asked, or gives any
 * other answer, the current version stays the best guess.
 */
export async function resolveWindowsRuntimeDownloadUrl(fetcher: typeof fetch = fetch) {
  try {
    const response = await fetcher(windowsRuntimeDownloadUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return installerUrl(previousWindowsRuntimeVersion);
  } catch {
    // Fall through to the current version.
  }
  return windowsRuntimeDownloadUrl;
}
