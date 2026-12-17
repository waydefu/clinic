import { APPOINTMENT_STATUS_LABELS as DOMAIN_LABELS } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { APPOINTMENT_STATUS_LABELS as WEB_LABELS } from '../public/modules/constants.js';

// 網頁那份因首頁大小預算不能 import domain；兩份逐鍵相同，CSV 與工作臺才不會各說各話。
describe('appointment status labels', () => {
  it('keeps the workbench copy identical to the domain export', () => {
    expect(DOMAIN_LABELS).toEqual(WEB_LABELS);
  });
});
