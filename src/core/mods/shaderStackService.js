'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const { LauncherError, Codes } = require('../infra/errors');
const { extractZipInside, assertInside } = require('../infra/safeZip');
const marsanaClientModService = require('./marsanaClientModService');
const schematicFarmModService = require('./schematicFarmModService');
const modIsolationService = require('./modIsolationService');
const hudDepsService = require('./hudDepsService');
const modCompatibilityService = require('./modCompatibilityService');
const {
  CLIENT_HUD_MOD_SLUGS,
  CLIENT_HUD_REQUIRED_SLUGS,
  RETIRED_CLIENT_HUD_JAR_TESTS,
} = require('../../shared/clientHudModRegistry');
const { MARSANA_SERVER_PINNED_MODS } = require('../../shared/marsanaServer');
const { CREATE_PACK } = require('../../shared/createPack');
// O4 — Modrinth sürüm-seçim mantığı ayrı, bağımsız test edilebilir modüle taşındı.
// Aynı adlarla içe alınır; tüm çağrı yerleri değişmeden çalışır.
const {
  extractMcVersionFromModMeta,
  versionMatchesGamePatch,
  modrinthLoaderModGameVersionCandidates,
  modrinthClassicFallbacksForGameVersion,
  modrinthGameVersionCandidates,
  versionListsAnyGame,
  modrinthCandidateRank,
  versionMatchesLoaderModGame,
  versionMatchesGameForFetch,
  pickNewestModrinthVersion,
  expandResourcePackGameVersions,
  versionListsGame,
  glowingOresVariantLabel,
  pickGlowingOresVersion,
} = require('./modrinthVersionSelect');

const BUNDLE_FILE = '.marsana-mod-bundle.json';
const READY_FILE = '.marsana-shader-ready.json';
// 50: Dynamic Crosshair client HUD paketinden cikarildi (26.1.2'de mixin crash'i).
// Bump, kurulu paketlerde yeniden kurulumu ve eski jar'in silinmesini zorlar.
// 49: forge-config-api-port slug duzeltmesi. Onceki buggy reconcile, zaten
// cokmus kullanicilarda forgeconfigapiport'suz "hazir" bir bundle birakiyordu;
// bump olmadan cachedReady o onbellegi gecerli sayip reconcile'i atlar ve crash
// surerdi. Bump, sonraki acilista yeniden cozumleme + reconcile'i zorlar.
const SHADER_BUNDLE_VERSION = 50;

// Anchor mod'ları önce yazıyoruz; dependency çözümlemesi onlardan başlar,
// böylece Iris/Continuity istedikleri Sodium sürümünü kilitler.
const SHADER_FPS_SLUGS = Object.freeze(['iris', 'fabric-api']);
const EMBOSSED_SLUGS = Object.freeze(['continuity', 'fabric-api']);
const VOICE_CHAT_SLUG = 'simple-voice-chat';
// Tek oyunculu "Create (+ eklentiler)" paketi: bir .mrpack'ten üretilen sabit jar listesi
// (src/shared/createPack.js ← scripts/import-create-pack.js). Sürümler pakette sabittir;
// jar'lar Modrinth CDN'inden sha512 doğrulanarak indirilir. Kütüphane/optimizasyon
// modları ve Create'in kendisi kapatılamaz (`fixed`).
const CREATE_PACK_MODS = CREATE_PACK.mods;
const CREATE_DOWNLOAD_CONCURRENCY = 6;
// Modrinth'te olmayan (ör. incelemede) Create eklentileri: jar launcher'la gelir
// (bundled-mods/create-addons/), hash doğrulanıp kopyalanır. Modrinth'e çıkınca
// mrpack'e ekleyip buradan sil.
const CREATE_BUNDLED_ADDONS = Object.freeze([
  Object.freeze({
    slug: 'create-engines',
    file: 'create_enginetics-1.21.1-0.1.1.jar',
    bundled: 'create-addons/create_enginetics-1.21.1-0.1.1.jar',
    sha512:
      '123dcbf0695698418e030a04a52c8c7d08d253e33e0b72c639acbfa012d4023237cef8059c0e442800ea407583765258b36828ecca260d905585b2f5f889f9cf',
  }),
]);
// Arayüzden tek tek açılıp kapatılabilen eklentiler (src/shared/createAddons.js ile aynı id'ler).
const CREATE_TOGGLEABLE_ADDON_SLUGS = Object.freeze([
  ...CREATE_PACK_MODS.filter((m) => !m.fixed).map((m) => m.id),
  ...CREATE_BUNDLED_ADDONS.map((a) => a.slug),
]);

// Açık bırakılan eklentiler + sabitler + bunların zorunlu bağımlılıkları (kapatılmış olsalar bile).
function resolveCreatePackMods(disabled) {
  const byId = new Map(CREATE_PACK_MODS.map((m) => [m.id, m]));
  const wanted = new Set(CREATE_PACK_MODS.filter((m) => m.fixed || !disabled.has(m.id)).map((m) => m.id));
  const queue = [...wanted];
  while (queue.length) {
    const mod = byId.get(queue.pop());
    for (const dep of (mod && mod.requires) || []) {
      if (!wanted.has(dep) && byId.has(dep)) {
        wanted.add(dep);
        queue.push(dep);
      }
    }
  }
  return CREATE_PACK_MODS.filter((m) => wanted.has(m.id));
}
// Klima SMP paketinde Create'in yanında kurulan hafif NeoForge optimizasyon modları
// (toplam ~4 MB). Hepsi opsiyonel: bulunamazsa atlanır.
const CREATE_PERF_SLUGS = Object.freeze([
  'sodium',
  'modernfix',
  'immediatelyfast',
  'ferrite-core',
  'entityculling',
  'lithium',
]);
// Create modu ilk kez açıldığında ağır video ayarlarını (render mesafesi 32 gibi) bir kez
// sınırlar; kullanıcı sonra oyun içinden yükseltirse tekrar ezilmez.
const NEWLINE_RE = /\r?\n/;
const CREATE_VIDEO_CAPS = Object.freeze({
  renderDistance: 10,
  simulationDistance: 8,
  entityDistanceScaling: 1.0,
  biomeBlendRadius: 3,
  mipmapLevels: 2,
});
// Entegre ekran kartlarında GPU darboğazı: gölge ve Flywheel'in ağır ışık/compute yolu.
const CREATE_VIDEO_FORCE = Object.freeze({ entityShadows: 'false' });
// Tek oyunculu yerleşik sunucu simülasyon mesafesi büyükse (Create makineleri, Aeronautics
// fiziği) sunucu iş parçacığı yetişemez ("Can't keep up"). Ekranda görünmez; her açılışta sınırlanır.
const CREATE_SIMULATION_DISTANCE_MAX = 8;
// Vanilla render mesafesi üst sınırı: 32 chunk yerleşik sunucuyu chunk üretimiyle boğuyor
// ("Can't keep up") ve ekran kartını yoruyor. Distant Horizons denendi ama uzak arazi görüntüsü
// beğenilmedi (blok blok), bu yüzden pakette yok; 12 chunk net ve akıcı.
const CREATE_RENDER_DISTANCE_MAX = 12;
// Hazır mod paketleri (Tam Paket / FPS Paketi) için Fabric FPS/RAM modları. Hepsi opsiyonel:
// seçili Minecraft sürümünde uygun sürümü yoksa atlanır.
const FPS_BOOST_SLUGS = Object.freeze([
  'lithium',
  'ferrite-core',
  'immediatelyfast',
  'entityculling',
  'modernfix',
  'dynamic-fps',
]);
// Paket ilk kez açıldığında render mesafesi bu değere ayarlanır (sonra oyun içinden değiştirilebilir).
const FPS_BOOST_RENDER_DISTANCE = 12;
// Vanilla varsayılanı maxFps:120 — FPS modları ne kazandırırsa kazandırsın sayaç 120'de takılır.
// 260 = oyundaki "Sınırsız".
// FPS Paketi sınırı kaldırır ('unlimited'); Tam Paket 120'de sabit tutar ('capped').
const FPS_BOOST_FORCED_OPTIONS = Object.freeze({
  unlimited: Object.freeze({
    renderDistance: FPS_BOOST_RENDER_DISTANCE,
    maxFps: 260,
    enableVsync: 'false',
  }),
  capped: Object.freeze({
    renderDistance: FPS_BOOST_RENDER_DISTANCE,
    maxFps: 120,
  }),
});
// Zorlanan ayar listesi değişince artır: mevcut kurulumlarda ayar bir kez daha uygulanır.
const FPS_BOOST_TUNE_VERSION = 4;
// Paket dışında (Create dahil) geri alınan ayarlar ve önceki değer bilinmiyorsa dönülecek vanilla varsayılanı.
// options.txt tüm yükleyicilerde ortak; geri alınmazsa sınırsız FPS diğer profillere de sızar.
const FPS_BOOST_RESTORE_DEFAULTS = Object.freeze({ maxFps: '120' });
const FPS_BOOST_MARKER_FILE = '.marsana-fps-pack.json';
const FLYWHEEL_CONFIG_REL = path.join('config', 'flywheel-client.toml');
// Launcher'ın indirdiği Create jar'larının adları burada tutulur; seçim kaldırıldığında
// yalnızca bu jar silinir, kullanıcının elle koyduğu Create'e dokunulmaz.
const CREATE_MARKER_FILE = '.marsana-create.json';
const STASH_SUFFIXES = ['.marsana-stashed-fabric', '.marsana-stashed-forge'];
const FULLBRIGHT_UB_SLUG = 'fullbright-ub';
const POLYTONE_SLUG = 'polytone';
const FULLBRIGHT_PACK_LOCAL_NAME = 'fullbright-ub.zip';
const BETTER_LEAVES_SLUG = 'better-leaves';
const BETTER_LEAVES_PACK_LOCAL_NAME = 'better-leaves.zip';
const CULL_LEAVES_SLUG = 'cull-leaves';
const GLOWING_ORES_SLUG = 'new-glowing-ores';
const GLOWING_ORES_PACK_LOCAL_NAME = 'new-glowing-ores.zip';
const ROUND_TREES_SLUG = 'round-trees';
const ROUND_TREES_PACK_LOCAL_NAME = 'round-trees.zip';
const CROPS_3D_SLUG = '3d-crops';
const CROPS_3D_PACK_LOCAL_NAME = '3d-crops.zip';
const CONTINUITY_SLUG = 'continuity';
const SODIUM_EXTRA_SLUG = 'sodium-extra';
const SODIUM_SLUG = 'sodium';
const DEFAULT_SHADER_SLUG = 'complementary-reimagined';
const OPTIFINE_PROJECT = 'optifine-for-fabric';

// UI'dan gelen shader slug'ını kabul edilen değerlere kıs — geçersiz/eski bir
// slug Modrinth'te 404'e dönüp tüm launch'u patlatabilir. Tanınmayan slug
// için sessizce default'a düş.
const KNOWN_SHADER_SLUGS = new Set([
  'complementary-reimagined', 'complementary-unbound', 'bsl-shaders',
  'photon-shader', 'solas-shader', 'bliss-shader', 'rethinking-voxels',
  'makeup-ultra-fast-shaders', 'potato-shaders', 'super-duper-vanilla', 'insanity-shader',
  'pastel-shaders', 'mellow', 'astralex', 'nostalgia-shader',
  'miniature-shader', 'vanillaa', 'hysteria-shaders', 'kappa-shader',
  'spooklementary', 'lite-shaders', 'clarityshader',
]);

function resolveShaderSlug(requested) {
  if (typeof requested === 'string' && KNOWN_SHADER_SLUGS.has(requested)) return requested;
  return DEFAULT_SHADER_SLUG;
}

// Modrinth dosya adları (AstraLex vb.) § kodları içerebiliyor. Yerel diskte
// her zaman slug.zip kullan — Iris eşleşmesi ve önbellek tutarlı kalır.
function shaderPackLocalName(slug) {
  return `${resolveShaderSlug(slug)}.zip`;
}

function isModrinthNotFound(err) {
  return err instanceof LauncherError && err.code === Codes.MODRINTH_NOT_FOUND;
}

// (Modrinth sürüm-seçim yardımcıları modrinthVersionSelect.js'e taşındı — yukarıda
//  require ile aynı adlarla içe alınır.)

// Modrinth'te en yeni sürüm "Border" (yalnızca Continuity); OptiFine yolu "Default" ister.
// 1.21.9+ ve 26.x: pack.mcmeta min_format/max_format zorunlu; Modrinth paketleri
// eski pack_format + supported_formats ile gelince oyun başlangıçta paketi siliyor.
function resourcePackFormatForGameVersion(gameVersion) {
  const id = String(gameVersion || '').trim();
  const m26 = id.match(/^26\.(\d+)(?:\.(\d+))?$/);
  if (m26) {
    const minor = parseInt(m26[1], 10);
    if (minor <= 1) return 84;
    if (minor === 2) return 88;
    return 84 + (minor - 1) * 4;
  }
  const m121 = id.match(/^1\.21(?:\.(\d+))?$/);
  if (m121) {
    const patch = m121[1] ? parseInt(m121[1], 10) : 0;
    if (patch <= 1) return 34;
    if (patch === 2 || patch === 3) return 42;
    if (patch === 4) return 46;
    if (patch === 5) return 55;
    if (patch === 6 || patch === 7) return 63;
    if (patch === 8) return 64;
    if (patch === 9 || patch === 10) return 69;
    if (patch === 11) return 75;
    return 69;
  }
  if (/^1\.22/.test(id)) return 88;
  return null;
}

function gameUsesModernResourcePackFormat(gameVersion) {
  const fmt = resourcePackFormatForGameVersion(gameVersion);
  return fmt != null && fmt >= 65;
}

function packFormatScalar(fmt) {
  if (fmt == null) return null;
  if (Array.isArray(fmt)) return fmt[0];
  return fmt;
}

function packAlreadySupportsGameFormat(pack, format) {
  const min = packFormatScalar(pack.min_format);
  const max = packFormatScalar(pack.max_format);
  if (min == null || max == null) return false;
  // 1.21.9+ oyunları geniş min/max aralığını (ör. 55–84) reddedip options.txt'ten
  // silebiliyor; hedef sürümle birebir eşleşme gerekir.
  return (
    min === format &&
    max === format &&
    pack.pack_format == null &&
    pack.supported_formats == null
  );
}

// 1.21.9 öncesi oyunlar pack.mcmeta'da pack_format ister; yoksa paketi hiç yüklemez
// ("Couldn't load pack metadata"). Aynı zip önce 26.x için min/max_format'a
// yamalanıp sonra eski bir sürümde açılınca bu olur — geri yamalamak gerekir.
const LEGACY_FALLBACK_PACK_FORMAT = 34;

function patchResourcePackZipForGameVersion(zipPath, gameVersion) {
  const modern = gameUsesModernResourcePackFormat(gameVersion);
  const format = modern
    ? resourcePackFormatForGameVersion(gameVersion)
    : resourcePackFormatForGameVersion(gameVersion) ?? LEGACY_FALLBACK_PACK_FORMAT;
  if (format == null || !fs.existsSync(zipPath)) return false;

  const zip = new AdmZip(zipPath);
  const entry = zip.getEntry('pack.mcmeta');
  if (!entry) return false;

  let meta;
  try {
    meta = JSON.parse(entry.getData().toString('utf8'));
  } catch {
    return false;
  }

  const pack = meta.pack || {};
  const description = pack.description != null ? pack.description : 'Resource pack';
  if (modern) {
    if (packAlreadySupportsGameFormat(pack, format)) return false;
    meta.pack = { description, min_format: format, max_format: format };
  } else {
    // Paketin kendi pack_format'ı varsa dokunma (orijinal Modrinth paketi).
    if (typeof pack.pack_format === 'number') return false;
    meta.pack = { description, pack_format: format };
  }

  // adm-zip writeZip() mevcut arşivi yerinde güncellerken bazı paketleri (3D crops vb.)
  // bozabiliyor; çıkar → pack.mcmeta yaz → yeniden zip'le akışı güvenli.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-rp-'));
  const tmpOut = `${zipPath}.marsana-patch.tmp`;
  try {
    // Kaynak paketi Modrinth'ten indirilmiş uzak bir zip; girdi adları güvenilmez.
    // adm-zip'in extractAllTo'su yerine kendi kapsama kontrolümüz kullanılır.
    // Güvensiz bir girdi çıkarsa hata fırlar, aşağıdaki catch paketi olduğu gibi
    // bırakır (yama uygulanmaz) — bozuk paket yerine yamasız paket tercih edilir.
    extractZipInside(zip, tmpRoot);
    fs.writeFileSync(path.join(tmpRoot, 'pack.mcmeta'), `${JSON.stringify(meta, null, 3)}\n`, 'utf8');
    const newZip = new AdmZip();
    newZip.addLocalFolder(tmpRoot);
    newZip.writeZip(tmpOut);
    fs.renameSync(tmpOut, zipPath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      /* ignore */
    }
    return false;
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function ensureResourcePackCompatibleForGame({ resourcepacksDir, localName, gameVersion }) {
  if (!localName || !resourcepacksDir) return;
  patchResourcePackZipForGameVersion(path.join(resourcepacksDir, localName), gameVersion);
}

function customIdFor(gameVersion, presets, shaderSlug, { loaderPrefix = 'marsana' } = {}) {
  if (presets.optifine) return `${loaderPrefix}-optifine-${gameVersion}`;
  if (presets.shaderFps && shaderSlug && KNOWN_SHADER_SLUGS.has(shaderSlug)) {
    return `${loaderPrefix}-shader-${gameVersion}-${shaderSlug}`;
  }
  if (presets.voiceChat && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm) {
    return `${loaderPrefix}-voice-${gameVersion}`;
  }
  if (presets.fullbrightUb && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm) {
    return `${loaderPrefix}-fullbright-${gameVersion}`;
  }
  if (presets.betterLeaves && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm) {
    return `${loaderPrefix}-betterleaves-${gameVersion}`;
  }
  if (presets.glowingOres && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm) {
    return `${loaderPrefix}-glowingores-${gameVersion}`;
  }
  if (presets.roundTrees && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.crops3d && !presets.schematicFarm) {
    return `${loaderPrefix}-roundtrees-${gameVersion}`;
  }
  if (presets.crops3d && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.schematicFarm) {
    return `${loaderPrefix}-crops3d-${gameVersion}`;
  }
  if (presets.schematicFarm && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.sodium && !presets.sodiumExtra) {
    return `${loaderPrefix}-schematic-${gameVersion}`;
  }
  if (presets.sodiumExtra && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm && !presets.sodium) {
    return `${loaderPrefix}-sodiumextra-${gameVersion}`;
  }
  if (presets.sodium && !presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm && !presets.sodiumExtra) {
    return `${loaderPrefix}-sodium-${gameVersion}`;
  }
  if (presets.shaderFps || presets.embossedBlocks || presets.voiceChat || presets.fullbrightUb || presets.betterLeaves || presets.glowingOres || presets.roundTrees || presets.crops3d || presets.schematicFarm || presets.sodium || presets.sodiumExtra) {
    return `${loaderPrefix}-shader-${gameVersion}`;
  }
  return `${loaderPrefix}-shader-${gameVersion}`;
}

function cleanupStaleShaderPacks(shaderpacksDir, activeSlug) {
  if (!fs.existsSync(shaderpacksDir)) return;
  const keepName = shaderPackLocalName(activeSlug);
  for (const entry of fs.readdirSync(shaderpacksDir)) {
    if (!entry.toLowerCase().endsWith('.zip')) continue;
    if (entry === keepName) continue;
    const lower = entry.toLowerCase();
    const isKnown = [...KNOWN_SHADER_SLUGS].some((s) => lower === `${s}.zip`);
    // § (Minecraft renk kodu) ya da bozuk kodlanmış hâli Â§ içeren eski paket adları.
    if (isKnown || /§|Â§/.test(entry)) {
      removeIfExists(path.join(shaderpacksDir, entry));
    }
  }
}

function isCorruptShaderPackName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  return /§|Â§|\u00C2\u00A7|LexBoosT/i.test(s);
}

function repairLegacyShaderPack({ gameRoot, shaderpacksDir, shaderSlug, activateFns }) {
  const slug = resolveShaderSlug(shaderSlug);
  const targetName = shaderPackLocalName(slug);
  const targetPath = path.join(shaderpacksDir, targetName);

  if (fs.existsSync(shaderpacksDir) && !fs.existsSync(targetPath)) {
    for (const entry of fs.readdirSync(shaderpacksDir)) {
      if (!entry.toLowerCase().endsWith('.zip')) continue;
      if (entry === targetName) continue;
      const lower = entry.toLowerCase();
      const slugHint = slug.replace(/-/g, '');
      if (
        isCorruptShaderPackName(entry) ||
        lower.includes(slugHint) ||
        (slug === 'astralex' && /astra|lexboost/i.test(lower))
      ) {
        fs.renameSync(path.join(shaderpacksDir, entry), targetPath);
        break;
      }
    }
  }

  for (const activate of activateFns) {
    activate({ gameRoot, shaderpackFilename: targetName });
  }

  const modsDir = path.join(gameRoot, 'mods');
  const bundle = readBundle(modsDir);
  if (!bundle) return targetName;
  const current = (bundle.shaderpacks || [])[0];
  if (current !== targetName || isCorruptShaderPackName(current)) {
    writeBundle(modsDir, {
      ...bundle,
      shaderSlug: slug,
      shaderpacks: fs.existsSync(targetPath) ? [targetName] : bundle.shaderpacks,
      updatedAt: Date.now(),
    });
  }
  return targetName;
}

function normalizePresets(p) {
  const shaderFps = !!(p && p.shaderFps);
  const sodiumExplicit = p && typeof p.sodium === 'boolean';
  return {
    shaderFps,
    embossedBlocks: !!(p && p.embossedBlocks),
    optifine: !!(p && p.optifine),
    voiceChat: !!(p && p.voiceChat),
    fullbrightUb: !!(p && p.fullbrightUb),
    betterLeaves: !!(p && p.betterLeaves),
    glowingOres: !!(p && p.glowingOres),
    roundTrees: !!(p && p.roundTrees),
    crops3d: !!(p && p.crops3d),
    schematicFarm: !!(p && p.schematicFarm),
    marsanaClientMenu: !!(p && p.marsanaClientMenu),
    clientHudPack: !!(p && p.clientHudPack),
    sodium: sodiumExplicit ? !!p.sodium : shaderFps,
    sodiumExtra: !!(p && p.sodiumExtra),
    // OptiFine paketi kendi optimizasyon modlarını getirir; ikisi birlikte çift jar üretir.
    // Kullanıcının "Mod ekle" ile eklediği, bu seçimde yüklenecek mod var.
    userMods: !!(p && p.userMods),
    fpsBoost: !!(p && p.fpsBoost && !p.optifine),
    fpsUnlimited: !!(p && p.fpsBoost && !p.optifine && p.fpsUnlimited),
  };
}

const STRICT_PATCH_MOD_SLUGS = new Set([
  ...CLIENT_HUD_REQUIRED_SLUGS,
  'sodium-extra',
  'iris',
  'sodium',
]);

// Yalnızca ön sürümü güncel olan modlar: Steam 'n' Rails 1.21.1 portunun son "release"i
// (0.2.1) eski kalıyor, güncel içerik beta kanalında yayınlanıyor.
const PRERELEASE_MOD_SLUGS = new Set(['create-steam-n-rails-1.21.1']);

const OPTIONAL_LOADER_MOD_SLUGS = new Set([POLYTONE_SLUG, ...CLIENT_HUD_MOD_SLUGS]);

function usesStrictModrinthPatch(gameVersion) {
  const id = String(gameVersion || '').trim();
  return /^\d+\.\d+\.\d+$/.test(id) && !/^26\./.test(id);
}

function polytoneSupportedForGameVersion(gameVersion) {
  // Polytone Modrinth'te en fazla 1.21.11'e kadar; 26.x için native jar yok.
  return !/^26\./.test(String(gameVersion || '').trim());
}

function fullbrightNeedsPolytone(p, gameVersion) {
  return !!(
    p.fullbrightUb &&
    p.shaderFps &&
    p.sodium &&
    !p.optifine &&
    polytoneSupportedForGameVersion(gameVersion)
  );
}

function betterLeavesNeedsCullLeaves(p) {
  // Better Leaves kaynak paketi tek başına yetmez; Cull Leaves (veya OptiFine Smart Leaves) gerekir.
  return !!(p.betterLeaves && !p.optifine);
}

function glowingOresNeedsContinuity(p) {
  return !!(p.glowingOres && !p.optifine && !p.embossedBlocks);
}

function sodiumExtraNeedsSodiumStack(p) {
  return !!(p.sodiumExtra && !p.sodium);
}

function modrinthSlugsForPresets(p, gameVersion) {
  if (p.optifine) {
    return [];
  }
  const out = [];
  const seen = new Set();
  const add = (slug) => {
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  };
  if (p.shaderFps) SHADER_FPS_SLUGS.forEach(add);
  if (p.embossedBlocks) EMBOSSED_SLUGS.forEach(add);
  if (p.voiceChat) add(VOICE_CHAT_SLUG);
  if (fullbrightNeedsPolytone(p, gameVersion)) add(POLYTONE_SLUG);
  if (betterLeavesNeedsCullLeaves(p)) add(CULL_LEAVES_SLUG);
  if (glowingOresNeedsContinuity(p)) add(CONTINUITY_SLUG);
  if (p.clientHudPack) {
    for (const slug of CLIENT_HUD_REQUIRED_SLUGS) add(slug);
    for (const slug of CLIENT_HUD_MOD_SLUGS) add(slug);
  }
  if (p.schematicFarm || p.marsanaClientMenu || p.userMods) add('fabric-api');
  if (p.sodium) {
    add(SODIUM_SLUG);
    add('fabric-api');
  }
  if (p.sodiumExtra) {
    add(SODIUM_EXTRA_SLUG);
    if (sodiumExtraNeedsSodiumStack(p)) {
      add(SODIUM_SLUG);
      add('fabric-api');
    }
  }
  return out;
}

// OptiFine modpack'i Continuity gibi opsiyonel modları `*.jar.disabled` olarak
// getiriyor. Kullanıcı "kabartma" preset'ini de seçtiyse bu modları etkinleştir.
const OPTIFINE_EMBOSSED_MOD_PREFIXES = Object.freeze(['continuity']);

/** OptiFine mrpack eski surumle getirir; Modrinth'ten yeniden cekilir. */
const OPTIFINE_RECONCILE_SLUGS = Object.freeze([
  'krypton',
  'lithium',
  // Modrinth slug'i 'ferrite-core' (tireli); 'ferritecore' 404 verir. Zorunlu
  // bagimlilik degil, ama yanlis slug reconcile'in bundled jar'i silip geri
  // koyamamasina -> pack'in bellek optimizasyonu modunu kaybetmesine yol acar.
  'ferrite-core',
  'immediatelyfast',
  'modmenu',
  'dynamic-fps',
  'fabric-language-kotlin',
  // Modrinth slug'i 'forge-config-api-port'; 'forgeconfigapiport' 404 verir. Yanlis
  // slugla reconcile bundled jar'i siler ama yeniden indiremez -> rrls bagimliligini
  // kaybeder ve oyun "requires forgeconfigapiport, which is missing" ile coker.
  'forge-config-api-port',
]);

const OPTIFINE_RECONCILE_JAR_TESTS = Object.freeze({
  krypton: /^krypton-/i,
  lithium: /^lithium-fabric-/i,
  // Anahtar Modrinth slug'i; regex indirilen dosya adini test eder (ferritecore-8.1.0-fabric.jar).
  'ferrite-core': /^ferritecore-/i,
  immediatelyfast: /^immediatelyfast/i,
  modmenu: /^modmenu-/i,
  'dynamic-fps': /^dynamic[-_]?fps/i,
  'fabric-language-kotlin': /^fabric-language-kotlin/i,
  // Anahtar Modrinth slug'i; regex ise indirilen dosya adini test eder
  // (ForgeConfigAPIPort-v21.9.8+mc1.21.9-Fabric.jar -> forgeconfigapiport...).
  'forge-config-api-port': /^forgeconfigapiport/i,
});

/** OptiFine paketinde rrls vb. ile cakisan modlar — kaldirilir, yeniden indirilmez. */
const OPTIFINE_STRIP_JAR_TESTS = Object.freeze([
  /^dark-loading-screen/i,
  /^macos[-_]?input/i,
]);

function stripOptifineConflictingJars(modsDir, jars) {
  if (!fs.existsSync(modsDir)) {
    return Array.isArray(jars)
      ? jars.filter((name) => !OPTIFINE_STRIP_JAR_TESTS.some((re) => re.test(String(name).toLowerCase())))
      : [];
  }
  let out = Array.isArray(jars)
    ? jars.filter((name) => !OPTIFINE_STRIP_JAR_TESTS.some((re) => re.test(String(name).toLowerCase())))
    : [];
  for (const entry of fs.readdirSync(modsDir)) {
    if (!entry.endsWith('.jar') && !entry.endsWith('.jar.disabled')) continue;
    if (!OPTIFINE_STRIP_JAR_TESTS.some((re) => re.test(entry.toLowerCase()))) continue;
    removeIfExists(path.join(modsDir, entry));
    out = out.filter((name) => name !== entry);
  }
  return out;
}

function enableOptifineEmbossedMods(modsDir) {
  if (!fs.existsSync(modsDir)) return [];
  const enabled = [];
  for (const entry of fs.readdirSync(modsDir)) {
    if (!entry.endsWith('.jar.disabled')) continue;
    const lower = entry.toLowerCase();
    if (!OPTIFINE_EMBOSSED_MOD_PREFIXES.some((p) => lower.startsWith(p))) continue;
    const from = path.join(modsDir, entry);
    const to = path.join(modsDir, entry.slice(0, -'.disabled'.length));
    fs.renameSync(from, to);
    enabled.push(path.basename(to));
  }
  return enabled;
}

// Continuity'nin yan-yana bağlı doku (CTM) etkisi ancak built-in resource
// pack'leri Minecraft'ın `options.txt` `resourcePacks` listesinde yer aldığında
// görünür. Mod yokken Minecraft bu paketleri otomatik kaldırıyor, mod tekrar
// yüklendiğinde geri eklemiyor.
const CONTINUITY_PACKS = Object.freeze(['continuity:default', 'continuity:glass_pane_culling_fix']);

function ensureContinuityResourcePacks(gameRoot) {
  const optionsPath = path.join(gameRoot, 'options.txt');
  if (!fs.existsSync(optionsPath)) return;
  const original = fs.readFileSync(optionsPath, 'utf8');
  const match = original.match(/^resourcePacks:(.*)$/m);
  if (!match) return;
  let arr;
  try {
    arr = JSON.parse(match[1].trim());
  } catch {
    return;
  }
  if (!Array.isArray(arr)) return;
  const missing = CONTINUITY_PACKS.filter((p) => !arr.includes(p));
  if (missing.length === 0) return;
  const vanillaIdx = arr.indexOf('vanilla');
  const insertAt = vanillaIdx >= 0 ? vanillaIdx + 1 : 0;
  arr.splice(insertAt, 0, ...missing);
  const updated = original.replace(/^resourcePacks:.*$/m, `resourcePacks:${JSON.stringify(arr)}`);
  fs.writeFileSync(optionsPath, updated, 'utf8');
}

const MANAGED_MOD_RESOURCE_PACKS = Object.freeze([
  FULLBRIGHT_PACK_LOCAL_NAME,
  BETTER_LEAVES_PACK_LOCAL_NAME,
  GLOWING_ORES_PACK_LOCAL_NAME,
  CROPS_3D_PACK_LOCAL_NAME,
  ROUND_TREES_PACK_LOCAL_NAME,
]);

function managedModResourcePackEntries() {
  return MANAGED_MOD_RESOURCE_PACKS.map((name) => `file/${name}`);
}

function continuityResourcePacksNeeded(presets) {
  return !!(presets.embossedBlocks || glowingOresNeedsContinuity(presets));
}

function modResourcePackFilenamesForPresets(presets) {
  const files = [];
  if (presets.fullbrightUb) files.push(FULLBRIGHT_PACK_LOCAL_NAME);
  if (presets.betterLeaves) files.push(BETTER_LEAVES_PACK_LOCAL_NAME);
  if (presets.glowingOres) files.push(GLOWING_ORES_PACK_LOCAL_NAME);
  if (presets.crops3d) files.push(CROPS_3D_PACK_LOCAL_NAME);
  // Round Trees diğer paketlerin üstünde olmalı (Modrinth önerisi).
  if (presets.roundTrees) files.push(ROUND_TREES_PACK_LOCAL_NAME);
  return files;
}

function readPreservedUserResourcePacks(optionsPath) {
  if (!fs.existsSync(optionsPath)) return [];
  const match = fs.readFileSync(optionsPath, 'utf8').match(/^resourcePacks:(.*)$/m);
  if (!match) return [];
  try {
    const arr = JSON.parse(match[1].trim());
    if (!Array.isArray(arr)) return [];
    const managed = new Set(['vanilla', ...CONTINUITY_PACKS, ...managedModResourcePackEntries()]);
    return arr.filter((entry) => !managed.has(entry));
  } catch {
    return [];
  }
}

function writeResourcePacksLine(optionsPath, entries) {
  const resourceLine = `resourcePacks:${JSON.stringify(entries)}`;
  if (!fs.existsSync(optionsPath)) {
    fs.writeFileSync(optionsPath, `${resourceLine}\n`, 'utf8');
    return;
  }
  const original = fs.readFileSync(optionsPath, 'utf8');
  if (/^resourcePacks:.*$/m.test(original)) {
    fs.writeFileSync(optionsPath, original.replace(/^resourcePacks:.*$/m, resourceLine), 'utf8');
    return;
  }
  const sep = original.endsWith('\n') || original.length === 0 ? '' : '\n';
  fs.writeFileSync(optionsPath, `${original}${sep}${resourceLine}\n`, 'utf8');
}

function applyModResourcePackPresets({ gameRoot, gameVersion, presets, resourcepacksDir }) {
  let p = normalizePresets(presets);
  if (
    p.fullbrightUb &&
    !marsanaClientModService.isFeatureEnabled(
      gameRoot,
      marsanaClientModService.FULLBRIGHT_FEATURE_ID,
      true
    )
  ) {
    p = { ...p, fullbrightUb: false };
  }
  const files = modResourcePackFilenamesForPresets(p);
  const needContinuity = continuityResourcePacksNeeded(p);
  if (files.length === 0 && !needContinuity) return;

  const enabledFiles = [];
  for (const localName of files) {
    const zipPath = path.join(resourcepacksDir, localName);
    if (!fs.existsSync(zipPath)) continue;
    ensureResourcePackCompatibleForGame({ resourcepacksDir, localName, gameVersion });
    enabledFiles.push(localName);
  }

  const optionsPath = path.join(gameRoot, 'options.txt');
  const preserved = readPreservedUserResourcePacks(optionsPath);
  const entries = ['vanilla'];
  if (needContinuity) {
    for (const pack of CONTINUITY_PACKS) {
      if (!entries.includes(pack)) entries.push(pack);
    }
  }
  for (const localName of enabledFiles) {
    const entry = `file/${localName}`;
    if (!entries.includes(entry)) entries.push(entry);
  }
  for (const entry of preserved) {
    if (!entries.includes(entry)) entries.push(entry);
  }
  writeResourcePacksLine(optionsPath, entries);
  if (needContinuity) ensureContinuityResourcePacks(gameRoot);
}

function ensureFileResourcePackInOptions(gameRoot, filename) {
  const optionsPath = path.join(gameRoot, 'options.txt');
  const entry = `file/${filename}`;

  if (!fs.existsSync(optionsPath)) {
    fs.writeFileSync(
      optionsPath,
      `resourcePacks:["vanilla","${entry}"]\n`,
      'utf8'
    );
    return;
  }

  const original = fs.readFileSync(optionsPath, 'utf8');
  const match = original.match(/^resourcePacks:(.*)$/m);
  if (!match) {
    const sep = original.endsWith('\n') || original.length === 0 ? '' : '\n';
    fs.writeFileSync(optionsPath, `${original}${sep}resourcePacks:["vanilla","${entry}"]\n`, 'utf8');
    return;
  }
  let arr;
  try {
    arr = JSON.parse(match[1].trim());
  } catch {
    return;
  }
  if (!Array.isArray(arr)) return;
  if (arr.includes(entry)) return;
  const vanillaIdx = arr.indexOf('vanilla');
  const insertAt = vanillaIdx >= 0 ? vanillaIdx + 1 : 0;
  arr.splice(insertAt, 0, entry);
  const updated = original.replace(/^resourcePacks:.*$/m, `resourcePacks:${JSON.stringify(arr)}`);
  fs.writeFileSync(optionsPath, updated, 'utf8');
}

function clothConfigJarPresent(modsDir) {
  return hudDepsService.clothConfigJarPresent(modsDir);
}

function bundleListsIncompatibleManagedJars(jars, gameVersion) {
  if (!Array.isArray(jars)) return false;
  return jars.some(
    (name) =>
      modCompatibilityService.isManagedModFamilyJar(name) &&
      modCompatibilityService.isJarFilenameIncompatibleWithGame(name, gameVersion)
  );
}

function refreshManagedJarEntries(jars, modsDir, gameVersion) {
  let out = Array.isArray(jars) ? jars.filter(
    (name) =>
      !modCompatibilityService.isManagedModFamilyJar(name) ||
      modCompatibilityService.jarVersionMatchesGame(name, gameVersion)
  ) : [];
  if (!fs.existsSync(modsDir)) return out;
  for (const entry of fs.readdirSync(modsDir)) {
    if (!entry.endsWith('.jar') || entry.endsWith('.jar.disabled')) continue;
    if (!modCompatibilityService.isManagedModFamilyJar(entry)) continue;
    if (!modCompatibilityService.jarVersionMatchesGame(entry, gameVersion)) continue;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function clientHudDependenciesOk(modsDir, modPresets) {
  if (!modPresets) return true;
  return hudDepsService.fabricHudRuntimeDepsOk(modsDir, {
    clientHudPack: !!modPresets.clientHudPack,
  });
}

function presetsMatch(saved, wanted) {
  if (
    !saved ||
    typeof saved.shaderFps !== 'boolean' ||
    typeof saved.embossedBlocks !== 'boolean' ||
    typeof saved.optifine !== 'boolean' ||
    typeof saved.voiceChat !== 'boolean' ||
    typeof saved.fullbrightUb !== 'boolean' ||
    typeof saved.betterLeaves !== 'boolean' ||
    typeof saved.glowingOres !== 'boolean' ||
    typeof saved.roundTrees !== 'boolean' ||
    typeof saved.crops3d !== 'boolean' ||
    typeof saved.schematicFarm !== 'boolean' ||
    typeof saved.marsanaClientMenu !== 'boolean' ||
    typeof saved.clientHudPack !== 'boolean' ||
    typeof saved.sodium !== 'boolean' ||
    typeof saved.sodiumExtra !== 'boolean'
  ) {
    return false;
  }
  return (
    saved.shaderFps === wanted.shaderFps &&
    saved.embossedBlocks === wanted.embossedBlocks &&
    saved.optifine === wanted.optifine &&
    saved.voiceChat === wanted.voiceChat &&
    saved.fullbrightUb === wanted.fullbrightUb &&
    saved.betterLeaves === wanted.betterLeaves &&
    saved.glowingOres === wanted.glowingOres &&
    saved.roundTrees === wanted.roundTrees &&
    saved.crops3d === wanted.crops3d &&
    saved.schematicFarm === wanted.schematicFarm &&
    saved.marsanaClientMenu === wanted.marsanaClientMenu &&
    saved.clientHudPack === wanted.clientHudPack &&
    saved.sodium === wanted.sodium &&
    saved.sodiumExtra === wanted.sodiumExtra &&
    // Eski bundle'larda alan yok; yok = kapalı.
    !!saved.fpsBoost === !!wanted.fpsBoost &&
    !!saved.userMods === !!wanted.userMods
  );
}

function readBundle(modsDir) {
  const p = path.join(modsDir, BUNDLE_FILE);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeBundle(modsDir, data) {
  fs.writeFileSync(path.join(modsDir, BUNDLE_FILE), JSON.stringify(data, null, 2), 'utf8');
}

function removeIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    /* ignore */
  }
}

function allFilesExist(base, names) {
  if (!Array.isArray(names)) return true;
  return names.every((n) => n && fs.existsSync(path.join(base, n)));
}

function statusEmitter(emit) {
  return (text) => emit && emit.status && emit.status({ text });
}

function createShaderStackService({ httpClient, fabricInstaller, modrinthClient, mrpackInstaller, repoRoot }) {
  function ensureClothConfigForHud({ modsDir, gameVersion, status, jars }) {
    hudDepsService.recoverFabricModsFromMisstash(modsDir, gameVersion);
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    hudDepsService.reenableClothConfigJar(modsDir);
    let out = Array.isArray(jars) ? jars.slice() : [];
    if (repoRoot) {
      const bundled = hudDepsService.installBundledClothConfig({
        repoRoot,
        modsDir,
        gameVersion,
        onNotice: status,
      });
      if (bundled && !out.includes(bundled)) out.push(bundled);
    }
    return out;
  }

  async function ensureHudRuntimeDepsAsync({ modsDir, gameVersion, status, jars, presets }) {
    let out = ensureClothConfigForHud({ modsDir, gameVersion, status, jars });
    const clientHudPack = !!(presets && presets.clientHudPack);
    if (!hudDepsService.fabricHudRuntimeDepsNeeded(modsDir, { clientHudPack })) return out;

    const slugsToFetch = [];
    if (
      !hudDepsService.fabricKotlinJarPresent(modsDir) &&
      (clientHudPack || hudDepsService.kotlinRuntimeDepNeeded(modsDir))
    ) {
      slugsToFetch.push('fabric-language-kotlin');
    }
    if (
      !hudDepsService.modmenuJarPresent(modsDir) &&
      (clientHudPack || hudDepsService.modmenuRuntimeDepNeeded(modsDir))
    ) {
      slugsToFetch.push('modmenu');
    }
    if (clientHudPack && !clothConfigJarPresent(modsDir)) {
      slugsToFetch.push('cloth-config');
    }

    if (slugsToFetch.length > 0) {
      const requiredJars = await downloadModsFromSlugs({
        modsDir,
        gameVersion,
        slugs: [...new Set(slugsToFetch)],
      });
      out = [...new Set([...out, ...requiredJars])];
    }

    if (!hudDepsService.fabricHudRuntimeDepsOk(modsDir, { clientHudPack })) {
      const missing = [];
      if (
        (clientHudPack || hudDepsService.kotlinRuntimeDepNeeded(modsDir)) &&
        !hudDepsService.fabricKotlinJarPresent(modsDir)
      ) {
        missing.push('fabric-language-kotlin');
      }
      if (
        (clientHudPack || hudDepsService.modmenuRuntimeDepNeeded(modsDir)) &&
        !hudDepsService.modmenuJarPresent(modsDir)
      ) {
        missing.push('modmenu');
      }
      if (clientHudPack && !clothConfigJarPresent(modsDir)) missing.push('cloth-config');
      throw new LauncherError(
        Codes.MODRINTH_NOT_FOUND,
        `Fabric calisma modlari kurulamadi (${missing.join(', ')}). Internet baglantinizi kontrol edip tekrar deneyin.`
      );
    }
    return out;
  }

  async function ensureShaderCoreMods({ modsDir, gameVersion, presets, status, jars }) {
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    let out = Array.isArray(jars) ? jars.slice() : [];
    const need = [];

    if (presets.shaderFps && !presets.optifine) {
      if (!modCompatibilityService.coreIrisJarPresent(modsDir, gameVersion)) need.push('iris');
    }
    if (presets.sodium && !presets.optifine) {
      if (!modCompatibilityService.coreSodiumJarPresent(modsDir, gameVersion)) need.push(SODIUM_SLUG);
    }
    if (presets.sodiumExtra && !modCompatibilityService.sodiumExtraJarPresent(modsDir, gameVersion)) {
      need.push(SODIUM_EXTRA_SLUG);
    }
    if (sodiumExtraNeedsSodiumStack(presets) && !modCompatibilityService.coreSodiumJarPresent(modsDir, gameVersion)) {
      need.push(SODIUM_SLUG);
    }
    if (continuityResourcePacksNeeded(presets)) {
      if (!modCompatibilityService.continuityJarPresent(modsDir, gameVersion)) need.push('continuity');
    }

    if (need.length) {
      status(`Mod cekirdegi guncelleniyor (${need.join(', ')})...`);
      const coreJars = await downloadModsFromSlugs({ modsDir, gameVersion, slugs: need });
      out = [...new Set([...out, ...coreJars])];
    }

    const hasFabricApi = fs.existsSync(modsDir) &&
      fs.readdirSync(modsDir).some(
        (f) => /^fabric-api/i.test(f) && f.endsWith('.jar') && modCompatibilityService.jarVersionMatchesGame(f, gameVersion)
      );
    if ((presets.shaderFps || presets.embossedBlocks || presets.glowingOres || presets.sodium || sodiumExtraNeedsSodiumStack(presets)) && !hasFabricApi) {
      status('Fabric API eksik, indiriliyor...');
      const apiJars = await downloadModsFromSlugs({ modsDir, gameVersion, slugs: ['fabric-api'] });
      out = [...new Set([...out, ...apiJars])];
    }

    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    return out;
  }

  async function ensureOptifineReconciledMods({ modsDir, gameVersion, status, jars }) {
    if (!fs.existsSync(modsDir)) return Array.isArray(jars) ? jars.slice() : [];
    let out = Array.isArray(jars) ? jars.slice() : [];
    const slugsToRefresh = [];

    for (const slug of OPTIFINE_RECONCILE_SLUGS) {
      const test = OPTIFINE_RECONCILE_JAR_TESTS[slug];
      if (!test) continue;
      const hasFamilyJar = fs.readdirSync(modsDir).some(
        (f) => test.test(f) && (f.endsWith('.jar') || f.endsWith('.jar.disabled'))
      );
      if (!hasFamilyJar) continue;
      modCompatibilityService.removeModFamilyJars(modsDir, (f) => test.test(f));
      slugsToRefresh.push(slug);
      out = out.filter((name) => !test.test(String(name)));
    }

    if (!slugsToRefresh.length) return out;

    status(`OptiFine paketi modlari guncelleniyor (${slugsToRefresh.join(', ')})...`);
    const fresh = [];
    for (const slug of slugsToRefresh) {
      try {
        const jars = await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: [slug],
        });
        fresh.push(...jars);
      } catch {
        /* OptiFine paketindeki yardimci mod bu surumde yoksa atla — kirli jar zaten silindi */
      }
    }
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    return [...new Set([...out, ...fresh])];
  }

  async function ensureOptifineZoomify({ modsDir, gameVersion, status, jars }) {
    if (!/^26\./.test(String(gameVersion || '').trim())) return Array.isArray(jars) ? jars.slice() : [];
    let out = Array.isArray(jars) ? jars.slice() : [];
    const hasZoomify = fs.existsSync(modsDir) &&
      fs.readdirSync(modsDir).some((f) => /^zoomify/i.test(f) && f.endsWith('.jar'));
    if (hasZoomify) return out;
    status('Zoom (C) için Zoomify kuruluyor — resmi OptiFine 26.x henüz yok.');
    try {
      const fresh = await downloadModsFromSlugs({ modsDir, gameVersion, slugs: ['zoomify'] });
      out = [...new Set([...out, ...fresh])];
    } catch {
      /* optional */
    }
    return out;
  }

  async function finalizeOptifineModState({ modsDir, gameVersion, status, jars, presets }) {
    if (!presets || !presets.optifine) return Array.isArray(jars) ? jars.slice() : [];
    let out = stripOptifineConflictingJars(modsDir, jars);
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    out = await ensureOptifineReconciledMods({
      modsDir,
      gameVersion,
      status,
      jars: out,
    });
    out = stripOptifineConflictingJars(modsDir, out);
    out = await ensureOptifineZoomify({ modsDir, gameVersion, status, jars: out });
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    return refreshManagedJarEntries(out, modsDir, gameVersion);
  }

  function cachedReady({ versionDir, modsDir, shaderpacksDir, resourcepacksDir, gameVersion, versionJsonPath, readyPath, modPresets, shaderSlug }) {
    const existing = readBundle(modsDir);
    const wantsShader = modPresets.shaderFps && !modPresets.optifine;
    const expectedSlug = wantsShader ? resolveShaderSlug(shaderSlug) : null;
    const expectedPack = wantsShader ? shaderPackLocalName(expectedSlug) : null;
    if (
      !existing ||
      (existing.bundleVersion || 1) < SHADER_BUNDLE_VERSION ||
      !presetsMatch(existing.presets, modPresets) ||
      !fs.existsSync(versionJsonPath) ||
      !fs.existsSync(readyPath) ||
      existing.gameVersion !== gameVersion ||
      (wantsShader && existing.shaderSlug !== expectedSlug) ||
      (expectedPack && (existing.shaderpacks || [])[0] !== expectedPack) ||
      !allFilesExist(modsDir, existing.jars) ||
      !allFilesExist(shaderpacksDir, existing.shaderpacks || []) ||
      !allFilesExist(resourcepacksDir, existing.resourcepacks || []) ||
      (existing.shaderpacks || []).some((name) => /§/.test(String(name))) ||
      !clientHudDependenciesOk(modsDir, modPresets) ||
      (modPresets.marsanaClientMenu &&
        repoRoot &&
        marsanaClientModService.bundledJarAvailable(repoRoot, gameVersion) &&
        !marsanaClientModService.marsanaClientJarPresent(modsDir)) ||
      (modPresets.schematicFarm &&
        repoRoot &&
        schematicFarmModService.bundledJarAvailable(repoRoot, gameVersion) &&
        !schematicFarmModService.schematicFarmJarPresent(modsDir)) ||
      (modPresets.sodium &&
        !modPresets.optifine &&
        !modCompatibilityService.coreSodiumJarPresent(modsDir, gameVersion)) ||
      (modPresets.shaderFps &&
        !modPresets.optifine &&
        !modCompatibilityService.coreIrisJarPresent(modsDir, gameVersion)) ||
      (modPresets.sodiumExtra &&
        !modCompatibilityService.sodiumExtraJarPresent(modsDir, gameVersion)) ||
      (continuityResourcePacksNeeded(modPresets) &&
        !modCompatibilityService.continuityJarPresent(modsDir, gameVersion)) ||
      bundleListsIncompatibleManagedJars(existing.jars, gameVersion) ||
      (!modPresets.clientHudPack &&
        !modPresets.marsanaClientMenu &&
        modIsolationService.activeClientPackJarsPresent(modsDir, modPresets)) ||
      (!polytoneSupportedForGameVersion(gameVersion) &&
        (existing.jars || []).some((name) => /^polytone/i.test(String(name))))
    ) {
      return null;
    }
    let assetIndexId = existing.assetIndexId;
    if (!assetIndexId) {
      try {
        const merged = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
        assetIndexId = merged.assetIndex?.id || gameVersion;
      } catch {
        assetIndexId = gameVersion;
      }
    }
    return {
      customId: customIdFor(gameVersion, modPresets, shaderSlug),
      assetIndexId,
      shaderpacks: existing.shaderpacks || [],
    };
  }

  async function installFabricProfile({ gameVersion, customId, versionDir, versionJsonPath, fabricChannel = 'stable' }) {
    const { merged, loaderVersion } = await fabricInstaller.buildMergedProfile(gameVersion, {
      channel: fabricChannel,
    });
    merged.id = customId;
    await fs.promises.mkdir(versionDir, { recursive: true });
    fs.writeFileSync(versionJsonPath, JSON.stringify(merged, null, 2), 'utf8');
    return { merged, loaderVersion };
  }

  // MCLC, Minecraft 1.21+'in numerik asset index ID'sini (örn. "30") gameVersion
  // adıyla kaydedebiliyor; sonuç olarak oyun aradığı `<id>.json`'u bulamayıp
  // panorama, diller ve sesleri yükleyemiyor. Eksikse Mojang'dan indirip
  // doğru isimle yerleştir.
  async function ensureAssetIndexFile({ gameRoot, assetIndex }) {
    if (!assetIndex || !assetIndex.id || !assetIndex.url) return;
    const indexesDir = path.join(gameRoot, 'assets', 'indexes');
    await fs.promises.mkdir(indexesDir, { recursive: true });
    // assetIndex.id uzak Mojang JSON'undan geliyor; dosya adına doğrudan gömülüyor.
    const targetPath = assertInside(
      indexesDir,
      `${assetIndex.id}.json`,
      `Asset index adı güvenli değil: "${assetIndex.id}".`
    );
    if (fs.existsSync(targetPath)) return;
    await httpClient.download(assetIndex.url, targetPath, {
      sha1: assetIndex.sha1,
      size: assetIndex.size,
    });
  }

  function cleanupPreviousBundle({ modsDir, shaderpacksDir, resourcepacksDir }) {
    const prev = readBundle(modsDir);
    if (!prev) return;
    for (const jar of prev.jars || []) removeIfExists(path.join(modsDir, jar));
    for (const pack of prev.shaderpacks || []) removeIfExists(path.join(shaderpacksDir, pack));
    for (const pack of prev.resourcepacks || []) removeIfExists(path.join(resourcepacksDir, pack));
  }

  // Paketten çıkarılmış ve oyunu çökerten modlar: bundle listesinde olmasalar da silinir.
  function removeRetiredClientHudJars(modsDir) {
    if (!fs.existsSync(modsDir)) return;
    for (const entry of fs.readdirSync(modsDir)) {
      if (RETIRED_CLIENT_HUD_JAR_TESTS.some((re) => re.test(entry))) {
        removeIfExists(path.join(modsDir, entry));
      }
    }
  }

  // Mojang'ın base sürümleri (1.20, 1.21, 1.19) için mod ekosistemi genelde
  // patch sürümünü (1.20.1, 1.21.1, ...) hedefler — base'ten ilk patch'e mod
  // güncellemesi gelir. Anchor sorgusunu expand edersek Modrinth daha güncel ve
  // birbiriyle uyumlu sürümleri döner.
  function expandGameVersion(v) {
    return modrinthGameVersionCandidates(v);
  }

  function expandLoaderModGameVersion(v) {
    return modrinthLoaderModGameVersionCandidates(v);
  }

  function removeIncompatiblePolytoneJars(modsDir, gameVersion) {
    if (polytoneSupportedForGameVersion(gameVersion) || !fs.existsSync(modsDir)) return;
    for (const entry of fs.readdirSync(modsDir)) {
      if (/^polytone.*\.jar$/i.test(entry)) {
        removeIfExists(path.join(modsDir, entry));
      }
    }
  }

  // Modlar arası "latest" sürümler bazen birbiriyle uyumsuz olabilir (örn. Iris
  // 1.6.11 Modrinth manifest'inde Sodium 0.5.7'yi gösterir ama jar içindeki
  // breaks Sodium >=0.5.7'yi çakışmalı sayar). Çözüm katmanları:
  //  - gameVersion'ı patch ile expand et — yeni anchor'lar gelir.
  //  - Anchor mod (Iris/Continuity) önce çek.
  //  - Anchor'ın Modrinth `dependencies` listesindeki spesifik `version_id`'leri
  //    indir; null ise anchor'ın yayın tarihinden önceki en son uyumlu sürümü
  //    al (contemporary heuristic).
  //  - Aynı projenin tekrar indirilmesini engellemek için downloaded set tutulur.
  // skipExisting: diskte aynı boyutta jar varsa yeniden indirme (her açılışta ~50 MB'lık
  // paketi çekmemek için). optionalSlugs: bu slug'lar için uygun sürüm yoksa atla.
  async function downloadModsFromSlugs({ modsDir, gameVersion, slugs, modrinthLoaders, skipExisting = false, optionalSlugs = null }) {
    const loaderFilter = Array.isArray(modrinthLoaders) && modrinthLoaders.length
      ? modrinthLoaders
      : ['fabric'];
    const isMc26 = /^26\./.test(String(gameVersion));
    await fs.promises.mkdir(modsDir, { recursive: true });
    removeIncompatiblePolytoneJars(modsDir, gameVersion);
    const jars = [];
    const downloadedVersionIds = new Set();
    const downloadedProjectIds = new Set();

    async function findContemporaryVersion(projectId, anchorPublishedIso, { strictPatch = false } = {}) {
      const anchorTs = Date.parse(anchorPublishedIso || '') || Date.now();
      const candidates = expandLoaderModGameVersion(gameVersion);
      const pickOpts = { anchorTs, gameVersion, gameVersionCandidates: candidates };
      const strictList = await modrinthClient.listProjectVersions(projectId, {
        loaders: loaderFilter,
        gameVersions: candidates,
      });
      const strictPick = pickNewestModrinthVersion(strictList, { ...pickOpts, strictPatch });
      if (strictPick) return strictPick;

      if (isMc26) return null;

      if (/^\d+\.\d+\.\d+$/.test(String(gameVersion))) {
        return null;
      }

      const looseList = await modrinthClient.listProjectVersions(projectId, {
        loaders: loaderFilter,
      });
      return pickNewestModrinthVersion(looseList, { ...pickOpts, strictPatch: false });
    }

    async function persistVersion(version) {
      if (!version || downloadedVersionIds.has(version.id)) return;
      const file = modrinthClient.primaryFileOf(version);
      if (!file) return;
      downloadedVersionIds.add(version.id);
      if (version.project_id) downloadedProjectIds.add(version.project_id);
      // file.filename Modrinth'ten geliyor; yol bileşeni içerebilir. mrpackInstaller
      // aynı alanda path.basename uyguluyor — burada da modsDir dışına çıkışı engelle.
      const safeName = path.basename(String(file.filename || ''));
      if (!safeName) return;
      const destPath = assertInside(modsDir, safeName);
      let alreadyThere = false;
      if (skipExisting) {
        try {
          alreadyThere = fs.statSync(destPath).size === Number(file.size);
        } catch {
          alreadyThere = false;
        }
      }
      if (!alreadyThere) {
        await httpClient.download(file.url, destPath, modrinthClient.fileIntegrity(file));
      }
      jars.push(safeName);

      for (const dep of version.dependencies || []) {
        if (dep.dependency_type !== 'required') continue;
        if (dep.project_id && downloadedProjectIds.has(dep.project_id)) continue;
        let depVersion = null;
        if (dep.version_id) {
          depVersion = await modrinthClient.versionById(dep.version_id);
          const depOk = isMc26
            ? versionMatchesLoaderModGame(depVersion, gameVersion)
            : versionMatchesGameForFetch(depVersion, gameVersion, { strictPatch: true });
          if (depVersion && !depOk && dep.project_id) {
            const override = await findContemporaryVersion(dep.project_id, version.date_published, {
              strictPatch: true,
            });
            if (override) depVersion = override;
          }
        } else if (dep.project_id) {
          depVersion = await findContemporaryVersion(dep.project_id, version.date_published);
        }
        if (
          depVersion &&
          isMc26 &&
          !versionMatchesLoaderModGame(depVersion, gameVersion)
        ) {
          depVersion = null;
        }
        if (depVersion) await persistVersion(depVersion);
      }
    }

    for (const slug of slugs) {
      let version;
      try {
        const candidates = expandLoaderModGameVersion(gameVersion);
        let versions = await modrinthClient.listProjectVersions(slug, {
          loaders: loaderFilter,
          gameVersions: candidates,
        });
        if (versions.length === 0 && isMc26) {
          versions = await modrinthClient.listProjectVersions(slug, { loaders: loaderFilter });
        }
        version = pickNewestModrinthVersion(versions, {
          gameVersion,
          gameVersionCandidates: candidates,
          strictPatch: usesStrictModrinthPatch(gameVersion) || STRICT_PATCH_MOD_SLUGS.has(slug),
          allowPrerelease: PRERELEASE_MOD_SLUGS.has(slug),
        });
        if (!version) {
          if (OPTIONAL_LOADER_MOD_SLUGS.has(slug) || (optionalSlugs && optionalSlugs.has(slug))) continue;
          throw new LauncherError(
            Codes.MODRINTH_NOT_FOUND,
            `Modrinth: "${slug}" için uygun sürüm bulunamadı.`
          );
        }
      } catch (err) {
        if (OPTIONAL_LOADER_MOD_SLUGS.has(slug) || (optionalSlugs && optionalSlugs.has(slug))) continue;
        if (err && err.code === Codes.MODRINTH_NOT_FOUND) {
          throw new LauncherError(
            Codes.MODRINTH_NOT_FOUND,
            `Bu Minecraft sürümü (${gameVersion}) için "${slug}" modunun ${loaderFilter.join('/')} uyumlu sürümü Modrinth'te yok. ` +
              'Snapshot/henüz yayınlanmamış sürümlerde bu modlar olmaz — stable bir release (örn. 1.21.4, 1.20.1) seçin.'
          );
        }
        throw err;
      }
      if (version.project_id && downloadedProjectIds.has(version.project_id)) continue;
      await persistVersion(version);
    }
    return jars;
  }

  async function downloadShaderPack({ shaderpacksDir, gameVersion, loaders, shaderSlug, onNotice }) {
    const expanded = (function expand(v) {
      const s = String(v);
      if (/^26\./.test(s)) return [s];
      const m = s.match(/^1\.(\d+)$/);
      return m ? [s, `${s}.1`] : [s];
    })(gameVersion);
    const loaderFilter = Array.isArray(loaders) && loaders.length ? loaders : ['iris'];
    const slug = resolveShaderSlug(shaderSlug);

    const queryAttempts = [
      { loaders: loaderFilter, gameVersions: expanded },
      { loaders: loaderFilter },
      { gameVersions: expanded },
      {},
    ];

    let lastErr = null;
    for (const query of queryAttempts) {
      try {
        const file = await modrinthClient.latestPrimaryFile(slug, query);
        const safeName = shaderPackLocalName(slug);
        cleanupStaleShaderPacks(shaderpacksDir, slug);
        await fs.promises.mkdir(shaderpacksDir, { recursive: true });
        await httpClient.download(file.url, path.join(shaderpacksDir, safeName), modrinthClient.fileIntegrity(file));
        if (onNotice) {
          onNotice(`Shader paketi hazır: ${safeName}`);
        }
        return [safeName];
      } catch (err) {
        lastErr = err;
        if (!isModrinthNotFound(err)) break;
      }
    }

    if (slug !== DEFAULT_SHADER_SLUG && isModrinthNotFound(lastErr)) {
      if (onNotice) {
        onNotice(
          `"${slug}" bu Minecraft sürümünde bulunamadı — Complementary Reimagined kullanılıyor.`
        );
      }
      try {
        const fallback = await modrinthClient.latestPrimaryFile(DEFAULT_SHADER_SLUG, {
          loaders: loaderFilter,
          gameVersions: expanded,
        });
        const safeName = shaderPackLocalName(DEFAULT_SHADER_SLUG);
        cleanupStaleShaderPacks(shaderpacksDir, DEFAULT_SHADER_SLUG);
        await fs.promises.mkdir(shaderpacksDir, { recursive: true });
        await httpClient.download(fallback.url, path.join(shaderpacksDir, safeName), modrinthClient.fileIntegrity(fallback));
        return [safeName];
      } catch {
        return [];
      }
    }

    if (lastErr) throw lastErr;
    return [];
  }

  // Iris shader paketi otomatik aktivasyonu: indirilen pack zaten varsa kullanıcının
  // Options → Video → Shader Packs menüsüne girip seçmesi gerekmesin. Iris ilk açılışta
  // boş bir `shaderPack=` yazıyor; mevcut satırı (varsa) güncelle, yoksa ekle.
  function writeShaderPropertiesFile(propsPath, shaderpackFilename) {
    let body = '';
    if (fs.existsSync(propsPath)) {
      body = fs.readFileSync(propsPath, 'utf8');
    } else {
      fs.mkdirSync(path.dirname(propsPath), { recursive: true });
    }
    const lines = body ? body.split(/\r?\n/) : [];
    let touchedPack = false;
    let touchedEnable = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^shaderPack\s*=/.test(lines[i])) {
        lines[i] = `shaderPack=${shaderpackFilename}`;
        touchedPack = true;
      } else if (/^enableShaders\s*=/.test(lines[i])) {
        lines[i] = 'enableShaders=true';
        touchedEnable = true;
      }
    }
    if (!touchedPack) lines.push(`shaderPack=${shaderpackFilename}`);
    if (!touchedEnable) lines.push('enableShaders=true');
    fs.writeFileSync(propsPath, `${lines.join('\n')}\n`, 'utf8');
  }

  function activateShaderPackInIrisConfig({ gameRoot, shaderpackFilename }) {
    if (!shaderpackFilename) return;
    writeShaderPropertiesFile(path.join(gameRoot, 'config', 'iris.properties'), shaderpackFilename);
  }

  // Oculus (Iris'in Forge/NeoForge fork'u) kendi config dosyasını kullanır:
  // `config/oculus.properties`. Format Iris ile aynı.
  function activateShaderPackInOculusConfig({ gameRoot, shaderpackFilename }) {
    if (!shaderpackFilename) return;
    writeShaderPropertiesFile(path.join(gameRoot, 'config', 'oculus.properties'), shaderpackFilename);
  }

  // OptiFine'ın shader config dosyası ayrı: `optionsshaders.txt`. Format ana
  // options.txt'e benzer ama OptiFine bunu shader pack seçimi için okur.
  function deactivateShaderConfig(gameRoot) {
    for (const name of ['iris.properties', 'oculus.properties']) {
      const propsPath = path.join(gameRoot, 'config', name);
      if (!fs.existsSync(propsPath)) continue;
      const lines = fs.readFileSync(propsPath, 'utf8').split(/\r?\n/);
      let touchedEnable = false;
      let touchedPack = false;
      for (let i = 0; i < lines.length; i++) {
        if (/^enableShaders\s*=/.test(lines[i])) {
          lines[i] = 'enableShaders=false';
          touchedEnable = true;
        } else if (/^shaderPack\s*=/.test(lines[i])) {
          lines[i] = 'shaderPack=';
          touchedPack = true;
        }
      }
      if (!touchedEnable) lines.push('enableShaders=false');
      if (!touchedPack) lines.push('shaderPack=');
      fs.writeFileSync(propsPath, `${lines.join('\n')}\n`, 'utf8');
    }
  }

  function activateShaderPackInOptifineConfig({ gameRoot, shaderpackFilename }) {
    if (!shaderpackFilename) return;
    const optionsPath = path.join(gameRoot, 'optionsshaders.txt');
    let body = '';
    if (fs.existsSync(optionsPath)) body = fs.readFileSync(optionsPath, 'utf8');
    const lines = body ? body.split(/\r?\n/) : [];
    let touched = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^shaderPack:/.test(lines[i])) {
        lines[i] = `shaderPack:${shaderpackFilename}`;
        touched = true;
        break;
      }
    }
    if (!touched) lines.push(`shaderPack:${shaderpackFilename}`);
    fs.writeFileSync(optionsPath, lines.join('\n'), 'utf8');
  }

  // Forge / NeoForge için launch öncesi eski shader mod jar'larını temizle.
  // Aynı kategoride iki sürüm (örn. Rubidium + Embeddium ya da Oculus + Iris)
  // duplicate hatası verir — sıfırdan kuruyoruz ki tutarlı kombinasyon olsun.
  //
  // ÖNEMLİ: hem aktif `.jar` hem stash kopyalarını siliyoruz. Aksi halde
  // applyLoaderModsState bir sonraki loader geçişinde eski stash'i restore
  // edip eski Rubidium'u geri getirir ve yeni Embeddium ile çakışır.
  const FORGE_FAMILY_SHADER_PREFIXES = ['oculus', 'rubidium', 'embeddium', 'iris', 'sodium'];
  function cleanupForgeFamilyShaderJars(modsDir) {
    if (!fs.existsSync(modsDir)) return;
    for (const entry of fs.readdirSync(modsDir)) {
      const lower = entry.toLowerCase();
      if (!FORGE_FAMILY_SHADER_PREFIXES.some((p) => lower.startsWith(`${p}-`) || lower.startsWith(`${p}_`))) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(modsDir, entry));
      } catch {
        /* ignore */
      }
    }
  }

  // Forge ailesinde kabartma için yönetilen jar'lar: Continuity (Forge/NeoForge).
  const FORGE_FAMILY_EMBOSSED_PREFIXES = ['continuity'];
  function cleanupForgeFamilyEmbossedJars(modsDir) {
    if (!fs.existsSync(modsDir)) return;
    for (const entry of fs.readdirSync(modsDir)) {
      const lower = entry.toLowerCase();
      if (!FORGE_FAMILY_EMBOSSED_PREFIXES.some((p) => lower.startsWith(`${p}-`) || lower.startsWith(`${p}_`))) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(modsDir, entry));
      } catch {
        /* ignore */
      }
    }
  }

  async function installShadersForExternalLoader({ loader, gameRoot, gameVersion, emit, shaderSlug }) {
    const modsDir = path.join(gameRoot, 'mods');
    const shaderpacksDir = path.join(gameRoot, 'shaderpacks');
    const status = statusEmitter(emit);
    const resolvedSlug = resolveShaderSlug(shaderSlug);

    repairLegacyShaderPack({
      gameRoot,
      shaderpacksDir,
      shaderSlug: resolvedSlug,
      activateFns: [
        activateShaderPackInIrisConfig,
        activateShaderPackInOculusConfig,
      ],
    });

    // Eski shader mod kombinasyonlarını temizle — duplicate riskini önler.
    if (loader === 'forge' || loader === 'neoforge') {
      cleanupForgeFamilyShaderJars(modsDir);
    }

    if (loader === 'forge-optifine') {
      status('Shader paketi indiriliyor (OptiFine için)...');
      const packs = await downloadShaderPack({
        shaderpacksDir,
        gameVersion,
        loaders: ['optifine', 'iris'],
        shaderSlug,
        onNotice: status,
      });
      if (packs[0]) {
        activateShaderPackInOptifineConfig({ gameRoot, shaderpackFilename: packs[0] });
      }
      return { jars: [], shaderpacks: packs };
    }

    // Anchor mod yeterli — Modrinth'in `dependencies` listesi Sodium/Embeddium
    // gibi gerekli bağımlılıkları zaten getiriyor. Ek slug yazarsak bir
    // projenin iki sürümünü (örn. Rubidium + Embeddium) yan yana indirebiliriz
    // ve Forge bunu "duplicate mod" diye reddeder.
    const SLUGS_BY_LOADER = {
      forge: ['oculus'],
      neoforge: ['iris'],
      quilt: ['iris'],
    };
    const slugs = SLUGS_BY_LOADER[loader];
    if (!slugs) {
      throw new Error(`installShadersForExternalLoader: desteklenmeyen loader: ${loader}`);
    }

    status(`Shader modları indiriliyor (${loader})...`);
    const jars = await downloadModsFromSlugs({
      modsDir,
      gameVersion,
      slugs,
      modrinthLoaders: [loader],
    });

    status('Shader paketi indiriliyor...');
    const packs = await downloadShaderPack({
      shaderpacksDir,
      gameVersion,
      loaders: ['iris'], // Oculus de Iris API'sini kullanır, aynı paket
      shaderSlug,
      onNotice: status,
    });
    if (packs[0]) {
      if (loader === 'forge') {
        // Oculus kendi config dosyasını okur (oculus.properties), iris.properties değil.
        activateShaderPackInOculusConfig({ gameRoot, shaderpackFilename: packs[0] });
      } else {
        // NeoForge ve Quilt: gerçek Iris mod'u → iris.properties
        activateShaderPackInIrisConfig({ gameRoot, shaderpackFilename: packs[0] });
      }
    }
    return { jars, shaderpacks: packs };
  }

  function cleanupVoiceChatJars(modsDir) {
    if (!fs.existsSync(modsDir)) return;
    for (const entry of fs.readdirSync(modsDir)) {
      const lower = entry.toLowerCase();
      if (!lower.startsWith('voicechat-') && !lower.startsWith('voicechat_')) continue;
      try {
        fs.unlinkSync(path.join(modsDir, entry));
      } catch {
        /* ignore */
      }
    }
  }

  async function downloadModrinthResourcePack({ slug, localName, resourcepacksDir, gameVersion, label, onNotice }) {
    const candidates = expandResourcePackGameVersions(gameVersion);
    let versions = await modrinthClient.listProjectVersions(slug, { gameVersions: candidates });
    if (!versions.length) {
      versions = (await modrinthClient.listProjectVersions(slug, {}))
        .filter((v) => versionListsGame(v.game_versions, gameVersion));
    }

    const picked = pickNewestModrinthVersion(versions, { gameVersion, gameVersionCandidates: candidates });
    if (!picked) {
      throw new LauncherError(
        Codes.MODRINTH_NOT_FOUND,
        `${label} bu Minecraft sürümü (${gameVersion}) için Modrinth'te bulunamadı.`
      );
    }

    const file = modrinthClient.primaryFileOf(picked);
    if (!file || !file.url) {
      throw new LauncherError(Codes.MODRINTH_NOT_FOUND, `${label} dosyası Modrinth'te bulunamadı.`);
    }

    await fs.promises.mkdir(resourcepacksDir, { recursive: true });
    await httpClient.download(file.url, path.join(resourcepacksDir, localName), modrinthClient.fileIntegrity(file));
    ensureResourcePackCompatibleForGame({ resourcepacksDir, localName, gameVersion });
    const versionLabel = picked.name || picked.version_number || label;
    if (onNotice) onNotice(`${label} ${versionLabel} hazır: ${localName}`);
    return [localName];
  }

  async function downloadGlowingOresResourcePack({ resourcepacksDir, gameVersion, onNotice, useContinuity = true }) {
    const candidates = expandResourcePackGameVersions(gameVersion);
    let versions = await modrinthClient.listProjectVersions(GLOWING_ORES_SLUG, { gameVersions: candidates });
    if (!versions.length) {
      versions = (await modrinthClient.listProjectVersions(GLOWING_ORES_SLUG, {}))
        .filter((v) => versionListsGame(v.game_versions, gameVersion));
    }

    const picked = pickGlowingOresVersion(versions, { gameVersion, wantBorder: !!useContinuity });
    if (!picked) {
      throw new LauncherError(
        Codes.MODRINTH_NOT_FOUND,
        `New Glowing Ores bu Minecraft sürümü (${gameVersion}) için Modrinth'te bulunamadı.`
      );
    }

    const file = modrinthClient.primaryFileOf(picked);
    if (!file || !file.url) {
      throw new LauncherError(Codes.MODRINTH_NOT_FOUND, 'New Glowing Ores dosyası Modrinth\'te bulunamadı.');
    }

    await fs.promises.mkdir(resourcepacksDir, { recursive: true });
    await httpClient.download(file.url, path.join(resourcepacksDir, GLOWING_ORES_PACK_LOCAL_NAME), modrinthClient.fileIntegrity(file));
    ensureResourcePackCompatibleForGame({
      resourcepacksDir,
      localName: GLOWING_ORES_PACK_LOCAL_NAME,
      gameVersion,
    });

    const variant = glowingOresVariantLabel(picked);
    const variantLabel = variant === 'border' ? 'Border (Continuity)' : 'Default (OptiFine/Continuity)';
    if (onNotice) onNotice(`New Glowing Ores ${variantLabel} hazır: ${GLOWING_ORES_PACK_LOCAL_NAME}`);
    return [GLOWING_ORES_PACK_LOCAL_NAME];
  }

  async function downloadFullbrightResourcePack({ resourcepacksDir, gameVersion, onNotice }) {
    const expanded = expandResourcePackGameVersions(gameVersion);
    let versions = await modrinthClient.listProjectVersions(FULLBRIGHT_UB_SLUG, { gameVersions: expanded });
    if (!versions.length) {
      versions = (await modrinthClient.listProjectVersions(FULLBRIGHT_UB_SLUG, {}))
        .filter((v) => versionListsGame(v.game_versions, gameVersion));
    }

    const picked = pickNewestModrinthVersion(versions, { gameVersion });
    if (!picked) {
      throw new LauncherError(
        Codes.MODRINTH_NOT_FOUND,
        `Fullbright UB bu Minecraft sürümü (${gameVersion}) için Modrinth/CurseForge'ta bulunamadı.`
      );
    }

    const file = modrinthClient.primaryFileOf(picked);
    if (!file || !file.url) {
      throw new LauncherError(Codes.MODRINTH_NOT_FOUND, 'Fullbright UB dosyası Modrinth\'te bulunamadı.');
    }

    await fs.promises.mkdir(resourcepacksDir, { recursive: true });
    await httpClient.download(file.url, path.join(resourcepacksDir, FULLBRIGHT_PACK_LOCAL_NAME), modrinthClient.fileIntegrity(file));
    ensureResourcePackCompatibleForGame({
      resourcepacksDir,
      localName: FULLBRIGHT_PACK_LOCAL_NAME,
      gameVersion,
    });

    const label = picked.name || picked.version_number || 'Fullbright UB';
    if (onNotice) onNotice(`Fullbright UB ${label} hazır: ${FULLBRIGHT_PACK_LOCAL_NAME}`);
    return [FULLBRIGHT_PACK_LOCAL_NAME];
  }

  async function downloadBetterLeavesResourcePack({ resourcepacksDir, gameVersion, onNotice }) {
    return downloadModrinthResourcePack({
      slug: BETTER_LEAVES_SLUG,
      localName: BETTER_LEAVES_PACK_LOCAL_NAME,
      resourcepacksDir,
      gameVersion,
      label: "Motschen's Better Leaves",
      onNotice,
    });
  }

  async function downloadRoundTreesResourcePack({ resourcepacksDir, gameVersion, onNotice }) {
    return downloadModrinthResourcePack({
      slug: ROUND_TREES_SLUG,
      localName: ROUND_TREES_PACK_LOCAL_NAME,
      resourcepacksDir,
      gameVersion,
      label: 'Round Trees',
      onNotice,
    });
  }

  async function downloadCrops3dResourcePack({ resourcepacksDir, gameVersion, onNotice }) {
    return downloadModrinthResourcePack({
      slug: CROPS_3D_SLUG,
      localName: CROPS_3D_PACK_LOCAL_NAME,
      resourcepacksDir,
      gameVersion,
      label: '3D crops Revamped',
      onNotice,
    });
  }

  function glowingOresUseContinuityPack({ includeOptifine = false, includeEmbossed = false, presets = null } = {}) {
    if (presets) {
      if (presets.optifine) return false;
      return !!(presets.embossedBlocks || glowingOresNeedsContinuity(presets));
    }
    if (includeOptifine) return false;
    return !!includeEmbossed;
  }

  async function installFullbrightForExternalLoader({
    loader,
    gameRoot,
    gameVersion,
    emit,
    includeShader = false,
    includeOptifine = false,
  }) {
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);
    status('Fullbright UB kaynak paketi indiriliyor...');
    const resourcepacks = await downloadFullbrightResourcePack({
      resourcepacksDir,
      gameVersion,
      onNotice: status,
    });
    if (resourcepacks[0]) {
      ensureResourcePackCompatibleForGame({ resourcepacksDir, localName: resourcepacks[0], gameVersion });
      ensureFileResourcePackInOptions(gameRoot, resourcepacks[0]);
    }

    if (includeShader && !includeOptifine && (loader === 'fabric' || loader === 'quilt') && polytoneSupportedForGameVersion(gameVersion)) {
      status('Fullbright + Shader için PolyTone indiriliyor...');
      try {
        await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: [POLYTONE_SLUG],
          modrinthLoaders: [loader],
        });
      } catch {
        status('PolyTone bulunamadı — Fullbright Sodium/Iris ile çalışmayabilir.');
      }
    }
    return { resourcepacks };
  }

  async function installRoundTreesForExternalLoader({ gameRoot, gameVersion, emit }) {
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const status = statusEmitter(emit);
    status('Round Trees kaynak paketi indiriliyor...');
    const resourcepacks = await downloadRoundTreesResourcePack({
      resourcepacksDir,
      gameVersion,
      onNotice: status,
    });
    return { resourcepacks };
  }

  async function installCrops3dForExternalLoader({ gameRoot, gameVersion, emit }) {
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const status = statusEmitter(emit);
    status('3D crops Revamped kaynak paketi indiriliyor...');
    const resourcepacks = await downloadCrops3dResourcePack({
      resourcepacksDir,
      gameVersion,
      onNotice: status,
    });
    return { resourcepacks };
  }

  async function installBetterLeavesForExternalLoader({
    loader,
    gameRoot,
    gameVersion,
    emit,
    includeShader = false,
    includeEmbossed = false,
    includeOptifine = false,
  }) {
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);
    status("Motschen's Better Leaves kaynak paketi indiriliyor...");
    const resourcepacks = await downloadBetterLeavesResourcePack({
      resourcepacksDir,
      gameVersion,
      onNotice: status,
    });
    if (resourcepacks[0]) {
      ensureResourcePackCompatibleForGame({ resourcepacksDir, localName: resourcepacks[0], gameVersion });
      ensureFileResourcePackInOptions(gameRoot, resourcepacks[0]);
    }

    const modLoader = loader === 'forge-optifine' ? 'forge' : loader;
    if (!includeOptifine && ['fabric', 'quilt', 'forge', 'neoforge'].includes(modLoader)) {
      status('Better Leaves için Cull Leaves indiriliyor (Sodium/Embeddium bağımlılıkları otomatik)...');
      try {
        await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: [CULL_LEAVES_SLUG],
          modrinthLoaders: [modLoader],
        });
      } catch {
        status('Cull Leaves bulunamadı — OptiFine Smart Leaves veya Fabric yükleyici deneyin.');
      }
    } else if (loader === 'vanilla') {
      status(
        "Better Leaves: Vanilla'da tam etki için Fabric + Cull Leaves veya Forge/OptiFine + Smart Leaves kullanın."
      );
    }
    return { resourcepacks };
  }

  async function installGlowingOresForExternalLoader({
    loader,
    gameRoot,
    gameVersion,
    emit,
    includeOptifine = false,
    includeEmbossed = false,
  }) {
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);
    const modLoader = loader === 'forge-optifine' ? 'forge' : loader;
    const willInstallContinuity =
      !includeOptifine && !includeEmbossed && ['fabric', 'quilt', 'forge'].includes(modLoader);
    const useContinuityPack = includeEmbossed || willInstallContinuity;

    status('New Glowing Ores kaynak paketi indiriliyor...');
    const resourcepacks = await downloadGlowingOresResourcePack({
      resourcepacksDir,
      gameVersion,
      onNotice: status,
      useContinuity: useContinuityPack,
    });
    if (resourcepacks[0]) {
      ensureResourcePackCompatibleForGame({ resourcepacksDir, localName: resourcepacks[0], gameVersion });
      ensureFileResourcePackInOptions(gameRoot, resourcepacks[0]);
    }

    if (!includeOptifine && !includeEmbossed && modLoader === 'neoforge') {
      status('Glowing Ores: NeoForge\'da Continuity + Connector gerekir — maden parıltısı görünmeyebilir.');
    } else if (willInstallContinuity) {
      status('Glowing Ores için Continuity indiriliyor...');
      try {
        await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: [CONTINUITY_SLUG],
          modrinthLoaders: [modLoader],
        });
        ensureContinuityResourcePacks(gameRoot);
      } catch {
        status('Continuity bulunamadı — OptiFine Emissive Textures veya Kabartmalı bloklar (Continuity) gerekir.');
      }
    } else if (includeOptifine) {
      status('Glowing Ores (Default): OptiFine\'da Video Ayarları → Kalite → Emissive Textures açın.');
    } else if (loader === 'vanilla') {
      status('Glowing Ores (Default): Vanilla\'da parıltı için Fabric+Continuity veya Forge+OptiFine kullanın.');
    }
    return { resourcepacks };
  }

  async function installVoiceChatForExternalLoader({ loader, gameRoot, gameVersion, emit }) {
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);
    cleanupVoiceChatJars(modsDir);
    status(`Simple Voice Chat indiriliyor (${loader})...`);
    const jars = await downloadModsFromSlugs({
      modsDir,
      gameVersion,
      slugs: [VOICE_CHAT_SLUG],
      modrinthLoaders: [loader],
    });
    return { jars };
  }

  function readManagedCreateJars(modsDir) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(modsDir, CREATE_MARKER_FILE), 'utf8'));
      return Array.isArray(raw && raw.jars)
        ? raw.jars.map((j) => path.basename(String(j || ''))).filter(Boolean)
        : [];
    } catch {
      return [];
    }
  }

  // Launcher'ın kurduğu Create jar'larını (loader geçişinde stash'lenmiş kopyaları
  // dahil) siler. `keep` listesindeki adların etkin kopyası korunur.
  function removeManagedCreateJars(gameRoot, { keep = [] } = {}) {
    const modsDir = path.join(gameRoot, 'mods');
    const managed = readManagedCreateJars(modsDir);
    if (managed.length === 0) return;
    for (const jar of managed) {
      if (!keep.includes(jar)) removeIfExists(path.join(modsDir, jar));
      for (const suffix of STASH_SUFFIXES) removeIfExists(path.join(modsDir, jar + suffix));
    }
    if (keep.length === 0) removeIfExists(path.join(modsDir, CREATE_MARKER_FILE));
  }

  function readCreateMarker(modsDir) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(modsDir, CREATE_MARKER_FILE), 'utf8'));
      return { tuned: raw.tuned === 2, flywheelTuned: raw.flywheelTuned === 2 };
    } catch {
      return { tuned: false, flywheelTuned: false };
    }
  }

  // Flywheel: compute-shader tabanlı "indirect" backend ve SMOOTH ışık, entegre GPU'da
  // pahalı. Dosya ilk oyun açılışında oluşur; yoksa sonraki açılışta denenir.
  function tuneFlywheelConfig(gameRoot) {
    const cfgPath = path.join(gameRoot, FLYWHEEL_CONFIG_REL);
    let text;
    try {
      text = fs.readFileSync(cfgPath, 'utf8');
    } catch {
      return null;
    }
    const next = text
      .replace(/^(\s*backend\s*=\s*)"(?:DEFAULT|INSTANCING)"/m, '$1"flywheel:instancing"')
      .replace(/^(\s*lightSmoothness\s*=\s*)"SMOOTH"/m, '$1"FLAT"');
    if (next !== text) fs.writeFileSync(cfgPath, next, 'utf8');
    return next !== text;
  }

  // Her açılışta: render/simülasyon mesafesi üst sınırı aşıyorsa düşürür (altındakilere dokunmaz).
  function capCreateDistances(gameRoot) {
    const optionsPath = path.join(gameRoot, 'options.txt');
    let text;
    try {
      text = fs.readFileSync(optionsPath, 'utf8');
    } catch {
      return false;
    }
    let changed = false;
    const lines = text.split(NEWLINE_RE).map((line) => {
      const key = line.startsWith('simulationDistance:')
        ? 'simulationDistance'
        : line.startsWith('renderDistance:')
          ? 'renderDistance'
          : null;
      if (!key) return line;
      const max = key === 'simulationDistance' ? CREATE_SIMULATION_DISTANCE_MAX : CREATE_RENDER_DISTANCE_MAX;
      const cur = Number(line.slice(key.length + 1));
      if (!Number.isFinite(cur) || cur <= max) return line;
      changed = true;
      return key + ':' + max;
    });
    if (changed) fs.writeFileSync(optionsPath, lines.join('\n'), 'utf8');
    return changed;
  }

  // options.txt'te üst sınırı aşan değerleri düşürür; sınırın altındakilere dokunmaz.
  function capCreateVideoOptions(gameRoot) {
    const optionsPath = path.join(gameRoot, 'options.txt');
    let text;
    try {
      text = fs.readFileSync(optionsPath, 'utf8');
    } catch {
      return false;
    }
    let changed = false;
    const lines = text.split(NEWLINE_RE).map((line) => {
      const i = line.indexOf(':');
      if (i < 0) return line;
      const cap = CREATE_VIDEO_CAPS[line.slice(0, i)];
      const cur = Number(line.slice(i + 1));
      if (cap === undefined || !Number.isFinite(cur) || cur <= cap) return line;
      changed = true;
      return line.slice(0, i + 1) + cap;
    });
    for (let n = 0; n < lines.length; n += 1) {
      const i = lines[n].indexOf(':');
      if (i < 0) continue;
      const want = CREATE_VIDEO_FORCE[lines[n].slice(0, i)];
      if (want !== undefined && lines[n].slice(i + 1) !== want) {
        lines[n] = lines[n].slice(0, i + 1) + want;
        changed = true;
      }
    }
    if (changed) fs.writeFileSync(optionsPath, lines.join('\n'), 'utf8');
    return changed;
  }

  // Hazır paketlerin video ayarı: render mesafesi 12'ye ayarlanır, ağır ayarlar sınırlanır.
  // Paket başına bir kez uygulanır; paket kapatılınca işaret silinir, yeniden seçilince tekrar uygulanır.
  function syncFpsBoostVideoOptions({ gameRoot, modsDir, enabled, unlimited, status }) {
    const markerPath = path.join(modsDir, FPS_BOOST_MARKER_FILE);
    const optionsPath = path.join(gameRoot, 'options.txt');
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    } catch {
      /* işaret yok ya da bozuk */
    }
    let text = '';
    try {
      text = fs.readFileSync(optionsPath, 'utf8');
    } catch {
      /* ilk kurulum: options.txt henüz yok */
    }
    if (!enabled) {
      if (!marker) return;
      // Yalnızca paketin yazdığı değer hâlâ duruyorsa geri al; kullanıcı oyun içinden değiştirdiyse dokunma.
      const prev = (marker && marker.prev) || {};
      const written = FPS_BOOST_FORCED_OPTIONS[marker.mode] || FPS_BOOST_FORCED_OPTIONS.unlimited;
      const restored = text.split(NEWLINE_RE).map((line) => {
        const i = line.indexOf(':');
        const key = i < 0 ? '' : line.slice(0, i);
        const back = prev[key] !== undefined ? prev[key] : FPS_BOOST_RESTORE_DEFAULTS[key];
        if (back === undefined || line.slice(i + 1) !== String(written[key])) return line;
        return key + ':' + back;
      }).join('\n');
      if (restored !== text) fs.writeFileSync(optionsPath, restored, 'utf8');
      removeIfExists(markerPath);
      return;
    }
    const mode = unlimited ? 'unlimited' : 'capped';
    if (marker && marker.tuned === FPS_BOOST_TUNE_VERSION && marker.mode === mode) return;

    // "Önceki değer" yalnızca paket ilk uygulandığında dosyadan okunur; paketler arası geçişte
    // dosyadaki değer öteki paketin yazdığıdır, eski işaretteki korunur.
    const forced = FPS_BOOST_FORCED_OPTIONS[mode];
    const prev = { ...((marker && marker.prev) || {}) };
    const seen = new Set();
    const lines = text.split(NEWLINE_RE).map((line) => {
      const i = line.indexOf(':');
      if (i < 0) return line;
      const key = line.slice(0, i);
      if (forced[key] !== undefined) {
        seen.add(key);
        if (!marker && key !== 'renderDistance') prev[key] = line.slice(i + 1);
        return key + ':' + forced[key];
      }
      if (CREATE_VIDEO_FORCE[key] !== undefined) return key + ':' + CREATE_VIDEO_FORCE[key];
      const cap = CREATE_VIDEO_CAPS[key];
      const cur = Number(line.slice(i + 1));
      if (cap === undefined || !Number.isFinite(cur) || cur <= cap) return line;
      return key + ':' + cap;
    });
    let next = lines.join('\n');
    const missing = Object.keys(forced).filter((key) => !seen.has(key));
    if (missing.length > 0) {
      next = next.replace(/\n+$/, '');
      next = (next ? next + '\n' : '') + missing.map((key) => key + ':' + forced[key]).join('\n') + '\n';
    }
    if (next !== text) fs.writeFileSync(optionsPath, next, 'utf8');
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ tuned: FPS_BOOST_TUNE_VERSION, mode, prev }), 'utf8');
    status('Paket: render mesafesi ' + FPS_BOOST_RENDER_DISTANCE + ' chunk yapıldı, ' + (unlimited ? 'FPS sınırı kaldırıldı' : 'FPS sınırı 120 yapıldı') + ', ağır video ayarları düşürüldü (oyun içinden değiştirilebilir).');
  }

  function releaseFpsBoostVideoOptions(gameRoot) {
    syncFpsBoostVideoOptions({ gameRoot, modsDir: path.join(gameRoot, 'mods'), enabled: false });
  }

  // Tek oyunculu: Create paketi (CREATE_PACK, sabit sürümler) + launcher'la gelen eklentiler.
  // Arayüz bu seçeneği NeoForge 1.21.1'e sabitler. Diskte doğru hash'le duran jar'lar yeniden
  // indirilmez; Modrinth'e ulaşılamazsa kurulu jar'larla devam edilir (çevrimdışı açılış).
  //
  // `serverPack`: Klima SMP paketi — Create ve eklentileri sunucuyla aynı
  // sabit sürümden kurulur (NeoForge kayıt eşleşmesi), yalnızca FPS modları güncel çekilir.
  async function installCreateForExternalLoader({ loader, gameRoot, gameVersion, emit, serverPack = false, disabledAddons = [] }) {
    // Kullanıcının kapattığı eklentiler (yalnız bilinen slug'lar; Klima SMP paketinde yok sayılır).
    const disabled = new Set(
      serverPack ? [] : (disabledAddons || []).filter((s) => CREATE_TOGGLEABLE_ADDON_SLUGS.includes(s))
    );
    const packMods = serverPack ? [] : resolveCreatePackMods(disabled);
    const bundledAddons = CREATE_BUNDLED_ADDONS.filter((a) => !disabled.has(a.slug));
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);
    const previous = readManagedCreateJars(modsDir);
    // Sunucu paketinde çevrimdışı yedek yalnızca sabit jar'lar zaten kuruluysa kullanılır:
    // normal Create paketinin eklentileriyle sunucuya bağlanılamaz.
    const previousOnDisk =
      previous.length > 0 &&
      previous.every((j) => fs.existsSync(path.join(modsDir, j))) &&
      (!serverPack || MARSANA_SERVER_PINNED_MODS.every((m) => previous.includes(m.file)));

    status(serverPack ? 'Klima SMP paketi hazırlanıyor...' : 'Create ve eklentileri hazırlanıyor...');
    let jars;
    try {
      if (serverPack) {
        const pinned = await downloadPinnedMods(modsDir, MARSANA_SERVER_PINNED_MODS);
        const perf = await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: [...CREATE_PERF_SLUGS],
          modrinthLoaders: [loader],
          skipExisting: true,
          optionalSlugs: new Set(CREATE_PERF_SLUGS),
        });
        jars = [...pinned, ...perf.filter((j) => !pinned.includes(j))];
      } else {
        jars = await downloadCreatePackMods(modsDir, packMods, status);
        // Launcher'la gelen eklentiler; taban Create kurulduysa eklenir, jar eksikse atlanır.
        if (jars.length > 0) {
          for (const addon of bundledAddons) {
            try {
              const [jar] = await downloadPinnedMods(modsDir, [addon]);
              if (!jars.includes(jar)) jars.push(jar);
            } catch (err) {
              status('Create: ' + addon.file + ' atlandı (' + err.message + ').');
            }
          }
        }
      }
    } catch (err) {
      if (previousOnDisk) {
        status("Create: Modrinth'e ulaşılamadı — kurulu sürümlerle devam ediliyor.");
        return { jars: previous };
      }
      throw err;
    }

    if (jars.length === 0) {
      throw new LauncherError(
        Codes.MODRINTH_NOT_FOUND,
        `Create modunun ${loader} ${gameVersion} uyumlu sürümü Modrinth'te bulunamadı.`
      );
    }
    if (capCreateDistances(gameRoot)) {
      status('Create: render mesafesi en fazla ' + CREATE_RENDER_DISTANCE_MAX + ', simülasyon mesafesi en fazla ' + CREATE_SIMULATION_DISTANCE_MAX + ' (takılmayı önler).');
    }
    const marker = readCreateMarker(modsDir);
    let tuned = marker.tuned;
    let flywheelTuned = marker.flywheelTuned;
    if (!flywheelTuned) {
      const r = tuneFlywheelConfig(gameRoot);
      if (r !== null) {
        flywheelTuned = true;
        if (r) status('Create: Flywheel hafif moda alındı (entegre ekran kartı için).');
      }
    }
    if (!tuned) {
      if (capCreateVideoOptions(gameRoot)) {
        status('Create: render mesafesi ve benzeri ağır video ayarları FPS için düşürüldü (oyun içinden değiştirilebilir).');
      }
      tuned = true;
    }
    // Listeden çıkan / güncellenen eski jar'ları sil, marker'ı tüm yeni jar'larla yaz.
    removeManagedCreateJars(gameRoot, { keep: jars });
    fs.writeFileSync(
      path.join(modsDir, CREATE_MARKER_FILE),
      JSON.stringify({ jars, tuned: tuned ? 2 : 0, flywheelTuned: flywheelTuned ? 2 : 0 }, null, 2),
      'utf8'
    );
    return { jars };
  }

  function sha512OfFile(filePath) {
    try {
      return crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('hex');
    } catch {
      return '';
    }
  }

  // Create paketinin jar'ları: eksik/değişmiş olanlar birkaç paralel bağlantıyla indirilir.
  async function downloadCreatePackMods(modsDir, mods, status) {
    await fs.promises.mkdir(modsDir, { recursive: true });
    const missing = mods.filter((m) => sha512OfFile(assertInside(modsDir, path.basename(m.file))) !== m.sha512);
    if (missing.length > 0) {
      const mb = Math.round(missing.reduce((s, m) => s + (m.size || 0), 0) / 1e6);
      status(`Create paketi: ${missing.length} mod indiriliyor (~${mb} MB)...`);
    }
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < missing.length) {
        const mod = missing[next++];
        await downloadPinnedMods(modsDir, [mod]);
        done++;
        if (done % 10 === 0 && done < missing.length) status(`Create paketi: ${done}/${missing.length} mod indirildi...`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CREATE_DOWNLOAD_CONCURRENCY, missing.length) }, worker));
    return mods.map((m) => path.basename(m.file));
  }

  // Sabit sürümlü jar'ları indirir; diskte aynı hash'le duranlar yeniden indirilmez.
  async function downloadPinnedMods(modsDir, mods) {
    await fs.promises.mkdir(modsDir, { recursive: true });
    const jars = [];
    for (const mod of mods) {
      const safeName = path.basename(String(mod.file || ''));
      const destPath = assertInside(modsDir, safeName);
      if (sha512OfFile(destPath) !== mod.sha512) {
        if (mod.bundled) {
          // Modrinth'te olmayan (ör. incelemede) mod: launcher'la gelen jar kopyalanır.
          const src = repoRoot ? path.join(repoRoot, 'bundled-mods', mod.bundled) : null;
          if (!src || sha512OfFile(src) !== mod.sha512) {
            throw new LauncherError(
              Codes.MODRINTH_NOT_FOUND,
              `Klima SMP modu launcher içinde bulunamadı: ${safeName}`
            );
          }
          await fs.promises.copyFile(src, destPath);
        } else {
          await httpClient.download(mod.url, destPath, { sha512: mod.sha512 });
        }
      }
      jars.push(safeName);
    }
    return jars;
  }

  // Forge ailesi loader'lar için kabartmalı blok (CTM) modunu yükle.
  //   'forge'           → Continuity Forge (sadece 1.20.1; Modrinth'te tek sürüm)
  //   'neoforge'        → Continuity NeoForge (sadece 1.21.1; tek sürüm)
  //   'forge-optifine'  → no-op (OptiFine kendi içinde CTM destekler)
  async function installEmbossedForExternalLoader({ loader, gameRoot, gameVersion, emit }) {
    const modsDir = path.join(gameRoot, 'mods');
    const status = statusEmitter(emit);

    if (loader === 'forge-optifine') {
      status('Kabartma: OptiFine kendi içinde bağlı doku desteği sağlıyor — ek mod indirilmedi.');
      return { jars: [] };
    }
    if (loader === 'neoforge') {
      // NeoForge'da Continuity native değil — sadece Sinytra Connector ile
      // çalışan Fabric jar'ı ve bu kombinasyon NeoForge 21.1.x ile
      // ClassCastException (ModFileParser$MixinConfig) atıyor. Indirmeyi
      // atla, kullanıcıyı bilgilendir.
      status('Kabartma: NeoForge bu sürümde Continuity\'yi native desteklemiyor — atlandı.');
      return { jars: [] };
    }
    if (loader !== 'forge') {
      throw new Error(`installEmbossedForExternalLoader: desteklenmeyen loader: ${loader}`);
    }

    cleanupForgeFamilyEmbossedJars(modsDir);

    status(`Kabartma (Continuity ${loader}) indiriliyor...`);
    const jars = await downloadModsFromSlugs({
      modsDir,
      gameVersion,
      slugs: ['continuity'],
      modrinthLoaders: [loader],
    });

    // options.txt'e Continuity resource pack'lerini ekle — Continuity 3.0+ kendi
    // built-in resource pack'lerini sunar ama Minecraft options'ta listelenmek
    // zorundadır, aksi takdirde CTM görünmez.
    ensureContinuityResourcePacks(gameRoot);

    return { jars };
  }

  async function ensure({ gameRoot, gameVersion, emit, modPresets, shaderSlug, fabricChannel = 'stable', playMode }) {
    const presets = normalizePresets(modPresets);
    if (!presets.shaderFps && !presets.embossedBlocks && !presets.optifine && !presets.voiceChat && !presets.fullbrightUb && !presets.betterLeaves && !presets.glowingOres && !presets.roundTrees && !presets.crops3d && !presets.schematicFarm && !presets.clientHudPack && !presets.marsanaClientMenu && !presets.sodium && !presets.sodiumExtra && !presets.userMods) {
      throw new Error('shaderStackService.ensure: en az bir mod önayarı gerekli');
    }

    const loaderPrefix = fabricChannel === 'beta' ? 'marsana-fabric-beta' : 'marsana';
    const wantsShader = presets.shaderFps && !presets.optifine;
    const resolvedShaderSlug = wantsShader ? resolveShaderSlug(shaderSlug) : DEFAULT_SHADER_SLUG;
    const status = statusEmitter(emit);
    const customId = customIdFor(gameVersion, presets, resolvedShaderSlug, { loaderPrefix });
    const versionDir = path.join(gameRoot, 'versions', customId);
    const modsDir = path.join(gameRoot, 'mods');
    modIsolationService.enforceModIsolation(modsDir, presets, playMode);
    if (!presets.schematicFarm) {
      schematicFarmModService.removeSchematicFarmJars(modsDir);
    }
    const shaderpacksDir = path.join(gameRoot, 'shaderpacks');
    const resourcepacksDir = path.join(gameRoot, 'resourcepacks');
    const versionJsonPath = path.join(versionDir, `${customId}.json`);
    const readyPath = path.join(versionDir, READY_FILE);

    hudDepsService.recoverFabricModsFromMisstash(modsDir, gameVersion);
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);

    if (wantsShader) {
      repairLegacyShaderPack({
        gameRoot,
        shaderpacksDir,
        shaderSlug: resolvedShaderSlug,
        activateFns: [activateShaderPackInIrisConfig],
      });
    } else {
      deactivateShaderConfig(gameRoot);
    }
    syncFpsBoostVideoOptions({ gameRoot, modsDir, enabled: presets.fpsBoost, unlimited: presets.fpsUnlimited, status });

    const cached = cachedReady({
      versionDir,
      modsDir,
      shaderpacksDir,
      resourcepacksDir,
      gameVersion,
      versionJsonPath,
      readyPath,
      modPresets: presets,
      shaderSlug: resolvedShaderSlug,
    });
    if (cached) {
      modIsolationService.enforceModIsolation(modsDir, presets, playMode);
      if (presets.shaderFps && !presets.optifine && cached.shaderpacks[0]) {
        activateShaderPackInIrisConfig({ gameRoot, shaderpackFilename: cached.shaderpacks[0] });
      }
      applyModResourcePackPresets({ gameRoot, gameVersion, presets, resourcepacksDir });
      let bundle = readBundle(modsDir);
      let cacheJars = bundle && bundle.jars;
      cacheJars = await ensureShaderCoreMods({
        modsDir,
        gameVersion,
        presets,
        status,
        jars: cacheJars,
      });
      cacheJars = refreshManagedJarEntries(cacheJars, modsDir, gameVersion);
      if (
        presets.clientHudPack ||
        hudDepsService.fabricHudRuntimeDepsNeeded(modsDir, { clientHudPack: !!presets.clientHudPack })
      ) {
        cacheJars = await ensureHudRuntimeDepsAsync({
          modsDir,
          gameVersion,
          status,
          jars: cacheJars,
          presets,
        });
      }
      if (bundle && cacheJars) {
        writeBundle(modsDir, { ...bundle, jars: cacheJars, updatedAt: Date.now() });
      }
      if (presets.optifine) {
        cacheJars = await finalizeOptifineModState({
          modsDir,
          gameVersion,
          status,
          jars: cacheJars,
          presets,
        });
        bundle = readBundle(modsDir);
        if (bundle && cacheJars) {
          writeBundle(modsDir, { ...bundle, jars: cacheJars, updatedAt: Date.now() });
        }
      }
      if (presets.marsanaClientMenu && repoRoot) {
        const menuJar = marsanaClientModService.installBundledMod({
          repoRoot,
          modsDir,
          gameVersion,
          onNotice: status,
        });
        if (menuJar) {
          bundle = readBundle(modsDir);
          if (bundle) {
            cacheJars = [...new Set([...(cacheJars || []), menuJar])];
            writeBundle(modsDir, { ...bundle, jars: cacheJars, updatedAt: Date.now() });
          }
        }
        marsanaClientModService.seedHudFeatureDefaults(gameRoot);
        const cfg = marsanaClientModService.readConfig(gameRoot);
        marsanaClientModService.applyModToggleStates(modsDir, cfg);
      } else if (presets.marsanaClientMenu) {
        const cfg = marsanaClientModService.readConfig(gameRoot);
        marsanaClientModService.applyModToggleStates(modsDir, cfg);
      }
      if (presets.schematicFarm && repoRoot) {
        const schematicJar = schematicFarmModService.installBundledMod({
          repoRoot,
          modsDir,
          gameVersion,
          onNotice: status,
        });
        if (schematicJar) {
          bundle = readBundle(modsDir);
          if (bundle) {
            cacheJars = [...new Set([...(cacheJars || []), schematicJar])];
            writeBundle(modsDir, { ...bundle, jars: cacheJars, updatedAt: Date.now() });
          }
        }
      }
      status(`Mod profili (önbellek): ${resolvedShaderSlug} shader hazır, başlatılıyor...`);
      await installFabricProfile({
        gameVersion,
        customId,
        versionDir,
        versionJsonPath,
        fabricChannel,
      });
      modIsolationService.enforceModIsolation(modsDir, presets, playMode);
      return { customId: cached.customId, assetIndexId: cached.assetIndexId };
    }

    status(`Mod profili: Fabric yükleyici eşleştiriliyor (${gameVersion})...`);
    const { merged, loaderVersion } = await installFabricProfile({
      gameVersion,
      customId,
      versionDir,
      versionJsonPath,
      fabricChannel,
    });
    await ensureAssetIndexFile({ gameRoot, assetIndex: merged.assetIndex });

    status('Mod profili: seçilen modlar indiriliyor...');
    cleanupPreviousBundle({ modsDir, shaderpacksDir, resourcepacksDir });
    removeIncompatiblePolytoneJars(modsDir, gameVersion);
    removeRetiredClientHudJars(modsDir);

    let optifineMeta = null;
    if (presets.optifine) {
      optifineMeta = await mrpackInstaller.installFromProject({
        projectSlug: OPTIFINE_PROJECT,
        gameVersion,
        gameRoot,
        emit,
      });
    }

    const slugs = modrinthSlugsForPresets(presets, gameVersion);
    if (presets.clientHudPack) {
      status('Client HUD paketi: minimap ve client modlari indiriliyor (uyumlu olanlar)...');
    }
    let jars = slugs.length ? await downloadModsFromSlugs({ modsDir, gameVersion, slugs }) : [];
    if (
      presets.clientHudPack ||
      hudDepsService.fabricHudRuntimeDepsNeeded(modsDir, { clientHudPack: !!presets.clientHudPack })
    ) {
      jars = await ensureHudRuntimeDepsAsync({ modsDir, gameVersion, status, jars, presets });
    }
    let fpsBoostJars = [];
    if (presets.fpsBoost) {
      status('Paket: FPS optimizasyon modları indiriliyor (uyumlu olanlar)...');
      try {
        fpsBoostJars = await downloadModsFromSlugs({
          modsDir,
          gameVersion,
          slugs: FPS_BOOST_SLUGS,
          optionalSlugs: new Set(FPS_BOOST_SLUGS),
        });
      } catch {
        status('Paket: bazı FPS modları indirilemedi — kalan modlarla devam ediliyor.');
      }
    }
    modCompatibilityService.purgeIncompatibleModJars(modsDir, gameVersion);
    jars = await ensureShaderCoreMods({ modsDir, gameVersion, presets, status, jars });
    // Uyumsuz çıkıp temizlenen FPS modu bundle'a yazılmamalı; yoksa önbellek her açılışta geçersiz olur.
    for (const name of fpsBoostJars) {
      if (!jars.includes(name) && fs.existsSync(path.join(modsDir, name))) jars.push(name);
    }
    if (optifineMeta && Array.isArray(optifineMeta.jarNames)) {
      const seen = new Set(jars);
      for (const name of optifineMeta.jarNames) {
        if (!seen.has(name)) {
          seen.add(name);
          jars.push(name);
        }
      }
    }
    if (presets.optifine && presets.embossedBlocks) {
      const enabled = enableOptifineEmbossedMods(modsDir);
      const seen = new Set(jars);
      for (const name of enabled) {
        if (!seen.has(name)) {
          seen.add(name);
          jars.push(name);
        }
      }
    }
    if (optifineMeta || presets.optifine) {
      status('OptiFine paketi sonrasi mod surumleri esitleniyor...');
      jars = await ensureShaderCoreMods({ modsDir, gameVersion, presets, status, jars });
      jars = await finalizeOptifineModState({
        modsDir,
        gameVersion,
        status,
        jars,
        presets,
      });
    }

    if (presets.marsanaClientMenu && repoRoot) {
      const menuJar = marsanaClientModService.installBundledMod({
        repoRoot,
        modsDir,
        gameVersion,
        onNotice: status,
      });
      if (menuJar && !jars.includes(menuJar)) {
        jars.push(menuJar);
      }
      marsanaClientModService.seedHudFeatureDefaults(gameRoot);
      const cfg = marsanaClientModService.readConfig(gameRoot);
      marsanaClientModService.applyModToggleStates(modsDir, cfg);
    }

    if (presets.schematicFarm && repoRoot) {
      status('Sematik Farm modu kuruluyor...');
      const schematicJar = schematicFarmModService.installBundledMod({
        repoRoot,
        modsDir,
        gameVersion,
        onNotice: status,
      });
      if (schematicJar && !jars.includes(schematicJar)) {
        jars.push(schematicJar);
      }
    }

    let resourcepacks = [];
    if (presets.fullbrightUb) {
      status('Mod profili: Fullbright UB kaynak paketi indiriliyor...');
      resourcepacks.push(...(await downloadFullbrightResourcePack({
        resourcepacksDir,
        gameVersion,
        onNotice: status,
      })));
    }
    if (presets.betterLeaves) {
      status("Mod profili: Motschen's Better Leaves kaynak paketi indiriliyor...");
      resourcepacks.push(...(await downloadBetterLeavesResourcePack({
        resourcepacksDir,
        gameVersion,
        onNotice: status,
      })));
    }
    if (presets.glowingOres) {
      status('Mod profili: New Glowing Ores kaynak paketi indiriliyor...');
      resourcepacks.push(...(await downloadGlowingOresResourcePack({
        resourcepacksDir,
        gameVersion,
        onNotice: status,
        useContinuity: glowingOresUseContinuityPack({ presets }),
      })));
    }
    if (presets.crops3d) {
      status('Mod profili: 3D crops Revamped kaynak paketi indiriliyor...');
      resourcepacks.push(...(await downloadCrops3dResourcePack({
        resourcepacksDir,
        gameVersion,
        onNotice: status,
      })));
    }
    if (presets.roundTrees) {
      status('Mod profili: Round Trees kaynak paketi indiriliyor...');
      resourcepacks.push(...(await downloadRoundTreesResourcePack({
        resourcepacksDir,
        gameVersion,
        onNotice: status,
      })));
    }

    applyModResourcePackPresets({ gameRoot, gameVersion, presets, resourcepacksDir });

    let shaderpacks = [];
    if (presets.shaderFps && !presets.optifine) {
      status(`Mod profili: shader paketi indiriliyor (${resolvedShaderSlug})...`);
      shaderpacks = await downloadShaderPack({
        shaderpacksDir,
        gameVersion,
        shaderSlug: resolvedShaderSlug,
        onNotice: status,
      });
      if (shaderpacks[0]) {
        activateShaderPackInIrisConfig({ gameRoot, shaderpackFilename: shaderpacks[0] });
      }
    }

    const assetIndexId = merged.assetIndex?.id || gameVersion;

    fs.writeFileSync(
      readyPath,
      JSON.stringify(
        { gameVersion, customId, assetIndexId, loader: loaderVersion, readyAt: Date.now(), presets, shaderSlug: resolvedShaderSlug },
        null,
        2
      ),
      'utf8'
    );
    writeBundle(modsDir, {
      bundleVersion: SHADER_BUNDLE_VERSION,
      gameVersion,
      loader: loaderVersion,
      jars,
      shaderpacks,
      resourcepacks,
      assetIndexId,
      presets,
      optifineMeta,
      shaderSlug: resolvedShaderSlug,
      updatedAt: Date.now(),
    });

    if (presets.optifine) {
      const packLabel = optifineMeta && optifineMeta.packName ? optifineMeta.packName : 'OptiFine for Fabric';
      const mc26Note = /^26\./.test(String(gameVersion))
        ? ' Resmi OptiFine.jar 26.x\'te henüz yok; zoom için Zoomify (C) eklendi.'
        : '';
      status(
        `${packLabel} kuruldu.${mc26Note} Video ayarları ve shader seçenekleri paket içindeki modlarla gelir; ` +
          'Shader + FPS seçeneğiyle birlikte kullanmayın.'
      );
    } else if (presets.shaderFps && presets.embossedBlocks) {
      status(
        'Mod profili hazır. Shader: Seçenekler → Video → Shader Packs (Complementary’de Performance önerilir). ' +
          'Kabartma: Continuity + Sodium.'
      );
    } else if (presets.shaderFps) {
      status(
        'Shader + FPS profili hazır. Oyun içinde: Seçenekler → Video → Shader Packs; Complementary’de Performance profili önerilir.'
      );
    } else if (presets.voiceChat) {
      status(
        'Simple Voice Chat kuruldu. Oyunda V tuşuna basarak veya ayarlardan mikrofonu yapılandırın; sunucuda da mod gerekir.'
      );
    } else if (presets.fullbrightUb) {
      status(
        fullbrightNeedsPolytone(presets, gameVersion)
          ? 'Fullbright UB kuruldu. Kaynak paketi etkinleştirildi; Sodium/Iris ile PolyTone da yüklendi.'
          : presets.shaderFps && !presets.optifine && !polytoneSupportedForGameVersion(gameVersion)
            ? 'Fullbright UB kuruldu. 26.x sürümünde PolyTone henüz yok — kaynak paketi etkin; tam parlaklık Sodium/Iris ile sınırlı olabilir.'
            : 'Fullbright UB kuruldu. Kaynak paketi indirildi ve Seçenekler → Kaynak paketleri bölümünde etkinleştirildi.'
      );
    } else if (presets.betterLeaves) {
      status(
        betterLeavesNeedsCullLeaves(presets)
          ? presets.optifine
            ? "Motschen's Better Leaves kuruldu. OptiFine → Video Ayarları → Kalite → Smart Leaves açın."
            : "Motschen's Better Leaves kuruldu. Kaynak paketi ve Cull Leaves yüklendi."
          : "Motschen's Better Leaves kuruldu. Kaynak paketi etkinleştirildi."
      );
    } else if (presets.glowingOres) {
      const borderPack = glowingOresUseContinuityPack({ presets });
      status(
        borderPack
          ? 'New Glowing Ores (Border) kuruldu. Continuity ile parıltı ve bağlı çerçeve etkin.'
          : 'New Glowing Ores (Default) kuruldu. OptiFine kullanıyorsanız Emissive Textures açın.'
      );
    } else if (presets.roundTrees) {
      status('Round Trees kuruldu. Kaynak paketi listenin en üstüne yerleştirildi.');
    } else if (presets.crops3d) {
      status('3D crops Revamped kuruldu. Tarım blokları 3D görünüme geçti.');
    } else if (presets.schematicFarm) {
      status('Sematik Farm modu kuruldu. Oyunda F8 ile farm seçin, Konumu Ayarla ile başlangıç noktasını belirleyin.');
    } else {
      status('Kabartmalı blok / bağlı doku: Continuity + Sodium hazır.');
    }

    modIsolationService.enforceModIsolation(modsDir, presets, playMode);
    return { customId, assetIndexId };
  }

  return { ensure, applyModResourcePackPresets, installShadersForExternalLoader, installEmbossedForExternalLoader, installVoiceChatForExternalLoader, installCreateForExternalLoader, removeManagedCreateJars, releaseFpsBoostVideoOptions, installFullbrightForExternalLoader, installBetterLeavesForExternalLoader, installGlowingOresForExternalLoader, installRoundTreesForExternalLoader, installCrops3dForExternalLoader };
}

module.exports = {
  createShaderStackService,
  CREATE_BUNDLED_ADDONS,
  CREATE_TOGGLEABLE_ADDON_SLUGS,
  resolveCreatePackMods,
  resourcePackFormatForGameVersion,
  patchResourcePackZipForGameVersion,
  // O1/O4 — kritik Modrinth sürüm-eşleştirme mantığı test edilebilsin diye dışa
  // aktarılır (davranış DEĞİŞMEZ; ayrıca ileride ayrı modüle güvenli çıkarım
  // için test güvenlik ağı). Bu fonksiyonlar saf (yan etkisiz).
  resolveShaderSlug,
  extractMcVersionFromModMeta,
  modrinthLoaderModGameVersionCandidates,
  modrinthClassicFallbacksForGameVersion,
  modrinthGameVersionCandidates,
  versionListsAnyGame,
  modrinthCandidateRank,
  pickNewestModrinthVersion,
  glowingOresVariantLabel,
  // OptiFine reconcile slug/jar-test tablolari — regresyon testi icin. Slug'lar
  // gercek Modrinth proje slug'lari olmali; yanlis slug (404) reconcile'in bundled
  // bagimliligi silip geri koyamamasina ve oyun cokmesine yol acar.
  OPTIFINE_RECONCILE_SLUGS,
  OPTIFINE_RECONCILE_JAR_TESTS,
};
