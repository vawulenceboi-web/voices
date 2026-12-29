// Small on-device store for the learned voice and half-finished work, so a page
// that runs out of memory can carry on from the last completed stage.
const DB = 'phone-voice'
const STORE = 'state'

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function use<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode)
      const request = action(transaction.objectStore(STORE))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = transaction.onerror = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

export const loadState = <T>(key: string) => use<T | undefined>('readonly', store => store.get(key))
export const saveState = (key: string, value: unknown) => use('readwrite', store => store.put(value, key))
export const clearState = (key: string) => use('readwrite', store => store.delete(key))
