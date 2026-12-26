"""ink-tint.spec.ts 拍的原圖轉成 webp：太長的由上往下分段，預約頁另併成左改前、右改後。

用法：python3 ink_tint.py 改前資料夾 改後資料夾 輸出資料夾
"""
import math
import sys
from pathlib import Path

from PIL import Image

from compose import blank_row

SPLIT = 4400


def save(page, out, name):
    count = math.ceil(page.height / SPLIT)
    cuts = [0, *(blank_row(page, round(page.height * n / count)) for n in range(1, count)), page.height]
    for index in range(count):
        part = '' if count == 1 else f'-第{index + 1}段共{count}段'
        page.crop((0, cuts[index], page.width, cuts[index + 1])).save(out / f'{name}{part}.webp', quality=90, method=6)


def main(before, after, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    for path in sorted(Path(after).glob('*.png')):
        new = Image.open(path).convert('RGB')
        old = Path(before) / path.name
        if not old.exists():
            save(new, out, path.stem)
            continue
        was = Image.open(old).convert('RGB')
        state, rest = path.stem.rsplit('-', 2)[0], '-'.join(path.stem.rsplit('-', 2)[1:])
        save(was, out, f'{state}-改前-{rest}')
        save(new, out, f'{state}-改後-{rest}')
        gap = 48
        pair = Image.new('RGB', (was.width + gap + new.width, max(was.height, new.height)), '#c2185b')
        pair.paste(was, (0, 0))
        pair.paste(new, (was.width + gap, 0))
        save(pair, out, f'{state}-對照(左改前右改後)-{rest}')
    print(len(list(out.glob('*.webp'))), '張')


if __name__ == '__main__':
    main(*sys.argv[1:])
