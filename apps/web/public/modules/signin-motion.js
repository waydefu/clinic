// 登入頁的標誌描繪，與登入成功後的展開。登入頁顯示時、或剛登入重新載入後才載入，
// 不進工作臺的首次載入。動畫只是外觀：畫面與焦點都不等它，失敗就直接看到結果。
import { motionMs } from './scroll-motion.js';

const LOCKUP = '/assets/brand-lockup.svg';
const SVG = 'http://www.w3.org/2000/svg';

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const token = (name) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** 點一下或按任一鍵就跳到結果；不攔下那個按鍵。 */
function onSkip(skip) {
  const stop = new AbortController();
  for (const type of ['pointerdown', 'keydown'])
    addEventListener(type, skip, { capture: true, signal: stop.signal });
  return () => stop.abort();
}

// 描線用的中線（沿標誌的兩筆），只當遮罩；看得見的形狀都來自標誌檔本身。
const STROKES = {
  stem: {
    width: 70,
    d: 'M303 784C318 830 342 886 376 928C408 958 440 968 474 966C520 958 542 926 537 900C528 876 506 888 486 908C458 940 420 992 405 1044'
  },
  curve: {
    width: 130,
    d: 'M324 61L333.5 125 350 189 376 253 412.5 317 456.5 381 506 445 562 509 626 573 695 637 759.5 701 802 765 805.5 829 766 893 683 957 600.5 1021 568 1069'
  }
};

function shape(tag, attributes) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, value);
  return node;
}

/** 在 part 上加一個遮罩並回傳裡面會動的形狀。黑底讓 WebKit 用整塊範圍，不切掉邊緣。 */
function cover(svg, part, name, inner) {
  const area = { x: 0, y: 0, width: 2000, height: 1600 };
  const mask = shape('mask', {
    id: `lockup-${name}`,
    maskUnits: 'userSpaceOnUse',
    ...area
  });
  mask.append(shape('rect', { ...area, fill: '#000' }), inner);
  svg.prepend(mask);
  part.setAttribute('mask', `url(#lockup-${name})`);
  return inner;
}

/** 一筆一筆畫出標誌：枝、側臉、葉子、字。 */
async function draw(svg) {
  const part = (name) => svg.querySelector(`[data-draw="${name}"]`);
  const ease = token('--ease-decelerate');
  const total = motionMs('--motion-signin-draw');
  const run = (node, from, share, delay) =>
    node.animate([from, {}], {
      duration: total * share,
      delay: total * delay,
      easing: ease,
      fill: 'backwards'
    });
  const line = (name) =>
    cover(
      svg,
      part(name),
      name,
      shape('path', {
        d: STROKES[name].d,
        fill: 'none',
        stroke: '#fff',
        'stroke-width': STROKES[name].width,
        pathLength: 1,
        'stroke-dasharray': 1
      })
    );
  const bud = cover(
    svg,
    part('branch'),
    'branch',
    shape('circle', { cx: 310, cy: 785, r: 250, fill: '#fff' })
  );
  bud.style.transformOrigin = '310px 785px';
  const leaves = [...svg.querySelectorAll('[data-leaf]')];
  for (const leaf of leaves)
    leaf.style.transformOrigin = leaf.dataset.leaf.replace(
      /(\S+) (\S+)/,
      '$1px $2px'
    );
  const running = [
    run(line('stem'), { strokeDashoffset: 1 }, 0.35, 0),
    run(line('curve'), { strokeDashoffset: 1 }, 0.6, 0.2),
    run(bud, { transform: 'scale(0.02)' }, 0.35, 0.25),
    ...leaves.map((leaf, index) =>
      run(
        leaf,
        { opacity: 0, transform: 'scale(0.15) rotate(-18deg)' },
        0.3,
        0.38 + index * 0.02
      )
    ),
    run(part('word'), { opacity: 0 }, 0.3, 0.7)
  ];
  const listening = onSkip(() =>
    running.forEach((animation) => animation.finish())
  );
  await Promise.allSettled(running.map((animation) => animation.finished));
  listening();
  for (const name of ['stem', 'curve', 'branch'])
    part(name).removeAttribute('mask');
  for (const mask of svg.querySelectorAll('mask')) mask.remove();
}

/**
 * 把標誌放進登入頁的 <img>。會動的時候換成內嵌的同一個檔案，畫完就是原圖；
 * 減少動態、或檔案讀不到時留著 <img>。
 */
export async function showLockup(image) {
  // 已經換成內嵌的標誌、或已經有圖：重新畫頁面時不再描一次。
  if (image?.localName !== 'img' || image.hasAttribute('src')) return;
  image.src = LOCKUP;
  if (calm()) return;
  try {
    const response = await fetch(LOCKUP);
    if (!response.ok) return;
    const svg = document.importNode(
      new DOMParser().parseFromString(await response.text(), 'image/svg+xml')
        .documentElement,
      true
    );
    if (svg.localName !== 'svg' || !image.isConnected) return;
    svg.setAttribute('class', image.className);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', image.alt);
    image.replaceWith(svg);
    await draw(svg);
  } catch {
    // 留著已經顯示的標誌。
  }
}

// 標誌檔的座標：畫布 760 × 1480，從 (88, 52) 開始；側臉中線沿途的點由 STROKES 而來。
const FRAME = { x: 88, y: 52, width: 760, symbol: 1027 };
const CENTRE = { x: 576, y: 572 };

/** 沿側臉曲線把畫面切成左右兩片的分界線（視窗座標）。 */
function edge(scale) {
  const at = (x, y) => [
    innerWidth / 2 + (x - CENTRE.x) * scale,
    innerHeight / 2 + (y - CENTRE.y) * scale
  ];
  const numbers = STROKES.curve.d.match(/[\d.]+/g).map(Number);
  const points = [];
  for (let index = 0; index < numbers.length; index += 2)
    points.push(at(numbers[index], numbers[index + 1]));
  return points;
}

const polygon = (points) =>
  `polygon(${points.map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px`).join(',')})`;

/**
 * 登入成功：標誌放大到滿版，畫面沿側臉往兩邊滑開，露出已經可以用的工作臺。
 * from 是標誌原本在畫面上的位置；沒有就從正中央開始。
 */
export async function playSigninMotion(from) {
  if (calm() || document.hidden) return;
  const stage = document.createElement('div');
  stage.className = 'signin-motion';
  stage.setAttribute('aria-hidden', 'true');
  const panels = [0, 1].map(() => document.createElement('div'));
  const marks = ['symbol', 'word'].map((name) => {
    const image = new Image();
    image.alt = '';
    image.src = LOCKUP;
    image.className = `signin-${name}`;
    return image;
  });
  stage.append(...panels, ...marks);
  document.body.append(stage);
  const running = [];
  const skip = () => {
    stage.remove();
    running.forEach((animation) => animation.cancel());
  };
  const listening = onSkip(skip);
  const run = (node, frames, name, easing) => {
    const animation = node.animate(frames, {
      duration: motionMs(name),
      easing: token(easing),
      fill: 'forwards'
    });
    running.push(animation);
    return animation.finished;
  };
  // 標誌讀不到、或分頁被切到背景：不讓蓋板留在畫面上。
  const guard = setTimeout(skip, 2_500);
  try {
    await Promise.all(marks.map((image) => image.decode()));
    if (!stage.isConnected) return;
    if (from?.width > 0)
      for (const image of marks)
        Object.assign(image.style, {
          blockSize: `${from.height}px`,
          inset: `${from.top}px auto auto ${from.left}px`,
          margin: '0'
        });
    const [symbol, word] = marks;
    const box = symbol.getBoundingClientRect();
    const unit = box.width / FRAME.width;
    const scale = (innerHeight * 1.16) / FRAME.symbol;
    const zoom = scale / unit;
    // 直接排成放大後的尺寸，再從原本的大小長上來：放大後的邊緣才是清楚的。
    const x = innerWidth / 2 - (CENTRE.x - FRAME.x) * scale;
    const y = innerHeight / 2 - (CENTRE.y - FRAME.y) * scale;
    Object.assign(symbol.style, {
      blockSize: `${box.height * zoom}px`,
      inset: `${y}px auto auto ${x}px`,
      margin: '0'
    });
    const small = `translate(${box.left - x}px, ${box.top - y}px) scale(${1 / zoom})`;
    await Promise.all([
      run(word, { opacity: [1, 0] }, '--motion-fast', '--ease-standard'),
      run(
        symbol,
        { transform: [small, 'none'] },
        '--motion-signin-zoom',
        '--ease-signin'
      )
    ]);
    const line = edge(scale);
    const [top, bottom] = [line[0][1], line.at(-1)[1]];
    const [left, right] = [-100, innerWidth + 100];
    panels[0].style.clipPath = polygon([[left, top], ...line, [left, bottom]]);
    panels[1].style.clipPath = polygon([
      [right, top],
      ...line,
      [right, bottom]
    ]);
    const xs = line.map(([value]) => value);
    const away = [-Math.max(...xs) - 60, innerWidth - Math.min(...xs) + 60];
    const slide = (node, distance) =>
      run(
        node,
        { transform: ['none', `translateX(${distance}px)`] },
        '--motion-signin-open',
        '--ease-signin'
      );
    await Promise.all([
      slide(panels[0], away[0]),
      slide(symbol, away[0]),
      slide(panels[1], away[1])
    ]);
  } catch {
    // 被跳過或標誌讀不到：直接看到工作臺。
  } finally {
    clearTimeout(guard);
    listening();
    skip();
  }
}
