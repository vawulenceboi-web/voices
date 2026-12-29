// Writes model chunks into the browser's private file system (OPFS).
// Chunks arrive in order, so a file's length doubles as its progress marker.
let handle
let openName

onmessage = async ({ data: { id, name, offset, chunk, size } }) => {
  try {
    if (openName !== name) {
      handle?.close()
      handle = undefined
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('voice-model-v1', { create: true })
      handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle()
      openName = name
    }
    handle.truncate(offset) // drop a half-written chunk left by a crash
    const written = handle.write(new Uint8Array(chunk), { at: offset })
    if (written !== chunk.byteLength) throw new Error('This phone is out of storage space')
    handle.flush()
    if (offset + written === size) {
      handle.close()
      handle = openName = undefined
    }
    postMessage({ id })
  } catch (error) {
    postMessage({ id, error: String(error?.message || error) })
  }
}
