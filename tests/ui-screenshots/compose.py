"""把 acceptance.spec.ts 拍的原圖（兩倍解析度）縮到長邊 2000px 以內，存成 webp，並寫清單。

用法：python3 compose.py 原圖資料夾 輸出資料夾 版本
手機長頁縮到 2000px 會看不清楚，超過 2350px（畫面上的高度）就由上往下分段。
"""
import math
import sys
from pathlib import Path

from PIL import Image

LIMIT = 2000
SPLIT = 2350
WHAT = {
    '預約頁-第一步': '客人預約頁第一步，選初診或回診與看診項目',
    '預約頁-第一步文字放大200%': '客人預約頁第一步，瀏覽器文字放大到 200%',
    '預約頁-第二步有時段': '客人預約頁第二步，有時段可以選',
    '預約頁-第二步沒有時段': '客人預約頁第二步，目前沒有可以約的時段',
    '預約頁-第二步讀不到時段': '客人預約頁第二步，讀取時段失敗',
    '預約頁-第三步空白': '客人預約頁第三步，已選好時段，資料還沒填',
    '預約頁-第三步漏填': '客人預約頁第三步，資料沒填就按送出',
    '預約頁-第三步電話填123按送出': '客人預約頁第三步，電話只填 123，游標還在電話格就直接按「送出預約」之後',
    '預約頁-第三步送出不確定': '客人預約頁第三步，按送出後不確定預約有沒有建立',
    '預約頁-完成頁': '客人預約頁，預約完成',
    '預約頁-查詢找不到': '客人預約頁的查詢視窗，查不到符合的預約',
    '預約頁-查詢找到': '客人預約頁的查詢視窗，查到一筆回診預約',
    '預約頁-改期選時段': '客人預約頁的查詢視窗，按了改期，正在選新時段',
    '預約頁-改期確認': '客人預約頁，選了新時段，跳出改期確認框',
    '預約頁-取消確認': '客人預約頁，按了取消，跳出取消確認框',
    '工作臺今天頁-已結束收起': '診所工作臺今天頁，已結束的預約收成一行',
    '工作臺今天頁-已結束展開': '診所工作臺今天頁，已結束的預約展開',
    '工作臺今天頁-有爽約': '診所工作臺今天頁，有一位記了爽約，已結束的預約展開',
    '工作臺今天頁-沒有預約': '診所工作臺今天頁，今天沒有預約',
    '工作臺今天頁-讀不到資料': '診所工作臺今天頁，重新整理時讀不到資料',
    '工作臺找預約-清單': '診所工作臺找預約，還沒輸入條件的清單第一頁',
    '工作臺預約卡片-一般': '診所工作臺找預約，打開一位客人的預約卡片',
    '工作臺預約卡片-更多打開': '診所工作臺的預約卡片，按了「更多」',
    '工作臺預約卡片-改期': '診所工作臺的預約卡片，按了改期，還沒選新時段',
    '工作臺預約卡片-改期選了日期': '診所工作臺的預約卡片，按了改期，選了 1月8日，還沒選時間',
    '工作臺預約卡片-取消': '診所工作臺的預約卡片，按了取消預約，還沒確認',
    '工作臺回診頁-有名單': '診所工作臺回診頁，有要聯絡、還沒登錄、還沒約的客人',
    '工作臺回診頁-之後才要打的打開': '診所工作臺回診頁，打開「之後再打」那一段，不算在上面的件數裡',
    '工作臺回診頁-全部完成': '診所工作臺回診頁，沒有要處理的客人',
    '工作臺本週頁-本週': '診所工作臺本週頁，這一週的預約',
    '工作臺建立預約-選初診1月8日': '診所工作臺建立預約，選初診，再選 1月8日，看得到當天的時間',
    '工作臺建立預約-選回診1月9日': '診所工作臺建立預約，選回診、客人是系統上線前來過的，再選 1月9日，看得到當天的時間',
    '工作臺建立預約-填寫': '診所工作臺建立預約，資料填好，還沒送出',
    '工作臺建立預約-完成': '診所工作臺建立預約，剛建立完成',
    '工作臺商務頁-用量與匯出': '診所工作臺主管的用量與匯出頁，月用量',
    '工作臺商務頁-驗收': '診所工作臺主管的用量與匯出頁，驗收',
    '日曆審核-待審清單': '日曆審核頁，三筆待審：預約時間被改、多了忙碌時段、看不懂的事件',
    '日曆審核-按了保留診所的時間': '日曆審核頁，按了「保留診所的時間」，跳出確認視窗',
    '日曆審核-按了採用Google的時間': '日曆審核頁，按了「採用 Google 的時間」，跳出確認視窗',
    '日曆審核-按了不採用這筆事件': '日曆審核頁，按了「不採用這筆事件」，跳出確認視窗',
    '日曆審核-處理一筆之後': '日曆審核頁，按了「新增忙碌時段」之後，沒有確認視窗、直接新增，還剩兩筆',
    '日曆審核-沒加過的忙碌被刪': '日曆審核頁，Google 上的忙碌事件還沒加進診所就被刪掉',
    '日曆審核-沒加過的忙碌被刪按了標記已處理': '日曆審核頁，Google 上的忙碌事件還沒加進診所就被刪掉，按了「標記已處理」，跳出確認視窗',
    '日曆審核-沒有待審': '日曆審核頁，沒有待審的項目',
    '日曆審核-讀不到診所時間': '日曆審核頁，一筆預約時間被改，讀不到診所這邊的時間',
    '日曆審核-讀不到診所時間按了保留診所的時間': '日曆審核頁，讀不到診所時間，還是按了「保留診所的時間」，跳出確認視窗',
    '日曆審核-讀不到診所時間按了採用Google的時間': '日曆審核頁，讀不到診所時間，還是按了「採用 Google 的時間」，跳出確認視窗',
}
WIDTHS = {'375': '手機 375 寬', '1024': '電腦 1024 寬', '1280': '電腦 1280 寬'}


def blank_row(page, near, reach=240):
    """分段的位置：在預定位置上下找顏色最單純的一列，不從字中間切開。"""
    gray = page.convert('L')

    def busy(y):
        row = gray.crop((40, y - 6, page.width - 40, y + 6)).tobytes()
        return sum(abs(a - b) for a, b in zip(row, row[1:]))

    return min(range(near - reach, near + reach, 4), key=lambda y: (busy(y) // 200, abs(y - near)))


def main(raw, out, version):
    raw, out = Path(raw), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    order = list(WHAT)
    names = {}
    for path in raw.glob('*.png'):
        state, width, theme = path.stem.rsplit('-', 2)
        names[(order.index(state), int(width), ['淺色', '護眼', '深色'].index(theme))] = (path, state, width, theme)
    seen = {state for _, state, _, _ in names.values()}
    if missing := [state for state in order if state not in seen]:
        sys.exit(f'少了：{missing}')
    lines = []
    for key in sorted(names):
        path, state, width, theme = names[key]
        page = Image.open(path).convert('RGB')
        tall = page.height / 2
        count = math.ceil(tall / LIMIT) if tall > SPLIT else 1
        cuts = [0, *(blank_row(page, round(page.height * n / count)) for n in range(1, count)), page.height]
        for index in range(count):
            top, bottom = cuts[index], cuts[index + 1]
            part = page.crop((0, top, page.width, bottom))
            part.thumbnail((LIMIT, LIMIT), Image.LANCZOS)
            suffix = '' if count == 1 else f'-第{index + 1}段共{count}段'
            name = f'{path.stem}{suffix}.webp'
            part.save(out / name, quality=92, method=6)
            note = '' if count == 1 else f'；由上往下第 {index + 1} 段，共 {count} 段'
            lines.append(f'- {name}：{WHAT[state]}（{WIDTHS[width]}、{theme}）{note}')
    head = f'拍攝的 commit：{version}\n\n資料都是假的。\n\n'
    (out / '清單.txt').write_text(head + '\n'.join(lines) + '\n', encoding='utf-8')
    print(len(lines), '張')


main(*sys.argv[1:])
