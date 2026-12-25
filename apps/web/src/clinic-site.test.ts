import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_PATH,
  CLINIC,
  CLINIC_ROUTES,
  DOCTORS,
  HOME_DOCTOR_PROFILES,
  HOME_FAQS,
  HOME_PAGE,
  HOME_PROCESS_ITEMS,
  HOME_SYMPTOMS,
  NASAL_SERVICES,
  NAVIGATION,
  SNORING_SELF_TRACKING
} from '../public/clinic-content.js';

const repoFile = (relativePath: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)),
    'utf8'
  );

describe('clinic website scope', () => {
  it('publishes only the requested clinic, doctor and nasal-function routes', () => {
    expect(CLINIC_ROUTES).toEqual([
      '/clinic',
      '/clinic/doctors',
      '/clinic/doctors/yan-cheng-an',
      '/clinic/doctors/yang-sheng-feng',
      '/clinic/nasal/snoring-five-in-one',
      '/clinic/nasal/inferior-turbinate-surgery',
      '/clinic/nasal/septoplasty',
      '/clinic/nasal/snore-relief-mouthguard'
    ]);

    expect(CLINIC_ROUTES.join(' ')).not.toMatch(
      /surgery\/|injectable|aesthetic|微整形|整形手術/i
    );
  });

  it('keeps the doctor and nasal-service catalogue complete', () => {
    expect(DOCTORS).toHaveLength(2);
    expect(NASAL_SERVICES).toHaveLength(4);
    for (const service of NASAL_SERVICES) {
      expect(service.title).toBeTruthy();
      expect(service.intro.length).toBeGreaterThan(30);
      expect(service.sections.length).toBeGreaterThanOrEqual(3);
      expect(service.image).toMatch(/^\/clinic-assets\//);
      const source = new URL(service.sourceUrl);
      expect(source.protocol).toBe('https:');
      expect(source.host).toBe('beauessence.com.tw');
    }
  });

  it('keeps homepage copy data-driven and limited to nasal and sleep care', () => {
    const serviceSlugs = new Set(NASAL_SERVICES.map((service) => service.slug));
    const doctorSlugs = new Set(DOCTORS.map((doctor) => doctor.slug));

    expect(HOME_SYMPTOMS).toHaveLength(5);
    expect(HOME_PROCESS_ITEMS).toHaveLength(4);
    expect(HOME_FAQS).toHaveLength(4);
    for (const symptom of HOME_SYMPTOMS) {
      expect(serviceSlugs.has(symptom.slug)).toBe(true);
    }
    for (const profile of HOME_DOCTOR_PROFILES) {
      expect(doctorSlugs.has(profile.slug)).toBe(true);
    }

    const homepageCopy = JSON.stringify({
      HOME_PAGE,
      HOME_SYMPTOMS,
      HOME_PROCESS_ITEMS,
      HOME_DOCTOR_PROFILES,
      HOME_FAQS,
      SNORING_SELF_TRACKING
    });
    expect(homepageCopy).not.toMatch(
      /醫美|微整|整形美容|隆鼻|抽脂|玻尿酸|肉毒|雷射/u
    );
  });

  // C3（業主 2026-07-27）：首頁與止鼾頁放 SnoreLab 的官方入口。
  //
  // 這三個網址是當天從 snorelab.com 首頁的下載按鈕讀出來的實際 href，不是依商店
  // 網址格式拼湊的，並於 2026-08-10 加入首頁時重新開啟三頁確認。拼錯一個字母不會
  // 有任何錯誤訊息——只會把患者送到別人的 App，所以主機名單寫死在測試裡，改網址
  // 就必須同時改這裡並重新確認一次來源。
  type ServiceResources = {
    links?: { label: string; href: string }[];
    paragraphs?: string[];
  };
  const resourcesOf = (service: unknown): ServiceResources | undefined =>
    (service as { resources?: ServiceResources }).resources;

  it('only sends snoring visitors to SnoreLab’s own official entry points', () => {
    const snoring = NASAL_SERVICES.find(
      (service) => service.slug === 'snoring-five-in-one'
    );
    const resources = resourcesOf(snoring);
    expect(resources).toBe(SNORING_SELF_TRACKING);
    expect(resources?.links).toHaveLength(3);

    const officialHosts = [
      'www.snorelab.com',
      'apps.apple.com',
      'play.google.com'
    ];
    for (const item of resources?.links ?? []) {
      const url = new URL(item.href);
      expect(url.protocol).toBe('https:');
      expect(officialHosts).toContain(url.host);
    }

    // 第三方工具不得被寫成診所的服務或診斷依據。少了這兩句，一個自我記錄的
    // App 會被讀成診所推薦的醫療器材。
    const prose = (resources?.paragraphs ?? []).join('');
    expect(prose).toContain('並非本診所');
    expect(prose).toContain('不是診斷工具');
  });

  it('opens outbound links without leaking the referrer or the opener', () => {
    const renderer = repoFile('apps/web/public/clinic-site.js');
    expect(renderer).toContain("target: '_blank'");
    expect(renderer).toContain("rel: 'noopener noreferrer'");
  });

  it('keeps every other clinic page free of outbound links', () => {
    const outbound = NASAL_SERVICES.filter(
      (service) => resourcesOf(service) !== undefined
    ).map((service) => service.slug);
    expect(outbound).toEqual(['snoring-five-in-one']);
  });

  it('routes every conversion point to the existing synthetic booking flow', () => {
    expect(BOOKING_PATH).toBe('/booking');
    expect(NAVIGATION.some((item) => item.href === '/clinic')).toBe(true);

    const shell = repoFile('apps/web/public/clinic.html');
    const renderer = repoFile('apps/web/public/clinic-site.js');
    expect(shell).toContain('href="/booking"');
    expect(renderer).toContain('BOOKING_PATH');
    expect(renderer).not.toMatch(/<form|innerHTML/);
  });

  it('keeps SEO metadata route-specific without enabling preview indexing', () => {
    const shell = repoFile('apps/web/public/clinic.html');
    const renderer = repoFile('apps/web/public/clinic-site.js');

    expect(shell).toContain('name="robots" content="noindex, nofollow"');
    expect(renderer).toContain("'og:title'");
    expect(renderer).toContain("'twitter:card'");
    expect(shell).toContain('"@type": "MedicalClinic"');
    expect(shell).toContain('"@type": "OpeningHoursSpecification"');
    expect(renderer).toContain('link[rel="canonical"]');
  });

  it('keeps static structured clinic data aligned with the content model', () => {
    const shell = repoFile('apps/web/public/clinic.html');
    const match = shell.match(
      /<script id="clinic-structured-data" type="application\/ld\+json">([\s\S]*?)<\/script>/u
    );
    expect(match).not.toBeNull();

    const structured = JSON.parse(match?.[1] ?? '{}');
    expect(structured).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'MedicalClinic',
      name: CLINIC.name,
      alternateName: CLINIC.englishName,
      telephone: CLINIC.phoneHref.replace('tel:', ''),
      address: {
        '@type': 'PostalAddress',
        ...CLINIC.addressStructured
      },
      sameAs: CLINIC.socialLinks.map((item) => item.href)
    });
    expect(structured.openingHoursSpecification).toHaveLength(2);
  });
});

describe('clinic route integration', () => {
  // 第一期不做官網（2026-11-28）：官網路由不再由本站提供，一律 301 到既有官網。
  it('redirects the retired clinic routes to the existing site in every Hosting config', () => {
    for (const file of [
      'firebase.json',
      'firebase.isolated-preview.json',
      'firebase.isolated-api-preview.json'
    ]) {
      const { hosting } = JSON.parse(repoFile(file));
      for (const source of ['/clinic', '/clinic.html', '/clinic/**']) {
        expect(hosting.redirects).toContainEqual({
          source,
          destination: 'https://www.beauessence.com.tw/',
          type: 301
        });
        expect(
          hosting.rewrites.some(
            (rule: { source: string }) => rule.source === source
          )
        ).toBe(false);
      }
      expect(hosting.redirects).toContainEqual({
        source: '/',
        destination: '/booking',
        type: 302
      });
    }
    const server = repoFile('apps/web/server.mjs');
    expect(server).toContain('RETIRED_SITE_URL');
    expect(server).not.toContain("'clinic.html'");
  });

  // 2026-10-19 預約頁頁首改為官網風格；2026-11-28 第一期不做官網，標誌與
  // 「回官網」連到既有官網。醫師頁與工作臺根路徑仍不得出現在預約頁。樣式依序載入
  // 共用層、品牌 token、預約頁換膚。
  it('links the booking header to the official site only and loads the brand tokens before the booking skin', () => {
    const patient = repoFile('apps/web/public/patient.html');
    expect(patient).toContain(
      'class="brand booking-brand" href="https://www.beauessence.com.tw/"'
    );
    expect(
      patient.match(/<a\b[^>]*\bhref="https:\/\/www\.beauessence\.com\.tw\/"/g)
    ).toHaveLength(2);
    expect(patient).not.toMatch(/\bhref="\/clinic"/);
    expect(patient).not.toContain('href="/clinic/doctors"');
    expect(patient).not.toMatch(/<a\b[^>]*\bhref="\/"/);
    const stylesheets = [
      ...patient.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)
    ].map((match) => match[1]);
    expect(stylesheets).toEqual([
      '/styles.css',
      '/brand-tokens.css',
      '/clinic-booking.css'
    ]);
  });

  // 2026-12-23（issue 927 第 4 項）：同一個樣式變數、同一個值只留 styles.css 那一份。
  // 預約頁換膚只寫「真的不一樣」的；相同的那幾個要一直和品牌 token 同值。
  it('never repeats a styles.css token with the same value in the booking skin', () => {
    const rootTokens = (sheet: string) => {
      const source = repoFile(`apps/web/public/${sheet}`).replace(
        /\/\*[\s\S]*?\*\//g,
        ''
      );
      const block = /^:root \{([\s\S]*?)^\}/m.exec(source)?.[1] ?? '';
      return new Map(
        [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [
          match[1] ?? '',
          (match[2] ?? '').replace(/\s+/g, ' ').trim()
        ])
      );
    };
    const shared = rootTokens('styles.css');
    const brand = rootTokens('brand-tokens.css');
    const skin = rootTokens('clinic-booking.css');
    expect(shared.size).toBeGreaterThan(50);
    expect(skin.size).toBeGreaterThan(10);

    const resolve = (value: string) =>
      brand.get(/^var\((--brand-[\w-]+)\)$/.exec(value)?.[1] ?? '') ?? value;
    expect(
      [...skin]
        .filter(([name, value]) => shared.get(name) === resolve(value))
        .map(([name]) => name)
    ).toEqual([]);

    for (const [name, brandName] of [
      ['--forest', '--brand-forest'],
      ['--forest-dark', '--brand-forest-deep'],
      ['--accent-solid', '--brand-forest'],
      ['--accent-solid-strong', '--brand-forest-deep'],
      ['--radius-md', '--brand-radius-card'],
      ['--focus-ring', '--brand-focus-ring']
    ] as const)
      expect(shared.get(name), name).toBe(brand.get(brandName));
  });
});
