// node:sqlite prints an "experimental" warning on stderr when it loads. Inside the executable it
// is the product's own database, the warning only alarms people reading install logs, and Windows
// PowerShell treats stderr as failure in some hosts. Warnings are delivered on the next tick, so
// replacing the default printer here (synchronously, before that tick) drops only that warning.
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name === "ExperimentalWarning" && /SQLite/.test(warning.message)) return;
  process.stderr.write(`${warning.name}: ${warning.message}\n`);
});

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
