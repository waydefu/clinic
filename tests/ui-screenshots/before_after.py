"""把兩個版本的同一個畫面左右併成一張（左邊改前、右邊改後），只併有變的淺色畫面。

用法：python3 before_after.py 改前資料夾 改後資料夾 輸出資料夾 改前版本 改後版本
"""
import sys
from collections import defaultdict
from pathlib import Path

from PIL import Image, ImageChops

LIMIT = 2000


def states(folder):
    """同一個畫面的分段歸在一起。"""
    parts = defaultdict(list)
    for path in sorted(Path(folder).glob('*.webp')):
        parts[path.stem.split('-第1段')[0].split('-第2段')[0].split('-第3段')[0]].append(path)
    return parts


def whole(paths):
    images = [Image.open(path).convert('RGB') for path in paths]
    width = max(image.width for image in images)
    images = [image.resize((width, round(image.height * width / image.width)), Image.LANCZOS) for image in images]
    page = Image.new('RGB', (width, sum(image.height for image in images)), 'white')
    top = 0
    for image in images:
        page.paste(image, (0, top))
        top += image.height
    return page


def main(before, after, out, old, new):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    was, now = states(before), states(after)
    lines = []
    for name in now:
        if name not in was or not name.endswith('淺色'):
            continue
        left, right = whole(was[name]), whole(now[name])
        width = min(left.width, right.width)
        left, right = (
            page.resize((width, round(page.height * width / page.width)), Image.LANCZOS) for page in (left, right)
        )
        if left.size == right.size:
            changed = ImageChops.difference(left, right).convert('L').point(lambda v: 255 if v > 40 else 0)
            if changed.getbbox() is None:
                continue
        gap = 24
        height = max(left.height, right.height)
        pair = Image.new('RGB', (width * 2 + gap, height), '#c2185b')
        pair.paste(left, (0, 0))
        pair.paste(right, (width + gap, 0))
        # 太長的切段，字才看得清楚。
        count = max(1, round(height / LIMIT))
        for index in range(count):
            part = pair.crop((0, height * index // count, pair.width, height * (index + 1) // count))
            part.thumbnail((LIMIT, LIMIT * 2), Image.LANCZOS)
            suffix = '' if count == 1 else f'-第{index + 1}段共{count}段'
            part.save(out / f'{name}{suffix}.webp', quality=88, method=6)
            lines.append(f'- {name}{suffix}.webp')
    head = f'左邊是改前：{old}\n右邊是改後：{new}\n只放有變的畫面。資料都是假的。\n\n'
    (out / '清單.txt').write_text(head + '\n'.join(lines) + '\n', encoding='utf-8')
    print(len(lines), '張')


main(*sys.argv[1:])
