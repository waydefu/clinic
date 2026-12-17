// 客人預約頁上方的診所公告（OWNER-ANSWERS-2026-12-17）。
// 純文字：只用 textContent，內容裡的 < > 原樣顯示；讀不到、空的、壞的都是「什麼都不顯示」，
// 不擋預約，也不留空框。

const READ_TIMEOUT_MS = 5000;

/** 只接受 { title, body } 都是非空字串的公告；其他一律當沒有。 */
function shown(payload) {
  const announcement = payload?.announcement;
  return typeof announcement?.title === 'string' &&
    announcement.title !== '' &&
    typeof announcement.body === 'string' &&
    announcement.body !== ''
    ? announcement
    : undefined;
}

/**
 * 讀已發布的公告並放進 container（一個一直存在、aria-live 的空容器）。
 * 容器本身不佔版面；公告框只在有公告時才建立。
 */
export async function showClinicAnnouncement(
  container,
  { fetchImpl = globalThis.fetch.bind(globalThis) } = {}
) {
  let announcement;
  try {
    const response = await fetchImpl('/v1/announcement', {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS)
    });
    if (response.ok) announcement = shown(await response.json());
  } catch {
    // 讀不到就是沒有公告。
  }
  if (announcement === undefined) {
    container.replaceChildren();
    return;
  }
  const box = document.createElement('section');
  box.className = 'clinic-announcement';
  const title = document.createElement('strong');
  title.textContent = announcement.title;
  // 一行一段：段落之間才留得出空隙，客人分得出是幾件事。
  const lines = announcement.body
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const paragraph = document.createElement('p');
      paragraph.textContent = line;
      return paragraph;
    });
  box.append(title, ...lines);
  placeWithoutMoving(container, box);
}

/**
 * 公告晚到時，客人可能已經在點、在打字：跟著補捲公告的高度，手指下的按鈕不會被往下推。
 * 還沒開始操作的人照常看到公告出現在上方。
 */
function placeWithoutMoving(container, box) {
  if (
    !(globalThis.scrollY > 0) &&
    globalThis.navigator?.userActivation?.hasBeenActive !== true
  ) {
    container.replaceChildren(box);
    return;
  }
  // 量目前這一步的卡片（同一欄最後一個看得見的）：容器量不到公告的下外距，緊接著的
  // 訊息列會黏在頂端，黏住時不會動。
  const step = [...container.parentElement.children].findLast(
    (element) => element.getClientRects().length > 0
  );
  const before = step.getBoundingClientRect().top;
  container.replaceChildren(box);
  globalThis.scrollBy({
    top: step.getBoundingClientRect().top - before,
    behavior: 'instant'
  });
}
