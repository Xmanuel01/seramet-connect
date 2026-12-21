import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { isIP } from "node:net";

/**
 * The hub's TLS identity on the branch network (docs/hybrid/phase-5/LAN_SECURITY.md).
 *
 * Each hub makes its own ECDSA P-256 key and a self-signed X.509 certificate at first start. No
 * public certificate authority can vouch for an address like 192.168.1.20, so devices do not
 * trust the certificate by name: the pairing code a manager reads out carries the certificate's
 * SHA-256 fingerprint, and a device only ever talks to a hub presenting exactly that certificate
 * (pinning). The private key never leaves the hub; it is kept in the hub's secret store (DPAPI on
 * Windows). Built with node:crypto and a minimal DER encoder, so no new dependency.
 */

function length(size: number) {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let value = size; value > 0; value >>= 8) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, value: Buffer) =>
  Buffer.concat([Buffer.from([tag]), length(value.length), value]);
const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const explicit = (tag: number, value: Buffer) => tlv(0xa0 | tag, value);
const octets = (value: Buffer) => tlv(0x04, value);
const bitString = (value: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), value]));
const boolean = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0]));
const utf8 = (value: string) => tlv(0x0c, Buffer.from(value, "utf8"));

function integer(value: Buffer) {
  let bytes = value;
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1]! & 0x80) === 0) bytes = bytes.subarray(1);
  if ((bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(dotted: string) {
  const parts = dotted.split(".").map(Number);
  const bytes = [parts[0]! * 40 + parts[1]!];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [];
    let value = part;
    do {
      chunk.unshift(value & 0x7f);
      value = Math.floor(value / 128);
    } while (value > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(date: Date) {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  // UTCTime until 2049, GeneralizedTime after (RFC 5280 4.1.2.5).
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(iso.slice(2), "ascii"))
    : tlv(0x18, Buffer.from(iso, "ascii"));
}

function ipBytes(address: string) {
  if (isIP(address) === 4) return Buffer.from(address.split(".").map(Number));
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  const groups = address.includes("::")
    ? [...left, ...Array<string>(missing).fill("0"), ...right]
    : left;
  return Buffer.concat(groups.map((group) => Buffer.from(group.padStart(4, "0"), "hex")));
}

const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

export type HubIdentity = {
  certificatePem: string;
  privateKeyPem: string;
  fingerprint: string;
  notAfter: string;
};

/**
 * The part of the certificate fingerprint the manager reads out for pairing: 128 bits, so a
 * look-alike certificate cannot be ground out. Discovery broadcasts only the first
 * DISCOVERY_CHECK_HEX characters, which locate a hub but are never enough to pair with it.
 */
export const PAIRING_CHECK_HEX = 32;
export const DISCOVERY_CHECK_HEX = 12;

export function pairingCheckOf(fingerprint: string) {
  return fingerprint.slice(0, PAIRING_CHECK_HEX);
}

export function fingerprintOf(certificatePem: string) {
  return createHash("sha256").update(new X509Certificate(certificatePem).raw).digest("hex");
}

/** A new self-signed certificate for the hub. Names are the hub's host name and LAN addresses. */
export function createHubIdentity(input: {
  commonName: string;
  dnsNames: string[];
  ipAddresses: string[];
  validDays: number;
  now?: Date;
}): HubIdentity {
  const now = input.now ?? new Date();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const notBefore = new Date(now.getTime() - 5 * 60_000);
  const notAfter = new Date(now.getTime() + input.validDays * 86_400_000);
  const name = sequence(set(sequence(oid("2.5.4.3"), utf8(input.commonName.slice(0, 64)))));
  const altNames = [
    ...input.dnsNames.map((dns) => tlv(0x82, Buffer.from(dns, "ascii"))),
    ...input.ipAddresses.filter((ip) => isIP(ip)).map((ip) => tlv(0x87, ipBytes(ip))),
  ];
  const extensions = [
    sequence(oid("2.5.29.19"), boolean(true), octets(sequence())),
    sequence(oid("2.5.29.15"), boolean(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))),
    sequence(oid("2.5.29.37"), octets(sequence(oid("1.3.6.1.5.5.7.3.1")))),
    ...(altNames.length ? [sequence(oid("2.5.29.17"), octets(sequence(...altNames)))] : []),
  ];
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    name,
    sequence(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    explicit(3, sequence(...extensions)),
  );
  const signature = sign("sha256", tbs, privateKey);
  const der = sequence(tbs, ECDSA_SHA256, bitString(signature));
  const certificatePem = `-----BEGIN CERTIFICATE-----\n${der
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")
    .trimEnd()}\n-----END CERTIFICATE-----\n`;
  const certificate = new X509Certificate(certificatePem);
  if (!certificate.verify(publicKey)) throw new Error("The new hub certificate does not verify");
  return {
    certificatePem,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fingerprint: fingerprintOf(certificatePem),
    notAfter: notAfter.toISOString(),
  };
}

/** True when the key belongs to the certificate (guards against a mismatched secret store). */
export function identityMatches(identity: Pick<HubIdentity, "certificatePem" | "privateKeyPem">) {
  try {
    return new X509Certificate(identity.certificatePem).checkPrivateKey(
      createPrivateKey(identity.privateKeyPem),
    );
  } catch {
    return false;
  }
}
