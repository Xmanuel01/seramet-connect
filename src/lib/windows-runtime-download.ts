/**
 * The branch hub installer offered in the navigation. `.github/workflows/windows-runtime-release.yml`
 * publishes this exact file and refuses a version that differs from LOCAL_RUNTIME_VERSION. It is not
 * code-signed yet (KI-P5-INSTALLER-UNSIGNED); the download dialog and the release say so.
 */
export const windowsRuntimeVersion = "0.5.2";

export const windowsRuntimeDownloadUrl = `https://github.com/Xmanuel01/seramet-connect/releases/download/windows-runtime-v${windowsRuntimeVersion}/Seramet-POS-${windowsRuntimeVersion}.exe`;
