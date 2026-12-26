"""把 calendar-steps.mjs、calendar-confirm.mjs 拍的圖排成一張。
python3 calendar_steps_sheet.py <拍的資料夾> <輸出.webp> [每列幾張，預設 7]"""
import glob, os, sys
from PIL import Image, ImageDraw, ImageFont

NAMES = {
    'a-card': '卡片', 'b-guest1': '客人預約 1', 'b-guest1-full': '那段時間不能約',
    'b-guest1-notime': '讀不到時間', 'b-guest1-sending': '1：還在建立就回來',
    'b-guest1-taken': '1：沒有建成', 'b-guest1-unsure': '1：不確定有沒有建好',
    'b-guest1-synthetic': '測試環境多一顆', 'c-guest2': '客人預約 2',
    'c-guest2-sending': '2：送出中', 'c-guest2-fail': '2：送出失敗', 'd-guest3': '客人預約 3',
    'd-guest3-409': '被別人先處理', 'e-remind': '還沒刪的提醒', 'e-remind-empty': '清單空了提醒還在',
    'f-busy': '忙碌', 'f-busy-picked-time': '忙碌：改時間打開後', 'f-busy-notime': '忙碌：讀不到時間',
    'f-busy-error': '忙碌：沒選原因', 'f-busy-sending': '忙碌：送出中', 'g-none': '都不是',
    'g-none-sending': '都不是：送出中', 'g-none-409': '都不是：別人先處理',
    'g-none-offline': '都不是：斷線', 'h-correct': '補上資料（測試環境）',
    'i-workbench': '到工作臺，時間帶好',
    'use': '採用 Google 的時間', 'keep': '保留診所的時間', 'use-long': '不是 30 分鐘',
    'use-unread': '讀不到診所時間：採用', 'keep-unread': '讀不到診所時間：保留',
    'busy-no': '不新增忙碌時段',
}
FONT = ImageFont.truetype(glob.glob('/usr/share/fonts/**/NotoSansCJK-Bold.ttc', recursive=True)[0], 26)
src, out = sys.argv[1:3]
columns = int(sys.argv[3]) if len(sys.argv) > 3 else 7
shots = [(NAMES[n], Image.open(p).convert('RGB')) for n in NAMES if os.path.exists(p := f'{src}/{n}.png')]
w, h = shots[0][1].size
scale = min(1, 400 / w) if w < 1200 else 800 / w
w, h = round(w * scale), round(h * scale)
rows = -(-len(shots) // columns)
sheet = Image.new('RGB', (columns * (w + 16) + 16, rows * (h + 60) + 8), '#808080')
draw = ImageDraw.Draw(sheet)
for i, (name, shot) in enumerate(shots):
    x, y = 16 + i % columns * (w + 16), i // columns * (h + 60) + 8
    draw.text((x, y + 6), name, fill='white', font=FONT)
    sheet.paste(shot.resize((w, h), Image.LANCZOS), (x, y + 48))
sheet.save(out, quality=82)
print(out, len(shots), sheet.size)
