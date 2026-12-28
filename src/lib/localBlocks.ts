// Reads and deletes files that mistlib stored on this origin, without asking
// peers. mistlib itself has no such call: storage_get announces the CID of a
// missing block to every connected peer. Ported from mistseed's local-blocks.
export const BLOCK_DIR = "mistlib-blocks";
const CID = /^baf[a-z2-7]{20,80}$/;
/** A CIDv1 of raw bytes with SHA-256, as a manifest lists its chunks. */
const CHUNK_CID = /bafkrei[a-z2-7]{52}/g;

/** Undefined when it does not exist. Any other failure throws: unreadable is not absent. */
export async function found<T>(entry: Promise<T>): Promise<T | undefined> {
  try {
    return await entry;
  } catch (error) {
    if ((error as DOMException | undefined)?.name === "NotFoundError") return undefined;
    throw error;
  }
}

export async function openDir(name: string): Promise<FileSystemDirectoryHandle | undefined> {
  if (!navigator.storage?.getDirectory) return undefined;
  return found((await navigator.storage.getDirectory()).getDirectoryHandle(name));
}

export async function readBlock(dir: FileSystemDirectoryHandle, cid: string): Promise<Uint8Array | undefined> {
  const handle = await found(dir.getFileHandle(cid));
  const file = handle && (await found(handle.getFile()));
  return file && new Uint8Array(await file.arrayBuffer());
}

/** Only for small files: the only chunk that the manifest `cid` lists. */
async function findChunk(dir: FileSystemDirectoryHandle, cid: string): Promise<string | undefined> {
  const manifest = CID.test(cid) ? await readBlock(dir, cid) : undefined;
  const chunks = manifest && new TextDecoder("latin1").decode(manifest).match(CHUNK_CID);
  return chunks?.length === 1 ? chunks[0] : undefined;
}

/** The content of a stored file of one chunk. Undefined when a block of it is not on this device; throws when it cannot be read. */
export async function readLocalFile(cid: string): Promise<Uint8Array | undefined> {
  const dir = await openDir(BLOCK_DIR);
  const chunk = dir && (await findChunk(dir, cid));
  return chunk ? readBlock(dir, chunk) : undefined;
}

export async function deleteLocalFile(cid: string): Promise<void> {
  const dir = await openDir(BLOCK_DIR);
  const chunk = dir && (await findChunk(dir, cid));
  if (!dir || !chunk) return;
  // The chunk first: without it the manifest gives nothing away.
  for (const name of [chunk, cid]) await found(dir.removeEntry(name));
}
