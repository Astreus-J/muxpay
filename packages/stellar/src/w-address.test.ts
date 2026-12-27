import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { decodeWAddress, encodeWAddress, InvalidWAddressError, isValidWAddress, MAX_MUX_ID } from "./w-address.js";

interface ValidVector {
  source: string;
  title: string;
  strkey: string;
  contractId: string;
  id: string;
}
interface InvalidVector {
  source: string;
  reason: string;
  strkey: string;
}

const readJson = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as T;
const vectors = readJson<{ valid: ValidVector[]; invalid: InvalidVector[] }>("sep23-muxed-contract-vectors.json");

/**
 * A second implementation written from the SEP-23 text only: version byte, payload, CRC16 (polynomial 0x1021,
 * initial value 0, checksum appended low byte first), RFC 4648 base32 without padding. It shares no code with
 * the SDK, so agreement between the two is evidence that the SDK helpers match the specification.
 */
const reference = {
  alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
  crc16(bytes: Uint8Array): number {
    let crc = 0;
    for (const byte of bytes) {
      crc ^= byte << 8;
      for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  },
  base32(bytes: Uint8Array): string {
    let out = "";
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        out += this.alphabet[(buffer >> (bits - 5)) & 31];
        bits -= 5;
      }
      buffer &= (1 << bits) - 1;
    }
    if (bits > 0) out += this.alphabet[(buffer << (5 - bits)) & 31];
    return out;
  },
  strkey(versionByte: number, payload: Uint8Array): string {
    const body = Uint8Array.from([versionByte, ...payload]);
    const crc = this.crc16(body);
    return this.base32(Uint8Array.from([...body, crc & 0xff, crc >> 8]));
  },
  contract(hash: Uint8Array): string {
    return this.strkey(2 << 3, hash);
  },
  muxedContract(hash: Uint8Array, id: bigint): string {
    const idBytes = new Uint8Array(8);
    new DataView(idBytes.buffer).setBigUint64(0, id, false);
    return this.strkey(22 << 3, Uint8Array.from([...hash, ...idBytes]));
  },
};

const randomHash = (): Uint8Array => Uint8Array.from(randomBytes(32));
const randomId = (): bigint => BigInt(`0x${randomBytes(8).toString("hex")}`);
const VAULT = "CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG";

describe("the reference implementation", () => {
  it("reproduces every SEP-23 vector, so it can be used as an oracle", () => {
    for (const v of vectors.valid) {
      const { contractId, id } = { contractId: v.contractId, id: BigInt(v.id) };
      const hash = StrKey.decodeContract(contractId);
      expect(reference.contract(hash)).toBe(contractId);
      expect(reference.muxedContract(hash, id)).toBe(v.strkey);
    }
  });
});

describe("encodeWAddress and decodeWAddress", () => {
  it.each(vectors.valid)("matches the vector: $title ($source)", (v) => {
    expect(encodeWAddress(v.contractId, BigInt(v.id))).toBe(v.strkey);
    expect(decodeWAddress(v.strkey)).toEqual({ contractId: v.contractId, id: BigInt(v.id) });
    expect(isValidWAddress(v.strkey)).toBe(true);
  });

  it("round-trips 2000 random contracts and ids, and agrees with the independent implementation", () => {
    for (let i = 0; i < 2000; i++) {
      const hash = randomHash();
      const id = randomId();
      const contractId = reference.contract(hash);
      const w = encodeWAddress(contractId, id);
      expect(w).toBe(reference.muxedContract(hash, id));
      expect(w).toMatch(/^W[A-Z2-7]{68}$/);
      expect(decodeWAddress(w)).toEqual({ contractId, id });
    }
  });

  it.each([0n, 1n, 1001n, 2n ** 31n, 2n ** 32n - 1n, 2n ** 32n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 53n + 1n, 2n ** 63n - 1n, 2n ** 63n, MAX_MUX_ID])(
    "keeps the id %s exactly",
    (id) => {
      const decoded = decodeWAddress(encodeWAddress(VAULT, id));
      expect(decoded.id).toBe(id);
      expect(typeof decoded.id).toBe("bigint");
    },
  );

  it("is the address the testnet accepted in E-01 (vault, mux id 1001)", () => {
    const fixture = readJson<{ vaultContractId: string; destinationW: string; muxId: string }>("cap84-sac-transfer-event.json");
    expect(encodeWAddress(fixture.vaultContractId, BigInt(fixture.muxId))).toBe(fixture.destinationW);
    expect(decodeWAddress(fixture.destinationW)).toEqual({ contractId: fixture.vaultContractId, id: 1001n });
  });

  it("gives distinct addresses for distinct ids and for distinct contracts", () => {
    const seen = new Set<string>();
    for (let id = 0n; id < 500n; id++) seen.add(encodeWAddress(VAULT, id));
    expect(seen.size).toBe(500);
    expect(encodeWAddress(reference.contract(randomHash()), 7n)).not.toBe(encodeWAddress(VAULT, 7n));
  });
});

describe("invalid input", () => {
  it.each(vectors.invalid)("rejects the vector: $reason", (v) => {
    expect(isValidWAddress(v.strkey)).toBe(false);
    expect(() => decodeWAddress(v.strkey)).toThrow(InvalidWAddressError);
  });

  it("rejects every single-character change of a valid address, including the unused trailing bit", () => {
    const valid = encodeWAddress(VAULT, 1001n);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let accepted = 0;
    let tried = 0;
    for (let i = 1; i < valid.length; i++) {
      for (const ch of alphabet) {
        if (ch === valid[i]) continue;
        tried++;
        if (isValidWAddress(valid.slice(0, i) + ch + valid.slice(i + 1))) accepted++;
      }
    }
    expect(tried).toBe(68 * 31);
    expect(accepted).toBe(0);
  });

  it("rejects wrong lengths, case, padding and whitespace", () => {
    const valid = encodeWAddress(VAULT, 1001n);
    for (const bad of [
      "",
      "W",
      valid.slice(0, -1),
      `${valid}A`,
      valid.toLowerCase(),
      ` ${valid}`,
      `${valid} `,
      `${valid}\n`,
      `${valid}=`,
      valid.replace("W", "w"),
    ]) {
      expect(isValidWAddress(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects other strkey types in place of a W address", () => {
    const g = StrKey.encodeEd25519PublicKey(randomBytes(32));
    for (const other of [VAULT, g, StrKey.encodeMed25519PublicKey(Buffer.concat([randomBytes(32), Buffer.alloc(8)]))]) {
      expect(isValidWAddress(other), other.slice(0, 1)).toBe(false);
      expect(() => decodeWAddress(other)).toThrow(InvalidWAddressError);
    }
  });

  it("never throws from isValidWAddress, whatever it is given", () => {
    for (const value of [undefined, null, 0, 1001, 1001n, {}, [], true, Symbol("x")]) {
      expect(isValidWAddress(value)).toBe(false);
    }
  });

  it("refuses ids outside 0 to 2^64 - 1, and ids that are not bigint", () => {
    for (const id of [-1n, MAX_MUX_ID + 1n, 2n ** 70n]) {
      expect(() => encodeWAddress(VAULT, id)).toThrow(expect.objectContaining({ reason: "invalid_mux_id" }));
    }
    // A number could silently round above 2^53, so it is refused even when it looks harmless.
    for (const id of [1001, 0, Number.MAX_SAFE_INTEGER, 1.5, NaN, "1001", null, undefined]) {
      expect(() => encodeWAddress(VAULT, id as unknown as bigint)).toThrow(expect.objectContaining({ reason: "invalid_mux_id" }));
    }
  });

  it("refuses anything that is not a valid C... contract id", () => {
    const g = StrKey.encodeEd25519PublicKey(randomBytes(32));
    const w = encodeWAddress(VAULT, 1n);
    for (const contractId of ["", VAULT.slice(0, -1), VAULT.toLowerCase(), g, w, `${VAULT} `, "C", undefined, null, 5]) {
      expect(() => encodeWAddress(contractId as unknown as string, 1n)).toThrow(expect.objectContaining({ reason: "invalid_contract_id" }));
    }
  });

  it("does not put the rejected input in the error", () => {
    // A throwaway secret seed generated now, so no key-shaped literal sits in the repository.
    const secretLooking = StrKey.encodeEd25519SecretSeed(randomBytes(32));
    for (const run of [() => decodeWAddress(secretLooking), () => encodeWAddress(secretLooking, 1n)]) {
      try {
        run();
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidWAddressError);
        expect(String((err as Error).message) + String((err as Error).stack)).not.toContain(secretLooking.slice(0, 20));
      }
    }
  });
});
