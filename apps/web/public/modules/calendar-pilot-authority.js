// One shared in-memory authority for both the public workbench and its deferred
// CAL-PILOT bundle. The build keeps this module external instead of duplicating
// generations/principal/listeners inside the deferred bundle.
let generation = 0;
let principal;
const listeners = new Set();
// 工作臺登入過期、內容先收在記憶體裡等同一個人回來（session-hold.js）。
let held = false;
export const isSessionHeld = () => held;
export const setSessionHeld = (value) => {
  held = value;
  document.documentElement.toggleAttribute('data-session-held', value);
};
/** 寫入時登入已經過期：沒有送出。重新登入後接著填的人會看到。 */
export const EXPIRED_WRITE = '登入過期，剛才那一筆沒有送出，請再按一次。';
export function calendarPilotAuthenticationGeneration() {
  return generation;
}
export function calendarPilotVerifiedActor() {
  return principal;
}
export function subscribeCalendarPilotClientAuthority(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function notify() {
  for (const listener of listeners) listener();
}
export function invalidateCalendarPilotAuthority() {
  generation += 1;
  principal = undefined;
  notify();
}
export function approveCalendarPilotAuthority(value) {
  principal = Object.freeze(value);
  notify();
}
