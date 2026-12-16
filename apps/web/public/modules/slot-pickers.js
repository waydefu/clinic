import { bookableSlots } from './admin-view.js';
import { mountSlotCalendar } from './slot-calendar.js';

/**
 * 工作臺「選時段」的接線：建立預約與改期。
 *
 * 和月曆一樣只在用到時才動態載入，所以首頁的初始載入看不到這支。`ctx` 是
 * admin-bootstrap 交進來的工作臺狀態與動作（state 是 getter，永遠讀到最新）。
 */

let booking;

/** 建立預約：月曆只掛一份，之後的重畫只更新資料，翻到一半的月份與焦點留著。 */
export function bookingPicker(ctx) {
  const options = {
    slots: bookableSlots(ctx.state, ctx.slotKind),
    selectedSlotId: ctx.selectedSlotId,
    onSelect: ctx.selectSlot
  };
  if (booking === undefined)
    booking = mountSlotCalendar(ctx.elements.slots, options);
  else booking.update(options);
}

/** 改期：打開那一張的表單時才畫，選到的時段放進隱藏欄位交給原本的送出流程。 */
export function reschedulePicker(ctx, form, appointmentId) {
  const host = form.querySelector('[data-slot-host]');
  mountSlotCalendar(host, {
    slots: bookableSlots(
      ctx.state,
      ctx.state.appointments.find((item) => item.id === appointmentId)
        .bookingKind
    ),
    onSelect: (slotId) => {
      form.elements.slotId.value = slotId;
    }
  });
  host.querySelector('[tabindex="0"]')?.focus();
}
