// 預約頁的表單：讀值、檢查、顯示哪一欄有錯。
import { elements } from './shared.js';
import { setText } from './notices.js';
import {
  fieldErrors,
  phoneBeforeNationality,
  phoneHint
} from '../patient-registry.js';

const NATIONALITY_INPUTS = [
  'patient-nationality-domestic',
  'patient-nationality-foreign'
];

const formFields = /* @__PURE__ */ (() => [
  'patient-name',
  ...NATIONALITY_INPUTS,
  'patient-phone',
  'patient-birth-month',
  'patient-birth-day'
])();

// 月、日兩格拼成 domain 認得的 `--MM-DD`（XSD gMonthDay）。只填一半一律回空字串，
// 讓 domain 報 `required`——使用者沒有填錯，是還沒填完。
function monthDayValue(monthId, dayId) {
  const pad = (value) => (value.length === 1 ? `0${value}` : value);
  // 手機的注音鍵盤會打出全形數字。
  const read = (id) => elements[id].value.normalize('NFKC').trim();
  const month = read(monthId);
  const day = read(dayId);
  if (month === '' || day === '') return '';
  return `--${pad(month)}-${pad(day)}`;
}

function nationalityValue() {
  const checked = NATIONALITY_INPUTS.find((id) => elements[id].checked);
  return checked === undefined ? '' : elements[checked].value;
}

function patientInput() {
  return {
    name: elements['patient-name'].value,
    phone: elements['patient-phone'].value,
    birthDate: monthDayValue('patient-birth-month', 'patient-birth-day'),
    nationality: nationalityValue()
  };
}

// domain 的欄位名 → 畫面上「該把錯誤放哪裡、焦點帶到哪裡」。生日兩格只有一則
// 錯誤，掛在分組下方，焦點帶到月份；國籍的焦點帶到第一個選項。
const FIELD_UI = {
  name: { input: 'patient-name', error: 'patient-name-error' },
  nationality: {
    input: 'patient-nationality-domestic',
    error: 'patient-nationality-error'
  },
  phone: { input: 'patient-phone', error: 'patient-phone-error' },
  birthDate: { input: 'patient-birth-month', error: 'patient-birth-error' }
};

const FIELD_INPUTS = {
  birthDate: ['patient-birth-month', 'patient-birth-day'],
  nationality: NATIONALITY_INPUTS
};

function fieldUi(field) {
  return FIELD_UI[field];
}

// 只對「使用者已經離開過」的欄位顯示錯誤，避免一進表單就滿江紅。
const touched = new Set();

function showFieldErrors(only = touched) {
  const input = patientInput();
  const errors = fieldErrors(input);
  // 跳過國籍、又填完了電話（或按了送出）才提醒，還在打電話的當下不先標紅。
  const early = phoneBeforeNationality(input.phone, input.nationality);
  if (
    errors.phone === undefined &&
    early !== undefined &&
    only.has('patient-phone') &&
    NATIONALITY_INPUTS.some((id) => only.has(id))
  )
    errors.phone = early;
  // 先清空所有錯誤位置再逐一填，避免上一輪的紅字留在已經改好的欄位上。
  for (const { error: id } of Object.values(FIELD_UI)) {
    elements[id].textContent = '';
    elements[id].hidden = true;
  }
  for (const id of formFields) {
    elements[id].setAttribute('aria-invalid', 'false');
    elements[id].closest('label')?.classList.remove('has-error');
  }

  for (const [field, message] of Object.entries(errors)) {
    const ui = fieldUi(field);
    if (ui === undefined) continue;
    // 由多個控制項組成的欄位（生日兩格、國籍兩個選項）只要有一個被造訪過，
    // 就算這個邏輯欄位已經被造訪。
    const seen = (FIELD_INPUTS[field] ?? [ui.input]).some((id) => only.has(id));
    if (!seen) continue;
    setText(elements[ui.error], message);
    elements[ui.error].hidden = false;
    // 生日月、日都空著就兩格都標；只空一格就標那一格（G5）。
    const blank = (FIELD_INPUTS[field] ?? []).filter(
      (id) => elements[id].type === 'text' && elements[id].value.trim() === ''
    );
    for (const id of blank.length > 0 ? blank : [ui.input]) {
      elements[id].setAttribute('aria-invalid', 'true');
      elements[id].closest('label')?.classList.add('has-error');
    }
  }
  // 填之前就說要哪種號碼；已經有紅字時不重複。放在這裡，按送出一次標出所有錯誤時
  // 也會跟著清掉（盲測 12/18：灰色提示和紅字同時出現）。
  setText(
    elements['patient-phone-hint'],
    phoneHint(input.nationality) ||
      (elements['patient-phone-error'].hidden ? '09 開頭的手機' : '')
  );
  // 照表單由上而下的順序交回：送出時焦點落在第一個有錯的欄位。電話的提醒是後補的，
  // 不重排會排到生日後面，焦點就跳過上面已經紅了的電話。
  return {
    ...Object.fromEntries(
      Object.keys(FIELD_UI)
        .filter((field) => errors[field] !== undefined)
        .map((field) => [field, errors[field]])
    ),
    ...errors
  };
}

function clearUnconfirmed() {
  elements['synthetic-confirmation-error'].hidden = true;
  elements['synthetic-confirmation-error'].textContent = '';
}

export {
  clearUnconfirmed,
  showFieldErrors,
  patientInput,
  formFields,
  touched,
  NATIONALITY_INPUTS,
  fieldUi,
  FIELD_INPUTS,
  monthDayValue
};
