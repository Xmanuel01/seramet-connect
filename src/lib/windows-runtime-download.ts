/**
 * The branch hub installer offered in the navigation. `.github/workflows/windows-runtime-release.yml`
 * publishes this exact file and refuses a version that differs from LOCAL_RUNTIME_VERSION. The name
 * keeps "-UNSIGNED" until Seramet has a code-signing certificate (KI-P5-INSTALLER-UNSIGNED).
 */
export const windowsRuntimeVersion = "0.5.0";

export const windowsRuntimeDownloadUrl = `https://github.com/Xmanuel01/seramet-connect/releases/download/windows-runtime-v${windowsRuntimeVersion}/SerametSetup-${windowsRuntimeVersion}-UNSIGNED.exe`;
