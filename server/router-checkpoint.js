import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { canonicalSha256 } from "./canonical.js";

const MAX_BYTES = 16 * 1024 * 1024;
const CHECKPOINT_NAME = /^\d{20}\.checkpoint$/;

// The key and private directory belong to the same origin that verifies Router receipts.
export function routerCheckpointStore(resolveBindings, environment = process.env) {
  const directory = environment.PROGRAMMABLE_ROUTER_CHECKPOINT_DIR;
  const secret = environment.PROGRAMMABLE_ROUTER_CHECKPOINT_KEY;
  if (!directory || !isAbsolute(directory) || !/^[a-f0-9]{64}$/i.test(secret ?? "")) return null;
  let binding;
  try {
    binding = canonicalSha256("programmable.verified-router-checkpoint-bindings.v1", resolveBindings());
  } catch { return null; }
  const root = join(directory, binding.slice("sha256:".length));
  const sign = (body) => createHmac("sha256", Buffer.from(secret, "hex"))
    .update("programmable.verified-router-checkpoint.v1\0").update(binding).update(body).digest();
  const files = async () => (await readdir(root)).filter(name => CHECKPOINT_NAME.test(name)).sort().reverse();

  async function load() {
    let names;
    try { names = await files(); } catch { return null; }
    for (const name of names.slice(0, 2)) {
      let handle;
      try {
        handle = await open(join(root, name), "r");
        const info = await handle.stat();
        if (!info.isFile() || info.size <= 32 || info.size > MAX_BYTES) continue;
        const data = await handle.readFile();
        const body = data.subarray(32);
        if (data.length !== info.size || !timingSafeEqual(data.subarray(0, 32), sign(body))) continue;
        const snapshot = JSON.parse(body.toString("utf8"));
        if (snapshot.trustedCurrent === true && snapshot.status === "current" &&
          `${snapshot.asOfBlock}`.padStart(20, "0") + ".checkpoint" === name &&
          Array.isArray(snapshot.entries) && snapshot.verifiedIdentityCount === snapshot.entries.length) return snapshot;
      } catch { /* An unreadable checkpoint leaves the earlier verified state available. */ }
      finally { if (handle) await handle.close().catch(() => {}); }
    }
    return null;
  }

  async function save(snapshot) {
    if (snapshot.status !== "current" || snapshot.trustedCurrent !== true ||
      typeof snapshot.asOfBlock !== "string" || !/^\d{1,20}$/.test(snapshot.asOfBlock) || !Array.isArray(snapshot.entries) ||
      snapshot.verifiedIdentityCount !== snapshot.entries.length) return false;
    const body = Buffer.from(JSON.stringify(snapshot));
    if (body.length + 32 > MAX_BYTES) return false;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const target = join(root, snapshot.asOfBlock.padStart(20, "0") + ".checkpoint");
    const temp = join(root, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, Buffer.concat([sign(body), body]), { mode: 0o600, flag: "wx" });
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
    // Block-ordered files keep a slower concurrent writer from replacing a newer checkpoint.
    for (const name of (await files()).slice(2)) await rm(join(root, name), { force: true });
    return true;
  }
  return { load, save };
}
