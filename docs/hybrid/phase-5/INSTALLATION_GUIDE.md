# Installation and terminal configuration guide

## Requirements

64-bit Windows 10 or 11, administrator rights to install, 8 GB RAM recommended for the hub,
the branch's devices on the same private network (Windows network profile "Private"). Nothing else:
Node.js and SQLite are inside SerametRuntime.exe.

## 1. The hub (one per branch)

1. Open `Seramet-<version>.exe`. It asks nothing: it installs this PC as the branch hub, then opens
   Seramet. If other devices will use this hub, install it with
   `Seramet-<version>.exe /LAN=1` instead (add `/S` for no window).
2. The installer copies the files to `C:\Program Files\Seramet\Runtime`, writes
   `C:\ProgramData\Seramet\Runtime\runtime.config.json`, checks every file against `BUILD.json`,
   registers the **Seramet Local Runtime** start-up task (LOCAL SERVICE, restarts every minute if
   it stops), opens TCP 47823 and UDP 47824 on the Private profile, and starts the runtime.
3. Enrol and bootstrap ([onboarding](ONBOARDING_EXISTING_RESTAURANTS.md)).
4. Give the hub a fixed address on the router (DHCP reservation). Discovery copes with a change,
   but a fixed address is simpler for the staff.

## 2. Each terminal (tills, supervisor PC, kitchen/bar screens, dispatch)

1. On the hub, a manager makes a pairing code for the device type:
   `SerametRuntime.exe pairing-code --type KITCHEN_DISPLAY --name "Kitchen screen"`
   (or from a supervisor device). Note the **code** and the **hub check**.
2. Install it on the device as a terminal: `Seramet-<version>.exe /ROLE=terminal`, optionally with
   the hub address, `/HUB=192.168.1.20:47823` (add `/S` for no window).
3. Pair: `"C:\Program Files\Seramet\Runtime\SerametRuntime.exe" pair --code ABCD-EFGH-JKLM --check 1a2b3c4d5e6f --config C:\ProgramData\Seramet\Runtime\runtime.config.json`
   (add `--hub host:port` if discovery is blocked on the network).
4. Check: `http://127.0.0.1:47821/local/v1/terminal/status` shows `CONNECTED`.

## 3. Repair, upgrade, uninstall

- **Repair**: run the same installer again. Settings and data are kept.
- **Upgrade**: run a newer installer (or the update task). The service is stopped, the hub's data
  is backed up and verified first (the upgrade stops if the backup fails), files are replaced,
  and the runtime migrates its database on start (each migration in one transaction).
- **Uninstall**: Apps & features → Seramet. Data is kept by default. Removing data is
  refused while the hub holds sales that have not reached the cloud (silent:
  `Uninstall.exe /S /REMOVEDATA=1`, override only with `/FORCE=1`).

## 4. Configuration reference (runtime.config.json)

| Setting                                                             | Default       | Meaning                              |
| ------------------------------------------------------------------- | ------------- | ------------------------------------ |
| `role`                                                              | hub           | hub or terminal                      |
| `lan.enabled`                                                       | false         | hub accepts branch devices           |
| `lan.bindAddress`                                                   | 0.0.0.0       | narrow to one interface if needed    |
| `lan.port` / `lan.discovery.port`                                   | 47823 / 47824 |                                      |
| `lan.pairingMinutes`                                                | 10            | pairing code lifetime (1–60)         |
| `lan.maximumPairingFailures` / `lan.lockoutMinutes`                 | 5 / 15        |                                      |
| `terminal.hubAddress`                                               | unset         | fixed hub address; unset = discovery |
| `terminal.heartbeatSeconds`                                         | 60            | LAN-only hub check                   |
| `updates.*`                                                         | off           | [updates](UPDATES.md)                |
| `backup.retain`, `backup.intervalMinutes`, `backup.mirrorDirectory` | 48, 60, unset | Phase 3 backups                      |
