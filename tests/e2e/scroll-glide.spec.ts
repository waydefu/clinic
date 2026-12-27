import type { Locator, Page } from '@playwright/test';
import { contact, hours, open, serve, visit } from './support/followup';
import { openBooking, openSlots, toReturnForm } from './support/online-booking';
import { expect, test } from './support/test';
import {
  openCard,
  showAllAppointments,
  showPanel,
  STORAGE_KEY,
  waitForScrollIdle
} from './support/workbench';

// 沒開「減少動態」時（大多數人的手機），程式自己的捲動是平滑的，要跑一小段時間。途中別的程式
// 再捲一下就會把它取消，畫面停在半路、焦點卻在畫面外。這裡把每一個會捲到目標的動作都用一般
// 動態做一遍：停下來之後，目標與焦點都在畫面內、沒有被黏住的訊息蓋住。

type Glide = {
  places: number[];
  /** 程式開始了幾次平滑捲動。 */
  started: number;
  hold?: string;
  onMove?: () => void;
};

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // `hold`：這種請求先卡著，等捲到一半（onMove）才失敗。
  await page.addInitScript(() => {
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const { glide } = window as unknown as { glide?: Glide };
      const url = input instanceof Request ? input.url : String(input);
      if (!glide?.hold || !url.includes(glide.hold)) return real(input, init);
      // 只卡第一個，後面動作自己送的照常。
      delete glide.hold;
      return new Promise((_, reject) => {
        const before = glide.onMove;
        glide.onMove = () => {
          before?.();
          reject(new TypeError('Failed to fetch'));
        };
      });
    };
  });
});

/** 從現在起記下捲動；平滑捲動開始後第一次移動就做 `onMove`（途中才發生的事）。 */
const track = (page: Page, smooth = true) =>
  page.evaluate((waits) => {
    const shared = window as unknown as { glide?: Glide };
    const glide = Object.assign((shared.glide ??= { places: [], started: 0 }), {
      places: [Math.round(window.scrollY)],
      started: 0
    });
    const scrollTo = window.scrollTo.bind(window);
    window.scrollTo = ((options: ScrollToOptions) => {
      if (options.behavior === 'smooth') glide.started += 1;
      scrollTo(options);
    }) as typeof window.scrollTo;
    window.addEventListener('scroll', () => {
      const { places, onMove } = glide;
      places.push(Math.round(window.scrollY));
      if (places.at(-1) === places[0] || (waits && !glide.started)) return;
      delete glide.onMove;
      onMove?.();
    });
  }, smooth);

/** 停下來了：平滑捲動開頭與結尾都可能慢到幾個畫面不動，所以多等幾個。 */
async function stopped(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let last = -1;
        let still = 0;
        const look = () => {
          still = window.scrollY === last ? still + 1 : 0;
          last = window.scrollY;
          if (still >= 30) resolve();
          else requestAnimationFrame(look);
        };
        look();
      })
  );
  await waitForScrollIdle(page);
}

/** 目標與焦點都看得到，也沒有被黏在頂端的東西蓋住。 */
async function expectLanded(
  page: Page,
  target: Locator,
  { smooth = true, focus = true } = {}
) {
  await stopped(page);
  const seen = await target.evaluate((node) => {
    const look = (element: Element) => {
      const box = element.getBoundingClientRect();
      const x = Math.min(
        Math.max(box.left + Math.min(12, box.width / 2), 0),
        innerWidth - 1
      );
      // 比畫面高的看上緣那一段；其餘看上緣和下緣。
      const at = [box.top + 3, Math.min(box.bottom, box.top + 60) - 3];
      return {
        top: Math.round(box.top),
        bottom: Math.round(box.bottom),
        open: at.every((y) => {
          const hit = y < innerHeight && document.elementFromPoint(x, y);
          return !!hit && (element.contains(hit) || hit.contains(element));
        }),
        covered: [
          ...document.querySelectorAll('#status, .patient-header')
        ].some(
          (cover) =>
            !cover.contains(element) &&
            cover.textContent?.trim() &&
            getComputedStyle(cover).position === 'sticky' &&
            cover.getBoundingClientRect().bottom > box.top + 1 &&
            cover.getBoundingClientRect().top < box.bottom
        )
      };
    };
    const active = document.activeElement!;
    return {
      target: look(node),
      focus: { tag: `${active.localName}#${active.id}`, ...look(active) },
      ...(({ places, started, onMove }) => ({
        places,
        started,
        waiting: onMove !== undefined
      }))((window as unknown as { glide: Glide }).glide)
    };
  });
  const said = JSON.stringify(seen);
  expect(seen.target.open, `目標看得到 ${said}`).toBe(true);
  expect(seen.target.covered, `目標沒有被蓋住 ${said}`).toBe(false);
  if (focus) {
    expect(seen.focus.tag, said).not.toBe('body#');
    expect(seen.focus.open, `焦點看得到 ${said}`).toBe(true);
    expect(seen.focus.covered, `焦點沒有被蓋住 ${said}`).toBe(false);
  }
  // 真的是平滑捲過去的，途中的事也真的發生了，不然等於沒測到。不數經過幾個位置：Safari 的測試機
  // 慢的時候，整段只畫得出兩三格。
  if (smooth) {
    expect(seen.started, said).toBeGreaterThan(0);
    expect(new Set(seen.places).size, said).toBeGreaterThan(1);
  }
  expect(seen.waiting, `途中的事有發生 ${said}`).toBe(false);
}
const offScreen = (target: Locator) =>
  expect(target).not.toBeInViewport({ ratio: 0.99 });
const toTop = (page: Page, top = 0) =>
  page.evaluate((to) => window.scrollTo({ top: to, behavior: 'instant' }), top);

/* ---------- 工作臺 ---------- */

/** 途中發生的事：不做、頂端出現一句訊息、標題列多一行（真的更新失敗）。 */
const MIDWAY = {
  途中沒有別的事: async () => {},
  途中頂端出現訊息: async (page: Page) => {
    await page.evaluate(() => {
      const shared = window as unknown as { glide?: Partial<Glide> };
      shared.glide = {
        ...shared.glide,
        onMove: () => {
          const status = document.querySelector<HTMLElement>('#status')!;
          status.dataset['state'] = 'success';
          status.textContent = '合成客人：聯絡到了，已經從清單拿掉。';
        }
      };
    });
  },
  途中標題列多一行: async (page: Page) => {
    await page.evaluate(() => {
      const shared = window as unknown as { glide?: Partial<Glide> };
      shared.glide = { hold: '/v1/bookings' };
      document.querySelector<HTMLElement>('#sync-refresh')!.click();
    });
    await page.waitForFunction(
      () => (window as unknown as { glide?: Glide }).glide?.onMove !== undefined
    );
  }
} as const;
const people = (from: number, count: number, extra = {}) =>
  Array.from({ length: count }, (_, index) =>
    visit(`appointment_${from + index}`, {
      patient: {
        name: `合成客人${from + index}`,
        phone: `09120${String(from + index).padStart(5, '0')}`
      },
      ...extra
    })
  );
const REQUIRED = {
  followUp: { decision: 'required', dueAt: null, current: true }
};

type Step = {
  rows?: ReturnType<typeof people>;
  contacts?: ReturnType<typeof contact>[];
  /** 走到動作之前，回傳要按的那一下與目標。 */
  prepare: (page: Page) => Promise<{
    act: () => Promise<unknown>;
    target: Locator;
    /** 換頁後從最上面開始捲，按之前量不到目標。 */
    hidden?: boolean;
  }>;
  smooth?: boolean;
  phone?: boolean;
  phoneHeight?: number;
};
/** 按下去：焦點跟著到按鈕上，但不讓測試工具先捲動。 */
const press = (button: Locator) =>
  button.evaluate((node: HTMLElement) => {
    node.focus({ preventScroll: true });
    node.click();
  });
const list = '#appointments [data-appointment-card]';
/** 已經看完的要打字才找得到。 */
async function find(page: Page, id: string, name: string) {
  await showPanel(page, 'appointments-section');
  await showAllAppointments(page);
  await page.locator('#appointment-search').fill(name);
  const card = page.locator(`#appointments [data-appointment-card="${id}"]`);
  await expect(card).toBeVisible();
  return card;
}

const STEPS: Record<string, Step> = {
  '回診頁按「調整」': {
    rows: [...people(1, 6), ...people(10, 8, REQUIRED)],
    prepare: async (page) => {
      await showPanel(page, 'follow-up-section');
      const edit = page.locator('[data-follow-up-edit="appointment_17"]');
      await edit.scrollIntoViewIfNeeded();
      return {
        act: () => edit.click(),
        target: page.locator('[data-followup-row="appointment_17"]')
      };
    }
  },
  '找預約按「登錄回診」': {
    rows: people(1, 9),
    contacts: Array.from({ length: 6 }, (_, i) => contact(`appointment_c${i}`)),
    prepare: async (page) => {
      const card = await find(page, 'appointment_5', '合成客人5');
      await openCard(card);
      return {
        act: () =>
          press(card.locator('[data-appointment-action="follow_up_confirm"]')),
        target: page.locator('[data-followup-row="appointment_5"]'),
        hidden: true
      };
    }
  },
  看診完成後自動帶過去: {
    rows: [
      ...people(1, 6),
      ...people(20, 1, {
        status: 'arrived',
        startsAt: hours(-0.6),
        endsAt: hours(-0.1)
      })
    ],
    contacts: Array.from({ length: 6 }, (_, i) => contact(`appointment_c${i}`)),
    prepare: async (page) => {
      const card = await find(page, 'appointment_20', '合成客人20');
      await openCard(card);
      await press(card.locator('[data-appointment-action="complete"]').first());
      const yes = page.locator('.confirm-dialog button.button-primary');
      await expect(yes).toBeVisible();
      return {
        act: () => yes.click(),
        target: page.locator('[data-followup-row="appointment_20"]'),
        hidden: true
      };
    }
  },
  '回診頁按「打開這一筆」跳到找預約': {
    rows: people(1, 14, {
      status: 'confirmed',
      startsAt: hours(30),
      endsAt: hours(30.5)
    }),
    contacts: [
      contact('appointment_12', { status: 'confirmed', reason: 'overdue' })
    ],
    prepare: async (page) => {
      await showPanel(page, 'follow-up-section');
      const row = page.locator(
        '[data-contact-row="appointment:appointment_12"]'
      );
      return {
        act: () => press(row.locator('[data-contact-go]').first()),
        target: page.locator(
          '#appointments [data-appointment-card="appointment_12"]'
        ),
        hidden: true
      };
    }
  },
  找預約打開畫面最下面那一筆: {
    rows: people(1, 14, {
      status: 'confirmed',
      startsAt: hours(30),
      endsAt: hours(30.5)
    }),
    prepare: async (page) => {
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const card = page.locator(list).nth(9);
      await card.evaluate((node) =>
        window.scrollBy({
          top: node.getBoundingClientRect().bottom - innerHeight - 24,
          behavior: 'instant'
        })
      );
      return {
        act: () => press(card.locator('button[data-appointment-open]').last()),
        target: card
      };
    }
  },
  回診頁按上面的件數: {
    rows: [...people(1, 8), ...people(10, 4, REQUIRED)],
    contacts: Array.from({ length: 6 }, (_, i) => contact(`appointment_c${i}`)),
    prepare: async (page) => {
      await showPanel(page, 'follow-up-section');
      const jump = page.locator('#follow-up-summary button').last();
      const id = (await jump.getAttribute('data-jump'))!;
      return { act: () => press(jump), target: page.locator(`[id="${id}"]`) };
    }
  },
  換到另一頁: {
    rows: people(1, 14, {
      status: 'confirmed',
      startsAt: hours(30),
      endsAt: hours(30.5)
    }),
    contacts: Array.from({ length: 9 }, (_, i) => contact(`appointment_c${i}`)),
    prepare: async (page) => {
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      await stopped(page);
      await toTop(page, 1e6);
      return {
        act: () =>
          page.evaluate(() => {
            window.location.hash = 'follow-up-section';
          }),
        target: page.locator('#follow-up-section .section-heading h2'),
        hidden: true
      };
    },
    // 舊的一頁收起來時整頁先變短，已經在最上面了。
    smooth: false
  },
  '建立預約填到下面，再按一次「建立預約」': {
    prepare: async (page) => {
      await showPanel(page, 'booking-section');
      await expect(page.locator('#booking-form .sc').first()).toBeVisible();
      await stopped(page);
      await toTop(page, 1e6);
      return {
        act: () => press(page.locator('[data-booking-shortcut]').first()),
        target: page.locator('#booking-heading')
      };
    },
    // 按的是頁內連結，瀏覽器自己先跳到那一段了。
    smooth: false
  },
  建立預約沒填就送出: {
    prepare: async (page) => {
      await showPanel(page, 'booking-section');
      await expect(page.locator('#booking-form .sc').first()).toBeVisible();
      await stopped(page);
      await toTop(page, 1e6);
      return {
        act: () => press(page.locator('#booking-form button[type="submit"]')),
        // 第一個沒填的是時段：整塊（欄名、紅字、月曆）從上緣帶進來。
        target: page.locator('#booking-slot-group'),
        hidden: true
      };
    },
    // 月曆很高，用一般手機的高度；這一處本來就瞬間到位。
    phoneHeight: 844,
    smooth: false
  },
  '回診頁按「更多」': {
    contacts: Array.from({ length: 6 }, (_, i) => contact(`appointment_c${i}`)),
    // 「更多」只有手機有。
    phone: true,
    prepare: async (page) => {
      await showPanel(page, 'follow-up-section');
      const row = page.locator(
        '[data-contact-row="appointment:appointment_c3"]'
      );
      const more = row.locator('[data-contact-more]');
      // 按鈕剛好在畫面最下面，打開的那一塊在畫面外。
      await more.evaluate((node) =>
        window.scrollBy({
          top: node.getBoundingClientRect().bottom - innerHeight + 4,
          behavior: 'instant'
        })
      );
      return {
        act: () => press(more),
        target: row.locator('[data-contact-rare]'),
        hidden: true
      };
    }
  }
};

for (const [width, height] of [
  [390, 640],
  [1280, 560]
] as const)
  for (const [name, step] of Object.entries(STEPS))
    for (const [when, midway] of Object.entries(MIDWAY))
      test(`${name}（${width} 寬，${when}）：停下來時目標和焦點都看得到`, async ({
        page
      }) => {
        test.skip(step.phone === true && width > 1000, '「更多」只有手機有');
        await page.setViewportSize({
          width,
          height: (width < 1000 && step.phoneHeight) || height
        });
        await serve(page, {
          rows: step.rows ?? [],
          contacts: step.contacts ?? []
        });
        await open(page);
        const { act, target, hidden } = await step.prepare(page);
        await page.waitForLoadState('networkidle');
        // 登入的開場動畫蓋著整個畫面，等它收掉才量得到。
        await expect(page.locator('.signin-motion')).toHaveCount(0);
        await stopped(page);
        if (!hidden) await offScreen(target);
        await midway(page);
        await track(page, step.smooth);
        await act();
        await expect(target).toBeVisible();
        await expectLanded(page, target, { smooth: step.smooth ?? true });
      });

test('手機上訊息由「處理中」換成「好了」、途中才開始黏在頂端：目標沒有被蓋住', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const step = STEPS['找預約打開畫面最下面那一筆']!;
  await serve(page, { rows: step.rows ?? [], contacts: [] });
  await open(page);
  const { act, target } = await step.prepare(page);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.signin-motion')).toHaveCount(0);
  // 「處理中」在頁面最上面，不黏；字和高度從頭到尾都一樣，只換狀態。
  await page.evaluate(() => {
    const status = document.querySelector<HTMLElement>('#status')!;
    status.dataset['state'] = 'info';
    status.textContent = '合成客人：正在更新。';
    const shared = window as unknown as { glide?: Partial<Glide> };
    shared.glide = { onMove: () => (status.dataset['state'] = 'success') };
  });
  await stopped(page);
  await track(page);
  await act();
  await expectLanded(page, target);
  await expect(page.locator('#status')).toHaveCSS('position', 'sticky');
});

test('途中人自己捲開了：不再跟著捲，之後的內容變動也不把他拉回去', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await serve(page, {
    rows: [...people(1, 8), ...people(10, 4, REQUIRED)],
    contacts: Array.from({ length: 6 }, (_, i) => contact(`appointment_c${i}`))
  });
  await open(page);
  await stopped(page);
  await page.evaluate(() => {
    const shared = window as unknown as { glide?: Partial<Glide> };
    shared.glide = {
      onMove: () => {
        // 滾輪往回撥。
        document.body.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
        window.scrollTo({ top: 40, behavior: 'instant' });
        setTimeout(() => {
          const list = document.querySelector('#contact-list')!;
          list.after(
            Object.assign(document.createElement('p'), {
              textContent: '後來才多出來的一段。'
            })
          );
        }, 60);
      }
    };
  });
  await track(page);
  await press(page.locator('#follow-up-summary button').last());
  await expect(page.getByText('後來才多出來的一段。')).toBeAttached();
  await stopped(page);
  expect(await page.evaluate(() => window.scrollY)).toBe(40);
});

/* ---------- 客人預約頁 ---------- */

const ABOVE = {
  途中沒有別的事: async () => {},
  // 公告晚到、上面的說明換長。
  途中上面多一塊: async (page: Page) => {
    await page.evaluate(() => {
      const shared = window as unknown as { glide?: Partial<Glide> };
      shared.glide = {
        onMove: () => {
          const box = Object.assign(document.createElement('div'), {
            textContent: '公告'
          });
          box.style.height = '90px';
          document.querySelector('#main-content, main')!.prepend(box);
        }
      };
    });
  }
} as const;
const toBottom = (page: Page) => toTop(page, 1e6);

const PATIENT: Record<
  string,
  { height: number; prepare: Step['prepare']; smooth?: boolean }
> = {
  '第三步沒填就送出：捲到第一個要補的欄位': {
    height: 640,
    prepare: async (page) => {
      await openBooking(page);
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await page.locator('[data-patient-slot]').first().click();
      await expect(page.locator('#patient-name')).toBeVisible();
      await stopped(page);
      await toBottom(page);
      return {
        act: () => press(page.locator('#confirm-patient-booking')),
        target: page.locator('#patient-name')
      };
    }
  },
  '送出沒有成功：捲到說明': {
    height: 420,
    prepare: async (page) => {
      await openBooking(page, {
        posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
      });
      await toReturnForm(page);
      await stopped(page);
      await toTop(page);
      return {
        act: () => press(page.locator('#confirm-patient-booking')),
        target: page.locator('#patient-submit-status'),
        hidden: true
      };
    }
  },
  '時段沒了又按送出：捲到「重新選時段」': {
    height: 420,
    prepare: async (page) => {
      const slots = openSlots('2027-01-06', 60);
      await openBooking(page, { slots });
      await toReturnForm(page);
      // 停在第三步時，別的分頁或別人把時段約走了。
      slots.length = 0;
      await page.evaluate(
        (key) => window.dispatchEvent(new StorageEvent('storage', { key })),
        STORAGE_KEY
      );
      const again = page.locator('#booking-slot-again');
      await expect(again).toBeVisible();
      await stopped(page);
      await toBottom(page);
      return {
        act: () => press(page.locator('#confirm-patient-booking')),
        target: again
      };
    }
  },
  '送出成功：捲到完成頁最上面': {
    height: 640,
    prepare: async (page) => {
      await openBooking(page);
      await toReturnForm(page);
      await stopped(page);
      await toBottom(page);
      return {
        act: () => press(page.locator('#confirm-patient-booking')),
        target: page.locator('#booking-complete-heading'),
        hidden: true
      };
    }
  },
  '選好時段：換到第三步': {
    height: 640,
    prepare: async (page) => {
      await openBooking(page);
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      const slot = page.locator('[data-patient-slot]').last();
      await expect(slot).toBeVisible();
      await stopped(page);
      await toBottom(page);
      return {
        act: () => slot.evaluate((node: HTMLElement) => node.click()),
        target: page.locator('#confirmation-heading'),
        hidden: true
      };
    },
    // 換成比較短的一步，瀏覽器已經停在最上面了。
    smooth: false
  }
};

for (const width of [390, 1280])
  for (const [name, step] of Object.entries(PATIENT))
    for (const [when, midway] of Object.entries(ABOVE))
      test(`客人${name}（${width} 寬，${when}）：停下來時目標和焦點都看得到`, async ({
        page
      }) => {
        await page.setViewportSize({ width, height: step.height });
        const { act, target, hidden } = await step.prepare(page);
        await stopped(page);
        if (!hidden) await offScreen(target);
        await midway(page);
        await track(page, step.smooth);
        await act();
        await expect(target).toBeVisible();
        await expectLanded(page, target, { smooth: step.smooth ?? true });
      });
