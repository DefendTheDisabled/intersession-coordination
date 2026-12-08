import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

/** Read through one descriptor and test EOF, including on procfs where st_size is zero. */
export async function boundedRead(file: FileHandle, buffer: Buffer): Promise<Buffer | undefined> {
  let used = 0;
  while (used < buffer.length) {
    const { bytesRead } = await file.read(buffer, used, buffer.length - used, null);
    if (bytesRead === 0) return buffer.subarray(0, used);
    used += bytesRead;
  }
}

export async function boundedFile(path: string, buffer: Buffer): Promise<Buffer | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try { return (await file.stat()).isFile() ? await boundedRead(file, buffer) : undefined; }
  finally { await file.close(); }
}
