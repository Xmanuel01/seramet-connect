// Builds Seramet.exe, Seramet in its own window (installer/windows/app), into a staging folder.
// Called by scripts/build-windows-installer.mjs on Windows. It uses the C# compiler that comes with
// Windows and Microsoft's WebView2 SDK, pinned by version and SHA-256.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SDK = {
  version: "1.0.4443.33",
  sha256: "a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b",
};
/** Microsoft's own installer of the WebView2 engine, for the few PCs that don't have it. */
const ENGINE_SETUP = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function buildWindowsApp({ stage, work, version }) {
  const sdkZip = join(work, "webview2.zip");
  const sdk = join(work, "webview2");
  const bytes = await download(
    `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${SDK.version}/microsoft.web.webview2.${SDK.version}.nupkg`,
  );
  if (createHash("sha256").update(bytes).digest("hex") !== SDK.sha256)
    throw new Error("The WebView2 SDK does not match its pinned checksum.");
  writeFileSync(sdkZip, bytes);
  mkdirSync(sdk, { recursive: true });
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  execFileSync(join(windows, "System32", "tar.exe"), ["-xf", sdkZip, "-C", sdk]);

  const libraries = ["Core", "WinForms"].map((name) => `Microsoft.Web.WebView2.${name}.dll`);
  for (const name of libraries) copyFileSync(join(sdk, "lib", "net462", name), join(stage, name));
  copyFileSync(
    join(sdk, "runtimes", "win-x64", "native", "WebView2Loader.dll"),
    join(stage, "WebView2Loader.dll"),
  );
  copyFileSync(join(sdk, "LICENSE.txt"), join(stage, "WebView2-LICENSE.txt"));

  const engine = join(stage, "MicrosoftEdgeWebview2Setup.exe");
  writeFileSync(engine, await download(ENGINE_SETUP));
  const signer = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `$s = Get-AuthenticodeSignature -LiteralPath '${engine}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`,
    ],
    {
      encoding: "utf8",
      // As in configure-runtime.ps1: PowerShell 7's module path breaks Windows PowerShell's modules.
      env: {
        ...process.env,
        PSModulePath: join(windows, "System32", "WindowsPowerShell", "v1.0", "Modules"),
      },
    },
  ).trim();
  if (!/^Valid\|.*O=Microsoft Corporation(,|$)/.test(signer))
    throw new Error(`The WebView2 installer is not signed by Microsoft: ${signer}`);

  const versionFile = join(work, "SerametAppVersion.cs");
  writeFileSync(
    versionFile,
    `[assembly: System.Reflection.AssemblyVersion("${version}.0")]\n[assembly: System.Reflection.AssemblyFileVersion("${version}.0")]\n`,
  );
  const source = resolve("installer", "windows");
  execFileSync(
    join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    [
      "/nologo",
      "/target:winexe",
      "/platform:x64",
      "/optimize+",
      "/warnaserror+",
      `/win32icon:${join(source, "seramet.ico")}`,
      `/win32manifest:${join(source, "app", "app.manifest")}`,
      "/reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll",
      ...libraries.map((name) => `/reference:${join(stage, name)}`),
      `/out:${join(stage, "Seramet.exe")}`,
      join(source, "app", "SerametApp.cs"),
      versionFile,
    ],
    { stdio: "inherit" },
  );
}
