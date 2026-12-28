import { expect, it } from "vitest";
import { LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import { windowsRuntimeDownloadUrl, windowsRuntimeVersion } from "./windows-runtime-download";

it("downloads the runtime version this repository builds and publishes", () => {
  expect(windowsRuntimeVersion).toBe(LOCAL_RUNTIME_VERSION);
  expect(windowsRuntimeDownloadUrl).toContain(
    `/windows-runtime-v${LOCAL_RUNTIME_VERSION}/Seramet-${LOCAL_RUNTIME_VERSION}.exe`,
  );
});
