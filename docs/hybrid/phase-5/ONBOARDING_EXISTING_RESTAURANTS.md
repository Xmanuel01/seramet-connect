# Bringing an existing Seramet restaurant onto the hybrid runtime

Nothing is recreated: the hub downloads the restaurant's own cloud data.

1. **Install** the Seramet POS installer on the branch's hub PC as "Branch hub" ([installation guide](INSTALLATION_GUIDE.md)).
2. **Enrol**: a manager creates an installation credential on Seramet's Devices page; the hub
   stores it (`SerametRuntime.exe enroll --credential-file F`). The credential names the tenant,
   branch and device; the installer carries none.
3. **Bootstrap** (Phase 3, resumable): products, menus, recipes, users, roles and permissions,
   PIN credentials, payment methods, printers, configuration and the working set of open
   transactions are downloaded page by page with a cursor per table
   (`local_bootstrap_progress`), so an interrupted download resumes where it stopped. At the end
   the hub re-reads the cloud's counts; any table whose count differs is downloaded again before
   the installation becomes READY. History stays in the cloud and remains visible there.
4. **Readiness gate (Phase 5)**: transaction authority (local grant or cloud epoch) is refused
   until every check in `src/local-runtime/readiness.ts` passes: bootstrap complete, all download
   steps complete, schema current, SQLite integrity, and inbound checkpoint not behind the
   snapshot. `GET /local/v1/readiness` shows each check by name.
5. **Pair devices** ([terminal registration](TERMINAL_REGISTRATION.md)).
6. **Authority**: production installations still refuse local authority (Phase 3 guard L-4). It is
   lifted per restaurant only with the owner's explicit approval after Windows certification.
