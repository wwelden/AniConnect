import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeGroup, JournalStore } from "./undo";

/** One writer per account. The operator supplies a persistent, private directory and a separate key. */
export function journalStorage(env: Record<string, string | undefined> = process.env) {
  const dir = env.ANICONNECT_UNDO_DIR?.trim();
  if (!dir) return undefined;
  const secret = env.ANICONNECT_UNDO_KEY?.trim();
  if (!secret || secret.length < 32)
    throw new Error("ANICONNECT_UNDO_DIR requires an ANICONNECT_UNDO_KEY of at least 32 characters.");
  return (account: string): JournalStore => {
    const derive = (label: string) =>
      createHmac("sha256", secret)
        .update(label + ":" + account)
        .digest();
    const file = join(dir, derive("file").toString("hex") + ".undo");
    const key = derive("journal-v1");
    return {
      async load() {
        try {
          const raw = await readFile(file);
          const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
          decipher.setAuthTag(raw.subarray(12, 28));
          const data = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
          return JSON.parse(data.toString("utf8")) as ChangeGroup[];
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw new Error("Cannot read encrypted undo history. Check the storage volume and key.");
        }
      },
      async save(groups) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (!groups.length) return rm(file, { force: true });
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const data = Buffer.concat([cipher.update(JSON.stringify(groups)), cipher.final()]);
        const temp = file + "." + iv.toString("hex");
        try {
          await writeFile(temp, Buffer.concat([iv, cipher.getAuthTag(), data]), { mode: 0o600, flag: "wx" });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
      },
    };
  };
}
