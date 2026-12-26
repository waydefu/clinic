// 日曆審核頁的時間寫法、兩邊逐欄比對、同步指標與時段分組（CAL-UI-2）。
// DOM 只用 createElement／textContent：HTML 字串只允許在受審的進入點。

import { calendarBlockTakesSlot } from '../public/vendor/domain/calendar-slot-occupancy.js';
import {
  SLOT_DURATION_MINUTES,
  SLOT_MINUTE_MARKS,
  TAIPEI_TIME_ZONE
} from '../public/vendor/domain/schedule.js';

const SLOT_MS = SLOT_DURATION_MINUTES * 60_000;

const DAY_FORMAT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TAIPEI_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'narrow'
});
// h23 而不是 hour12: false：後者在部分引擎把午夜寫成 24:00。
const CLOCK_FORMAT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TAIPEI_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function parts(format, iso) {
  return Object.fromEntries(
    format.formatToParts(new Date(iso)).map((part) => [part.type, part.value])
  );
}

/** 台北日期：key 比較是否同一天，label 是畫面寫法「12月9日（三）」。 */
export function taipeiDay(iso) {
  const p = parts(DAY_FORMAT, iso);
  return {
    key: `${p.year}-${p.month}-${p.day}`,
    month: p.month,
    label: `${p.month}月${p.day}日（${p.weekday}）`
  };
}

export function taipeiClock(iso) {
  const p = parts(CLOCK_FORMAT, iso);
  return `${p.hour}:${p.minute}`;
}

/** 整頁唯一的日期時間寫法：「12月9日（三）10:00」；拆成日期與時間兩段。 */
export function timeParts(iso) {
  return [taipeiDay(iso).label, taipeiClock(iso)];
}

export function displayTime(iso) {
  return timeParts(iso).join('');
}

/** 預約一律 30 分鐘，只寫開始；忙碌或長度不同時才寫到幾點結束。 */
const isOneSlot = (item) =>
  !item?.startsAt ||
  Date.parse(item.endsAt) - Date.parse(item.startsAt) === SLOT_MS;

/**
 * 時間範圍拆成不可斷開的片段，片段之間才可換行。同一天不重複日期：
 * 「12月9日（三）」「10:00–10:30」；跨日各帶自己的日期。
 */
export function rangeParts(startsAt, endsAt) {
  const start = taipeiDay(startsAt);
  const end = taipeiDay(endsAt);
  if (start.key === end.key)
    return [start.label, `${taipeiClock(startsAt)}–${taipeiClock(endsAt)}`];
  return [
    start.label,
    `${taipeiClock(startsAt)}–`,
    end.label,
    taipeiClock(endsAt)
  ];
}

export const CLINIC_SOURCE = '診所';
export const GOOGLE_SOURCE = 'Google 日曆';
export const NO_CLINIC = '診所沒有這筆';
const TIME_FIELD = '時間（台北）';

function timed(item, startOnly) {
  if (!item?.startsAt || !item?.endsAt) return null;
  return startOnly
    ? timeParts(item.startsAt)
    : rangeParts(item.startsAt, item.endsAt);
}

/**
 * 逐欄比對：每列一個欄位，診所與 Google 的值各標來源；兩邊相同時只列一次。
 * 時間一定列出；內容（標題）只在兩邊不同時列出，相同時卡片標題已經寫了。
 * 值是時間片段陣列，或一般文字（一般文字可以照常換行）。
 */
export function compareRows(candidate) {
  const startOnly =
    !isBusy(candidate) && isOneSlot(candidate.before) && isOneSlot(candidate);
  const clinic =
    timed(candidate.before, startOnly) ??
    (lacksClinicTime(candidate) ? '現在讀不到時間' : NO_CLINIC);
  const google =
    timed(candidate, startOnly) ??
    (candidate.kind === 'cancel_appointment' ||
    candidate.kind === 'release_block' ||
    isGone(candidate)
      ? '已刪除'
      : '時間無法判讀');
  /** @type {{ field: string, clinic: string | string[], google: string | string[], source?: string, same: boolean }[]} */
  const rows = [
    {
      field: TIME_FIELD,
      clinic,
      google,
      // 事件已經刪掉了：寫的是它原本的時間。
      source:
        neverClosed(candidate) && candidate.startsAt
          ? `${GOOGLE_SOURCE}原本`
          : undefined,
      same:
        // 比時間本身，不比畫面字串：字串沒有年份，跨年同月日會被當成相同。
        Array.isArray(clinic) && Array.isArray(google)
          ? ['startsAt', 'endsAt'].every(
              (edge) =>
                Date.parse(candidate.before[edge]) ===
                Date.parse(candidate[edge])
            )
          : clinic === google
    }
  ];
  if (
    candidate.before &&
    candidate.before.displayLabel !== candidate.displayLabel
  )
    rows.push({
      field: '內容',
      clinic: readableLabel(candidate.before.displayLabel),
      google: readableLabel(candidate.displayLabel),
      same: false
    });
  return rows;
}

/**
 * 卡片標題與確認文字裡的「哪一筆」。連到診所預約時寫患者姓名；沒有姓名時，
 * 通用的「診所預約」改寫「這筆預約」，不會出現「「診所預約」的預約」。
 * 測試日曆自己的標題照原樣，只把開頭的代碼換掉（「測試患者 17 初診 止鼾」）。
 */
export function candidateSubject({
  appointmentPatientName: name,
  displayLabel: label
}) {
  // 伺服器不留標題的事件（可能有個資）只有代稱，不當成名字寫出來。
  const generic =
    label === '診所預約'
      ? '這筆預約'
      : /^(格式需修正|未對應事件)$/.test(label) && '這個事件';
  if (!name && generic) return { who: generic, booking: generic };
  const who = `「${name || readableLabel(label)}」`;
  return { who, booking: `${who}的預約` };
}

/** 測試患者代碼「A01」不給員工看，寫成「測試患者 1」；送出的值仍是代碼。 */
export function patientLabel(patientCode) {
  const number = Number(String(patientCode).replace(/\D/g, ''));
  return Number.isInteger(number) && number > 0
    ? `測試患者 ${number}`
    : '測試患者';
}

/**
 * 標題開頭的測試患者代碼（「A17，初診，止鼾」）換成「測試患者 17，初診，止鼾」。
 * 只改顯示；存的資料與送出的值不變。
 */
export function readableLabel(label) {
  return String(label).replace(/^A(?:0[1-9]|[12]\d|30)(?=，| |$)/, (code) =>
    patientLabel(code)
  );
}

export function candidateCategory(candidate) {
  if (candidate.kind === 'unmatched' || candidate.status === 'unmatched')
    return 'unmatched';
  if (candidate.kind === 'invalid_format') return 'invalid';
  if (candidate.kind === 'conflict' || candidate.status === 'conflict')
    return 'conflict';
  if (candidate.kind.includes('appointment')) return 'appointment';
  return 'busy';
}

export function candidateGroup(candidate) {
  // 標題讀得出是誰：和標題一樣算「預約」，不算「要看一下」。
  if (candidate.titlePrefill !== undefined) return 'appointment';
  const category = candidateCategory(candidate);
  // 兩邊都改過、被刪除的預約也是預約（UI-RESCORE-FIXES-2026-12-25）。
  if (category === 'conflict')
    return isBusy(candidate) ? 'busy' : 'appointment';
  return category === 'appointment' || category === 'busy' ? category : 'look';
}

/**
 * 伺服器的候選換成畫面要說的樣子（送出的編號與版本不變）。
 * - 還沒採用過的忙碌事件在 Google 上又改了一次，伺服器記成 update_block，before 是
 *   上一次的 Google 時間。診所從來沒有這一段，所以照新的忙碌時段說。
 *   還沒採用就在 Google 上刪掉的（neverClosed）也一樣，診所那一欄不寫時間；
 *   刪掉的事件常常不帶時間，寫的是 before 那個它原本的時間。
 * - 清單沒帶診所的時間：用單筆預約讀到的補上；已取消、爽約的不補，那不是現在的時間。
 * - visit：診所這筆已到診或看完，時間不能再改（伺服器一定拒絕採用）。
 */
export function shownCandidate(candidate, booking) {
  if (candidate.kind === 'update_block' && !candidate.appointmentId)
    return { ...candidate, kind: 'create_block', before: null };
  if (neverClosed(candidate))
    return {
      ...candidate,
      ...candidate.before,
      kind: candidate.kind,
      before: null
    };
  if (
    lacksClinicTime(candidate) &&
    booking?.startsAt &&
    !/cancelled|no_show/.test(booking.status)
  )
    candidate = {
      ...candidate,
      before: { ...booking, displayLabel: candidate.displayLabel }
    };
  return VISIT_WORDS[booking?.status] && isPendingMove(candidate)
    ? { ...candidate, visit: booking.status }
    : candidate;
}
/** Google 上的忙碌還沒加進診所就刪掉了：客人一直約得到那段時間。 */
export const neverClosed = (candidate) =>
  candidate.kind === 'release_block' && !candidate.appointmentId;
const VISIT_WORDS = { arrived: '到診', completed: '看完' };

const isPendingMove = (candidate) =>
  candidate.kind === 'update_appointment' && candidate.status === 'pending';

/**
 * 依預約日期由近到遠排（兩邊不同時看較早的那一個）；讀不到時間的留在最後，照原本
 * 的先後。只影響畫面：清單由伺服器一次給完，沒有分頁。
 */
export const byDate = (candidates) => {
  const day = ({ before, startsAt }) =>
    Math.min(
      ...[before?.startsAt, startsAt].map((at) => Date.parse(at) || Infinity)
    );
  return candidates.sort((a, b) => day(a) - day(b) || 0);
};

/** 連到診所預約的變更，診所一定有這筆；沒有時間是讀不到，不能說「沒有」。 */
export const lacksClinicTime = (candidate) =>
  !candidate.before &&
  (typeof candidate.appointmentId === 'string' ||
    candidate.kind === 'update_appointment' ||
    candidate.kind === 'cancel_appointment');

/** 要不要另外讀診所這一筆：清單沒帶時間的，或可能已到診的（看診時間已到或快到）。 */
export const needsBooking = (candidate, now = Date.now()) =>
  candidate.displayLabel === '診所預約' &&
  Boolean(candidate.appointmentId) &&
  (lacksClinicTime(candidate) ||
    (isPendingMove(candidate) &&
      Date.parse(candidate.before.startsAt) < now + 86_400_000));

/** Google 日曆上的那一天；沒有時間的（整天的）只打開日曆。 */
export const googleDayUrl = (iso) =>
  `https://calendar.google.com/calendar/r${iso ? `/day/${taipeiDay(iso).key.replaceAll('-', '/')}` : ''}`;

/** 對不到客人、Google 上又已經刪掉的事件：伺服器只留這個標題。 */
export const isGone = (candidate) =>
  candidate.displayLabel === 'Google 上已刪除的事件';

function isBusy(candidate) {
  return (
    candidate.kind.includes('block') ||
    String(candidate.displayLabel).startsWith('忙碌')
  );
}

/** 一句話標題：[前（{}＝誰）, 重點, 刪除？]。 */
const HEADLINES = {
  unmatched: ['這個事件', '找不到是哪位客人'],
  invalid: ['這個事件', '要看一下'],
  conflict: ['{}的時間', '兩邊都改過'],
  update_appointment: ['{}的時間', '被改了'],
  update_block: ['{}的時間', '被改了'],
  cancel_appointment: ['{}的預約在 Google 日曆', '被刪除了', true],
  release_block: ['忙碌時段', '被刪了', true],
  create_appointment: ['日曆上多了', '一筆預約'],
  create_block: ['日曆上多了', '忙碌時段'],
  gone: ['日曆上有一筆', '被刪掉了', true]
};

function headlineKey(candidate) {
  // 標題讀得出是誰，或找到可能的客人：就是日曆上多了一筆預約，不說找不到客人。
  if (candidate.titlePrefill || candidate.suggestedPatientId)
    return 'create_appointment';
  if (isGone(candidate)) return 'gone';
  const category = candidateCategory(candidate);
  // 被刪掉的預約不管診所有沒有改過，都說被刪了，不說「兩邊都改過」。
  return candidate.kind !== 'cancel_appointment' && HEADLINES[category]
    ? category
    : candidate.kind;
}

export function candidateHeadline(candidate, block) {
  // 不能直接新增、標題也讀不出是誰：標題就寫為什麼，不說「找不到客人」又在下面講別的。
  if (block !== undefined && candidate.titlePrefill === undefined)
    return {
      before: '',
      mark: block.reason.replace(/。$/, ''),
      deleted: false
    };
  const [before, mark, deleted = false] = HEADLINES[headlineKey(candidate)] ?? [
    '日曆上有一筆',
    '變更要確認'
  ];
  const who =
    candidate.appointmentPatientName ||
    (isBusy(candidate) ? '忙碌時段' : candidateSubject(candidate).who);
  return {
    before: before.replace('{}', () => who).replace('預約的預約', '預約'),
    mark,
    deleted
  };
}

const BUSY_EFFECT = {
  create_block: '新增後，客人約不到這段時間',
  update_block: '採用後，客人約不到的時間跟著改',
  release_block: '解除後，客人約得到這段時間'
};

const KIND_WORDS = { initial: '初診', follow_up: '回診' };

/**
 * takeable：卡片上有「新增這筆預約」可以按，下一步就是按它。
 * busyOnly：現在只能設成忙碌，預約要到工作臺建立。「不採用」只記下這筆處理過，診所與
 * Google 日曆都不動，所以另外約好之後用它結掉這張卡。
 */
export function candidateDetail(candidate, takeable = false, busyOnly = false) {
  const label = readableLabel(candidate.displayLabel);
  const prefill = candidate.titlePrefill;
  if (prefill !== undefined)
    return `標題寫的是${prefill.name}，${KIND_WORDS[prefill.bookingKind]}`;
  if (isBusy(candidate))
    return [
      // 伺服器寫「忙碌：會議」（packages/domain 的 parseCalendarEntry）。
      label.startsWith('忙碌：') && `原因：${label.slice('忙碌：'.length)}`,
      candidate.status !== 'conflict' &&
        (neverClosed(candidate)
          ? '診所本來就沒有這段忙碌，不會變動'
          : BUSY_EFFECT[candidate.kind])
    ]
      .filter(Boolean)
      .join('。');
  if (isGone(candidate)) return '診所這邊沒有這筆預約，不用另外處理';
  // 對不到客人的事件，伺服器不留標題（可能有個資），要到日曆上看。
  if (candidate.displayLabel === '未對應事件')
    return candidate.suggestedPatientId
      ? ''
      : `請打開 Google 日曆，看這一筆寫的是誰，再${takeable ? '按「新增這筆預約」填上' : '到工作臺幫客人約'}`;
  // 審核後變成衝突的門診預約只能照診所的：寫出要改時間或取消該去哪裡。
  // 回應沒有說這筆是不是已到診，所以不能改的情形也一起寫，不叫人白跑一趟。
  const clinicOnly = candidate.visit
    ? `已經${VISIT_WORDS[candidate.visit]}，時間不能再改`
    : candidate.status === 'conflict' && candidate.kind !== 'conflict'
      ? `以診所的為準，要${candidate.kind === 'cancel_appointment' ? '取消請到工作臺取消；已完成的不能取消' : '改時間請到工作臺改期；已到診或已完成的不能改'}`
      : '';
  if (candidate.displayLabel === '格式需修正')
    return (
      clinicOnly ||
      `請先看 Google 日曆上的標題。${busyOnly ? '\n是忙碌：按「設成忙碌時段」\n是客人的預約：到工作臺建立，再按「不採用這筆事件」，最後刪掉 Google 日曆那一格\n都不是：按「不採用這筆事件」' : '是預約或忙碌就補上資料，都不是就不採用'}`
    );
  const what = candidate.appointmentPatientName
    ? // 標題已經寫了姓名；只有測試日曆的標題還有別的內容可以補。
      label.split(/^測試患者 \d+[，\s]*/)[1]?.replaceAll('，', ' ')
    : // 標題已經寫了同一段字，不再寫一次。
      HEADLINES[headlineKey(candidate)]?.[0].includes('{}')
      ? ''
      : `日曆上寫的是「${label}」`;
  return [
    what,
    clinicOnly,
    lacksClinicTime(candidate) && '請先按「重新讀取」，讀到時間再決定'
  ]
    .filter(Boolean)
    .join('。');
}

const TAKEOVER_NEXT =
  '請到 Google 日曆改成 30 分鐘、只有一次的，或到工作臺按「建立預約」另外約。';
const TAKEOVER_OFF_GRID =
  '時間沒有對到時段（初診整點或半點，回診 15 分或 45 分）。';

/**
 * 手打的事件能不能直接變成預約。可以就回傳 undefined；不行就回傳原因與下一步，
 * 卡片上直接寫出來，不等員工填完才說。這裡只看事件自己的時間與診所已經占用的
 * 時段；有沒有營業與別人剛約走，建立預約時由伺服器判定。
 */
export function takeoverBlock(candidate, availability, now = Date.now()) {
  const { startsAt, endsAt, titlePrefill } = candidate;
  if (startsAt === null || endsAt === null)
    return {
      reason: '這一格是整天的，或會重複。',
      next: TAKEOVER_NEXT
    };
  const start = Date.parse(startsAt);
  const end = Date.parse(endsAt);
  if (Number.isNaN(start) || Number.isNaN(end))
    return { reason: '這一格的時間讀不出來。', next: TAKEOVER_NEXT };
  if (start <= now)
    return {
      past: true,
      reason: '這個時間已經過了。',
      next: `不用補登的話，請按「${titlePrefill ? '不新增預約' : '標記已處理'}」。`
    };
  if (end - start !== SLOT_DURATION_MINUTES * 60_000)
    return {
      reason: `這一格不是 ${SLOT_DURATION_MINUTES} 分鐘。`,
      next: TAKEOVER_NEXT
    };
  const minute = new Date(start).getUTCMinutes();
  if (minute % 15 !== 0)
    return { reason: TAKEOVER_OFF_GRID, next: TAKEOVER_NEXT };
  const kind = titlePrefill?.bookingKind;
  if (kind !== undefined && !SLOT_MINUTE_MARKS[kind].includes(minute))
    return {
      reason: `標題寫${KIND_WORDS[kind]}，但${TAKEOVER_OFF_GRID}`,
      next: '請到 Google 日曆改時間或標題，或改用「建立預約」另外約。'
    };
  // 讀不到已約的時段：不能當成沒有人約。
  if (availability === undefined)
    return {
      reason: '現在讀不到哪些時段已經約了。',
      next: '請按「重新讀取」再試一次。'
    };
  // 開始的分鐘數就決定是初診還是回診，標題沒寫也一樣。
  const bookingKind = SLOT_MINUTE_MARKS.initial.includes(minute)
    ? 'initial'
    : 'follow_up';
  const used = availability.blocks.find((block) =>
    calendarBlockTakesSlot(block, { ...candidate, bookingKind })
  );
  if (!used) return undefined;
  return used.kind === 'busy'
    ? {
        reason: '這段時間已經設成不開放。',
        next: '請先解除不開放的設定，再回來新增；或改用「建立預約」約別的時間。'
      }
    : {
        reason: '這個時段已經有人約了。',
        next: '請改用「建立預約」約別的時段，或到 Google 日曆改成別的時間。'
      };
}

export function textNode(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  // 「Google 日曆」、「1月9日（六）14:30」（含到幾點）與引號裡的字整塊換行，不從
  // 中間拆開；一塊比整行還寬時才在塊內換行。
  if (tag !== 'p') node.textContent = text;
  else
    node.append(
      ...String(text)
        .split(/(「[^」]+」|Google 日曆|\d+月\d+日（.）[\d:–]+)/)
        .map((part, index) =>
          index % 2 ? textNode('span', 'cp-when', part) : part
        )
    );
  return node;
}

/**
 * 一段日期或時間再切成更小、不可斷開的塊：「9月4日」「（三）」、「09:00」「–09:30」。
 * 放大字級連整段都放不下時，只在這些塊之間換行，「09:」「9月」這種斷法不會出現。
 */
export function whenChunks(piece) {
  return piece.split(/(?=（)|(?=–.)/);
}

/** 每一段之間可以換行。 */
export const withBreaks = (nodes) =>
  nodes.flatMap((node, index) =>
    index === 0 ? [node] : [document.createElement('wbr'), node]
  );

/**
 * 每段日期或時間一個整塊的 span（.cp-when），塊與塊之間放 <wbr>（keep-all 下
 * 仍可在此換行）；塊裡再分成不斷行的小塊。一般文字原樣，放大字級時仍可換行。
 */
export function whenSpans(value) {
  if (!Array.isArray(value)) return [value];
  return withBreaks(
    value.map((piece) => {
      const block = textNode('span', 'cp-when', '');
      block.append(
        ...withBreaks(
          whenChunks(piece).map((chunk) => textNode('span', '', chunk))
        )
      );
      return block;
    })
  );
}

/**
 * 把 compareRows 畫進 <dl>：每一邊的時間是一塊，寫來源、日期與時間。choices 有這一邊
 * 的決定時，整塊就是那顆按鈕（最後一個元素是動作文字），時間不用再寫第二次。
 */
export function renderComparison(list, rows, choices = []) {
  for (const row of rows) {
    const isTime = row.field === TIME_FIELD;
    const group = textNode('div', isTime ? 'cp-time' : 'cp-wrote', '');
    group.append(
      textNode('dt', 'cp-sr', row.same ? row.field : `${row.field} 兩邊不同`)
    );
    const sides = row.same
      ? [['兩邊相同', row.google]]
      : [
          [CLINIC_SOURCE, row.clinic],
          [row.source ?? GOOGLE_SOURCE, row.google]
        ];
    // 換了一天：兩邊的日期加重，不會只看到時間不同。
    if (isTime && Array.isArray(row.clinic) && Array.isArray(row.google))
      group.classList.toggle('cp-moved', row.clinic[0] !== row.google[0]);
    for (const [index, [source, text]] of sides.entries()) {
      if (text === NO_CLINIC) continue;
      const detail = document.createElement('dd');
      if (isTime) {
        const block = choices[index] ?? textNode('div', '', '');
        const value = textNode(
          'span',
          Array.isArray(text) ? 'cp-value' : 'cp-note',
          ''
        );
        value.append(...whenSpans(text));
        block.classList.add('cp-side');
        block.prepend(textNode('span', '', source), ' ', value, ' ');
        detail.append(block);
      } else detail.textContent = `${source}寫「${text}」`;
      group.append(detail);
    }
    list.append(group);
  }
}

/** 待審清單一次最多列出的筆數（與伺服器的 CANDIDATE_LIST_LIMIT 一致）。 */
const CANDIDATE_LIST_LIMIT = 100;

/**
 * 清單少列了東西就說出來：比對同步狀態的筆數（待審＋衝突），或清單已滿。
 * 「未對應」不在狀態筆數裡，所以只有清單滿了才知道後面可能還有。
 */
export function incompleteListNotice(sync, candidates) {
  const listed = candidates.filter(
    ({ status }) => status === 'pending' || status === 'conflict'
  ).length;
  const missing = sync.pendingCandidateCount + sync.conflictCount - listed;
  if (candidates.length >= CANDIDATE_LIST_LIMIT)
    return `這裡一次最多列出 ${CANDIDATE_LIST_LIMIT} 筆，可能還有其他變更。處理後按「重新讀取」會接著顯示。`;
  if (missing > 0)
    return `還有 ${missing} 筆沒有列出來。請按「重新讀取」；如果還是一樣，請通知管理者。`;
  return '';
}

/** 每 5 分鐘同步一次；超過 10 分鐘沒成功就當作停了（和 worker 的警報同一個門檻）。 */
const SYNC_STALE_AFTER_MS = 10 * 60_000;

function elapsed(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小時` : `${Math.floor(hours / 24)} 天`;
}

/**
 * 同步停了就直接說（P26）：清單空的不代表 Google 上沒有新變更。
 * 測試已結束時另有說明，這裡不重複。
 */
export function staleSyncNotice(sync, now = Date.now()) {
  if (sync.health === 'expired') return '';
  // 剛換來源、第一次同步還沒完成：伺服器清掉時間並標成同步中。過了排定時間還沒
  // 完成就是停了（worker 的警報也是看排定的時間）。
  if (!sync.lastSuccessfulSyncAt) {
    if (sync.health === 'healthy') return '';
    return now - Date.parse(sync.nextScheduledSyncAt) > SYNC_STALE_AFTER_MS
      ? 'Google 日曆一直沒有同步完成，清單可能不完整。請通知管理者。'
      : 'Google 日曆還沒有同步完成，目前看到的清單可能不完整。';
  }
  const age = now - Date.parse(sync.lastSuccessfulSyncAt);
  return age > SYNC_STALE_AFTER_MS
    ? `Google 日曆已經 ${elapsed(age)}沒有同步，之後的變更還看不到。請通知管理者。`
    : '';
}

/** 清單空了，而且同步正常、沒有漏列：真的都處理完了，才畫成完成的樣子。 */
export const allClear = (sync, now = Date.now()) =>
  !['degraded', 'expired'].includes(sync.health) &&
  staleSyncNotice(sync, now) === '' &&
  incompleteListNotice(sync, []) === '';

/** 清單是空的時候說什麼：還沒讀過或已經停了，就不能說「沒有待審」。 */
export function emptyListText(sync, now = Date.now()) {
  if (staleSyncNotice(sync, now) === '') return '目前沒有要確認的。';
  return sync.lastSuccessfulSyncAt
    ? '已經讀進來的變更都處理完了。上次同步之後的變更還沒讀進來。'
    : '還在等第一次同步，完成後才會列出變更。';
}

/** 待審最久的那一筆放了幾天；不到一天不說。 */
export function oldestWait(candidates, now = Date.now()) {
  const days = Math.floor(
    (now -
      Math.min(...candidates.map(({ createdAt }) => Date.parse(createdAt)))) /
      86_400_000
  );
  return days >= 1 && Number.isFinite(days)
    ? `，最早的一筆已經放了 ${days} 天`
    : '';
}

/** 同步指標：API 回的上次與下次同步時間也要看得到。 */
export function syncMetrics(sync, healthLabel) {
  return [
    ['同步狀態', healthLabel],
    ['待確認', String(sync.pendingCandidateCount)],
    ['兩邊都改過', String(sync.conflictCount)],
    [
      '上次同步',
      sync.lastSuccessfulSyncAt
        ? timeParts(sync.lastSuccessfulSyncAt)
        : '尚未同步'
    ],
    [
      '下次同步',
      sync.nextScheduledSyncAt
        ? timeParts(sync.nextScheduledSyncAt)
        : '尚未排定'
    ],
    ['測試結束', timeParts(sync.expiresAt)]
  ];
}

/** 時段依台北日期分天，每天再分上午、下午、晚上。 */
export function slotDays(slots) {
  const days = new Map();
  for (const slot of slots) {
    const day = taipeiDay(slot.startsAt);
    if (!days.has(day.key)) days.set(day.key, { ...day, slots: [] });
    const clock = taipeiClock(slot.startsAt);
    const hour = Number(clock.slice(0, 2));
    days.get(day.key).slots.push({
      startsAt: slot.startsAt,
      clock,
      period: hour < 12 ? '上午' : hour < 18 ? '下午' : '晚上'
    });
  }
  return [...days.values()];
}

// 整組填好才一次放進選單：WebKit 只在選單自己的子節點變動時重算 required，先放空的
// 組再補選項，只有一組時會一直記成「沒選」，按送出沒有反應。
function grouped(select, items, groupOf, fill) {
  const groups = [];
  for (const item of items) {
    if (groups.at(-1)?.label !== groupOf(item))
      groups.push(
        Object.assign(document.createElement('optgroup'), {
          label: groupOf(item)
        })
      );
    const option = document.createElement('option');
    fill(option, item);
    groups.at(-1).append(option);
  }
  select.append(...groups);
}

/**
 * 先選日期、再選當天時段，取代一個 200 多項的下拉。preferredIso 所在那天
 * 有時段就預設選它（例如候選原本的日期）。
 */
export function fillSlotPicker(daySelect, timeSelect, slots, preferredIso) {
  const days = slotDays(slots);
  daySelect.replaceChildren();
  grouped(
    daySelect,
    days,
    (day) => `${day.month} 月`,
    (option, day) => {
      option.value = day.key;
      option.textContent = day.label;
    }
  );
  const preferred = preferredIso ? taipeiDay(preferredIso).key : undefined;
  // 原本的那一天不能約時，退到離它最近的一天，不退到最早的一天。
  const nearest = (items, distance) =>
    items.reduce(
      (best, item) =>
        best === undefined || distance(item) < distance(best) ? item : best,
      undefined
    );
  daySelect.value =
    (
      days.find((day) => day.key === preferred) ??
      (preferred === undefined
        ? days[0]
        : nearest(days, (day) =>
            Math.abs(Date.parse(day.key) - Date.parse(preferred))
          ))
    )?.key ?? '';
  const renderTimes = () => {
    timeSelect.replaceChildren();
    const day = days.find((item) => item.key === daySelect.value);
    if (day === undefined) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '目前沒有可預約時段';
      timeSelect.append(option);
    } else
      grouped(
        timeSelect,
        day.slots,
        (slot) => slot.period,
        (option, slot) => {
          option.value = slot.startsAt;
          option.textContent = slot.clock;
        }
      );
    // 預設選離原本那個時間最近的一格，不是當天最早的一格。
    if (day !== undefined && preferredIso) {
      const wanted = Date.parse(preferredIso);
      timeSelect.value =
        nearest(day.slots, (slot) =>
          Math.abs(Date.parse(slot.startsAt) - wanted)
        )?.startsAt ?? '';
    }
    timeSelect.disabled = day === undefined;
    daySelect.disabled = day === undefined;
  };
  daySelect.onchange = renderTimes;
  renderTimes();
}

const CONFLICT_TAIL =
  '這筆已改列為「兩邊都改過」；請按「保留診所的時間」，要改期請到工作臺選';
/** 伺服器沒有照按鈕的意思完成時，說出實際結果與原因（原因只在按下當時回傳）。 */
const REFUSAL_MESSAGES = {
  wrong_minute: `沒有採用：Google 日曆上的開始時間不能預約。初診只能約整點或半點，回診只能約 15 分或 45 分。${CONFLICT_TAIL}時段。`,
  slot_closed: `沒有採用：診所這個時段沒有開放預約（可能是休診、營業時間外，或固定不開放的時段）。${CONFLICT_TAIL}時段。`,
  slot_occupied: `沒有採用：這個時段已經有其他預約。${CONFLICT_TAIL}其他時段。`,
  appointment_changed:
    '沒有採用：這筆預約在診所這邊後來又改過時間或狀態。請到工作臺看現在的預約。'
};
const STATUS_MESSAGES = {
  conflict:
    '沒有採用：這個時間不能約、已經有人約，或這筆已到診或已完成，已改列為「兩邊都改過」。請按「保留診所的時間」。',
  superseded: '這筆預約後來又改過，日曆上的變更已失效，不會寫入。'
};

export function outcomeMessage(response) {
  return (
    REFUSAL_MESSAGES[response?.refusalReason] ??
    STATUS_MESSAGES[response?.candidate?.status]
  );
}
