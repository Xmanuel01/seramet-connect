// Signs a runtime update manifest with Seramet's Ed25519 update key (docs/hybrid/phase-5/UPDATES.md).
//   node scripts/sign-update-manifest.mjs <manifest.json>
// Reads the private key (PKCS#8 PEM) from SERAMET_UPDATE_SIGNING_KEY, which only the release
// environment holds; writes <manifest.json>.sig (base64). The matching public key goes into each
// installation's configuration (updates.trustedKeys). Refuses to run without the key.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const path = process.argv[2];
if (!path) throw new Error("Give the manifest file");
const pem = process.env.SERAMET_UPDATE_SIGNING_KEY;
if (!pem) throw new Error("SERAMET_UPDATE_SIGNING_KEY is not set; nothing was signed");
const key = createPrivateKey(pem);
if (key.asymmetricKeyType !== "ed25519") throw new Error("The update key must be Ed25519");
const manifest = readFileSync(path);
JSON.parse(manifest.toString("utf8"));
writeFileSync(`${path}.sig`, sign(null, manifest, key).toString("base64"));
process.stdout.write(`Signed ${path}\n`);
