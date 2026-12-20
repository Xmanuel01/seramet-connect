import { main } from "@/local-runtime/main";

/**
 * Entry point of the Windows executable (SerametRuntime.exe, a Node single executable
 * application; docs/hybrid/phase-5/WINDOWS_INSTALLER.md). The embedded runtime is Node itself,
 * so a till needs no separate Node.js, database server or development tools.
 */
main(process.argv.slice(2)).catch((error: Error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, message: error.message })}\n`);
  process.exit(1);
});
