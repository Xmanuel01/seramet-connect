import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import {
  previousWindowsRuntimeVersion,
  resolveWindowsRuntimeDownloadUrl,
  windowsRuntimeDownloadPath,
  windowsRuntimeDownloadUrl,
  windowsRuntimeVersion,
} from "./windows-runtime-download";
import server from "@/server";

it("downloads the runtime version this repository builds and publishes", () => {
  expect(windowsRuntimeVersion).toBe(LOCAL_RUNTIME_VERSION);
  expect(windowsRuntimeDownloadUrl).toContain(
    `/windows-runtime-v${LOCAL_RUNTIME_VERSION}/Seramet-${LOCAL_RUNTIME_VERSION}.exe`,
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

afterEach(() => vi.unstubAllGlobals());

it("offers the previous installer until the new one is published, never a 404", async () => {
  const answers = (status: number) => async () => new Response(null, { status });
  expect(previousWindowsRuntimeVersion).not.toBe(windowsRuntimeVersion);
  expect(await resolveWindowsRuntimeDownloadUrl(answers(404))).toContain(
    `/windows-runtime-v${previousWindowsRuntimeVersion}/Seramet-${previousWindowsRuntimeVersion}.exe`,
  );
  expect(await resolveWindowsRuntimeDownloadUrl(answers(302))).toBe(windowsRuntimeDownloadUrl);
  expect(await resolveWindowsRuntimeDownloadUrl(answers(503))).toBe(windowsRuntimeDownloadUrl);
  expect(
    await resolveWindowsRuntimeDownloadUrl(async () => {
      throw new TypeError("offline");
    }),
  ).toBe(windowsRuntimeDownloadUrl);
});

it("redirects the download button to the installer that exists", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  const response = await server.fetch(
    new Request(`http://localhost:8080${windowsRuntimeDownloadPath}`),
    { SERAMET_ENV: "development" },
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toContain(
    `Seramet-${previousWindowsRuntimeVersion}.exe`,
  );
  expect(response.headers.get("cache-control")).toContain("no-store");
});
