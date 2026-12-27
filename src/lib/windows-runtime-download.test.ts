import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import { windowsRuntimeDownloadUrl, windowsRuntimeVersion } from "./windows-runtime-download";

it("downloads the runtime version this repository builds and publishes", () => {
  expect(windowsRuntimeVersion).toBe(LOCAL_RUNTIME_VERSION);
  expect(windowsRuntimeDownloadUrl).toContain(
    `/windows-runtime-v${LOCAL_RUNTIME_VERSION}/SerametSetup-${LOCAL_RUNTIME_VERSION}-UNSIGNED.exe`,
  );
});

it("tells people the app cannot sell offline for as long as production refuses it", () => {
  const refused = readFileSync("src/local-runtime/authority.ts", "utf8").includes(
    "LOCAL_AUTHORITY_NOT_CERTIFIED",
  );
  const warned = readFileSync("src/components/app/WindowsAppDownload.tsx", "utf8").includes(
    "It can't take sales offline yet",
  );
  expect(warned).toBe(refused);
});
