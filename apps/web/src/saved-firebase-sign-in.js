// Firebase Auth 沒有啟動（拿不到設定）時，SDK 的 signOut 用不了；這裡直接清掉它存在
// 這台電腦上的登入。存放位置照已安裝的 @firebase/auth：IndexedDB 的這個資料庫只放
// Firebase Auth 的資料，localStorage／sessionStorage 的 key 一律是 `firebase:` 開頭。
// 位置若隨 SDK 升級改變，calendar-pilot-signout.test.ts 會失敗。
const DB_NAME = 'firebaseLocalStorageDb';
const STORE_NAME = 'firebaseLocalStorage';

export async function clearSavedFirebaseSignIn() {
  for (const storage of [localStorage, sessionStorage])
    for (const key of Object.keys(storage))
      if (key.startsWith('firebase:')) storage.removeItem(key);

  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    // 還沒有資料庫時 open 會建立一個；建成 SDK 認得的樣子，之後登入才用得了。
    request.onupgradeneeded = () =>
      request.result.createObjectStore(STORE_NAME, { keyPath: 'fbase_key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains(STORE_NAME)) return;
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(STORE_NAME).clear();
    });
  } finally {
    db.close();
  }
}
