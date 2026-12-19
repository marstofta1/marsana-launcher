'use strict';

// O1 — launcher birim testleri (node'un yerleşik test runner'ı: `node --test`).
// Güvenlik-kritik saf fonksiyonları kapsar. `npm test` bunları + build-gate
// verify suite'ini çalıştırır. Yeni güvenlik kodu bu testleri kırmadan geçmeli.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const feed = require('../src/shared/updateFeedUrl');
const safeZip = require('../src/core/infra/safeZip');
const { createModrinthClient } = require('../src/core/mods/modrinthClient');
const shader = require('../src/core/mods/shaderStackService');
const vsel = require('../src/core/mods/modrinthVersionSelect');
const { computeAudioOptionUpdates } = require('../src/core/minecraft/audioOptions');
const { extractPassthroughJvmArgs } = require('../src/core/minecraft/versionJvmArgs');
const {
  resolveJavaRequirement,
  javaMeetsGameRequirement,
} = require('../src/core/minecraft/javaRuntimeService');

// ---------------------------------------------------------------- updateFeedUrl
test('updateFeedUrl: izinli host + https kabul edilir', () => {
  assert.strictEqual(
    feed.isAllowedFeedUrl('https://marstofta1.github.io/marsana-launcher/downloads'),
    true
  );
});

test('updateFeedUrl: farklı host, http, port, userinfo reddedilir', () => {
  assert.strictEqual(feed.isAllowedFeedUrl('https://evil.example.com/x'), false);
  assert.strictEqual(feed.isAllowedFeedUrl('http://marstofta1.github.io/x'), false);
  assert.strictEqual(feed.isAllowedFeedUrl('https://marstofta1.github.io:8443/x'), false);
  assert.strictEqual(feed.isAllowedFeedUrl('https://user@marstofta1.github.io/x'), false);
});

test('updateFeedUrl: resolveFeedUrl boş/geçersizde sabit varsayılana döner (fail-closed)', () => {
  assert.strictEqual(feed.resolveFeedUrl(''), feed.DEFAULT_UPDATES_BASE_URL);
  assert.strictEqual(feed.resolveFeedUrl('https://evil.com/x'), feed.DEFAULT_UPDATES_BASE_URL);
  assert.strictEqual(
    feed.resolveFeedUrl('https://marstofta1.github.io/ozel/yol'),
    'https://marstofta1.github.io/ozel/yol'
  );
});

// ---------------------------------------------------------------------- safeZip
test('safeZip: klasör dışına kaçışlar HER platformda reddedilir', () => {
  const root = path.resolve('kok');
  for (const bad of ['../../evil', '..\\..\\evil', '/mutlak', 'C:/Windows/evil', 'C:\\Windows\\evil', '..']) {
    assert.strictEqual(safeZip.resolveInside(root, bad), null, `reddetmeli: ${bad}`);
  }
});

test('safeZip: meşru adlar kabul edilir', () => {
  const root = path.resolve('kok');
  for (const good of ['30.json', 'mods/sodium.jar', '..foo.txt']) {
    assert.ok(safeZip.resolveInside(root, good), `kabul etmeli: ${good}`);
  }
});

test('safeZip: normalizeEntryName baştaki slash ve ters bölüyü düzeltir', () => {
  assert.strictEqual(safeZip.normalizeEntryName('/assets/x.png'), 'assets/x.png');
  assert.strictEqual(safeZip.normalizeEntryName('assets\\x.png'), 'assets/x.png');
});

// ---------------------------------------------------------------- modrinthClient
test('modrinthClient.fileIntegrity: hash + boyut çıkarır, eksikte boş döner', () => {
  const mc = createModrinthClient({ httpClient: {} });
  assert.deepStrictEqual(
    mc.fileIntegrity({ hashes: { sha512: 'aa', sha1: 'bb' }, size: 5 }),
    { sha512: 'aa', sha1: 'bb', size: 5 }
  );
  assert.deepStrictEqual(mc.fileIntegrity({}), {});
  assert.deepStrictEqual(mc.fileIntegrity(null), {});
});

// -------------------------------------------------- shaderStackService (O1/O4)
// Kritik Modrinth sürüm-eşleştirme mantığı — yanlış eşleşme mod/shader kurulumunu
// bozar (26.1.2 vs 26.1.1 -> dünya yüklenirken crash). Saf yardımcıları kapsar.
test('shader.resolveShaderSlug: bilinmeyen slug -> default', () => {
  assert.strictEqual(shader.resolveShaderSlug('boyle-bir-slug-yok'), 'complementary-reimagined');
  assert.strictEqual(shader.resolveShaderSlug(null), 'complementary-reimagined');
});

test('shader.extractMcVersionFromModMeta: mc etiketini çıkarır', () => {
  assert.strictEqual(shader.extractMcVersionFromModMeta({ files: [{ filename: 'sodium-mc1.21.1-0.5.jar' }] }), '1.21.1');
  assert.strictEqual(shader.extractMcVersionFromModMeta({ name: 'Sodium mc26.1' }), '26.1');
  assert.strictEqual(shader.extractMcVersionFromModMeta({}), null);
  assert.strictEqual(shader.extractMcVersionFromModMeta(null), null);
});

test('shader.modrinthLoaderModGameVersionCandidates: 26.x patch minor de ekler', () => {
  assert.deepStrictEqual(shader.modrinthLoaderModGameVersionCandidates('26.1.2'), ['26.1.2', '26.1']);
  assert.deepStrictEqual(shader.modrinthLoaderModGameVersionCandidates('1.21'), ['1.21', '1.21.1']);
});

test('shader.modrinthGameVersionCandidates: 26.1.x classic fallback ekler', () => {
  const c = shader.modrinthGameVersionCandidates('26.1.2');
  assert.ok(c.includes('26.1.2') && c.includes('26.1') && c.includes('1.21.11'), JSON.stringify(c));
});

test('shader.versionListsAnyGame + modrinthCandidateRank', () => {
  assert.strictEqual(shader.versionListsAnyGame({ game_versions: ['26.1.2', '1.21'] }, ['26.1', '26.1.2']), true);
  assert.strictEqual(shader.versionListsAnyGame({ game_versions: ['1.20'] }, ['26.1.2']), false);
  assert.strictEqual(shader.modrinthCandidateRank({ game_versions: ['26.1'] }, ['26.1.2', '26.1']), 1);
  assert.strictEqual(shader.modrinthCandidateRank({ game_versions: ['x'] }, ['26.1.2']), Infinity);
});

test('shader.pickNewestModrinthVersion: tam patch eşleşmesi (rank 0) kazanır', () => {
  const versions = [
    { id: 'a', game_versions: ['26.1'], version_type: 'release', date_published: '2026-02-01' },
    { id: 'b', game_versions: ['26.1.2'], version_type: 'release', date_published: '2026-01-01' },
  ];
  const picked = shader.pickNewestModrinthVersion(versions, { gameVersion: '26.1.2', anchorTs: Date.parse('2026-03-01') });
  assert.strictEqual(picked && picked.id, 'b'); // 26.1.2 tam eşleşme, daha eski olsa da rank kazanır
  assert.strictEqual(shader.pickNewestModrinthVersion([], { gameVersion: '26.1.2' }), null);
});

test('shader.glowingOresVariantLabel', () => {
  assert.strictEqual(shader.glowingOresVariantLabel({ name: 'Glowing Ores Border' }), 'border');
  assert.strictEqual(shader.glowingOresVariantLabel({ name: 'Default Pack' }), 'default');
  assert.strictEqual(shader.glowingOresVariantLabel({ name: 'plain' }), 'unknown');
});

// OptiFine reconcile — her slug'in bir jar-test'i olmali, aksi halde reconcile
// bundled jar'i silip yeniden indiremeyip crash'e yol acar. Yapisal degismezlik:
// slug listesi ve jar-test anahtarlari birebir ayni kume olmali.
test('shader OptiFine reconcile: slug listesi ile jar-test anahtarlari birebir eslesir', () => {
  const slugs = [...shader.OPTIFINE_RECONCILE_SLUGS];
  const keys = Object.keys(shader.OPTIFINE_RECONCILE_JAR_TESTS);
  assert.deepStrictEqual(new Set(slugs), new Set(keys), 'her slug bir jar-test anahtarina sahip olmali');
  for (const slug of slugs) {
    assert.ok(shader.OPTIFINE_RECONCILE_JAR_TESTS[slug] instanceof RegExp, `${slug} icin regex yok`);
  }
});

// Regresyon: reconcile slug'lari gercek Modrinth proje slug'lari olmali. Onceki
// hatali 'forgeconfigapiport' (rrls bagimliligi -> crash) ve 'ferritecore'
// (perf modu sessizce kaybolur) slug'lari 404 veriyordu. Bilinen-gecersiz
// slug'lar tabloya geri sizmamali.
test('shader OptiFine reconcile: bilinen-gecersiz (404) slug\'lar kullanilmaz', () => {
  const invalid = ['forgeconfigapiport', 'ferritecore'];
  for (const bad of invalid) {
    assert.ok(
      !shader.OPTIFINE_RECONCILE_SLUGS.includes(bad),
      `gecersiz (404) slug tabloda olmamali: ${bad}`
    );
  }
  assert.ok(shader.OPTIFINE_RECONCILE_SLUGS.includes('forge-config-api-port'), 'forge-config-api-port bulunmali');
  assert.ok(shader.OPTIFINE_RECONCILE_SLUGS.includes('ferrite-core'), 'ferrite-core bulunmali');
});

// jar-test'ler INDIRILEN dosya adini yakalamali (slug'la dosya adi farkli olabilir).
test('shader OptiFine reconcile: jar-test\'ler gercek dosya adlarini yakalar', () => {
  const fcap = shader.OPTIFINE_RECONCILE_JAR_TESTS['forge-config-api-port'];
  assert.ok(fcap.test('ForgeConfigAPIPort-v21.9.8+mc1.21.9-Fabric.jar'), 'fcap dosya adini yakalamali');
  assert.ok(!fcap.test('rrls-5.1.11+mc1.21.9-fabric.jar'), 'fcap testi rrls\'i yakalamamali');
  const ferrite = shader.OPTIFINE_RECONCILE_JAR_TESTS['ferrite-core'];
  assert.ok(ferrite.test('ferritecore-8.1.0-fabric.jar'), 'ferrite dosya adini yakalamali');
});

// ------------------------------------------------- audioOptions (ses kaliciligi)
// Launcher, oyun-ici ses degisikliklerini EZMEMELI. Muzigi oyun icinde kapatinca
// bir sonraki acilista geri acilma hatasinin cozumu bu saf karar fonksiyonunda.
test('audio: yeni kurulum — anahtar yoksa launcher degeri tohumlanir', () => {
  const { updates, nextLastApplied } = computeAudioOptionUpdates({
    audio: { masterVolume: 1.0, musicVolume: 0.5 },
    currentOptionsText: '',
    lastApplied: {},
  });
  assert.strictEqual(updates.soundCategory_master, '1.000');
  assert.strictEqual(updates.soundCategory_music, '0.500');
  assert.strictEqual(nextLastApplied.soundCategory_music, '0.500');
});

test('audio: oyun-ici kapatma korunur — slider oynatilmadiysa yazilmaz (lastApplied var)', () => {
  const { updates, nextLastApplied } = computeAudioOptionUpdates({
    audio: { musicVolume: 0.5 },                       // launcher hala %50
    currentOptionsText: 'soundCategory_music:0.0\n',   // kullanici oyun icinde kapatti
    lastApplied: { soundCategory_music: '0.500' },     // launcher son kez %50 uygulamis
  });
  assert.strictEqual(updates.soundCategory_music, undefined, 'muzik yazilmamali (0 kalmali)');
  assert.deepStrictEqual(Object.keys(updates), []);
  assert.strictEqual(nextLastApplied.soundCategory_music, '0.500');
});

test('audio: ilk duzeltilmis acilis — anahtar var ama lastApplied yok -> yazilmaz', () => {
  const { updates } = computeAudioOptionUpdates({
    audio: { musicVolume: 0.5 },
    currentOptionsText: 'soundCategory_music:0.0\n',
    lastApplied: {},
  });
  assert.strictEqual(updates.soundCategory_music, undefined, 'mevcut oyun-ici deger korunmali');
});

test('audio: launcher override — slider oynatildi (desired != lastApplied) -> yazilir', () => {
  const { updates, nextLastApplied } = computeAudioOptionUpdates({
    audio: { musicVolume: 0.2 },                       // kullanici launcher slider'ini %20 yapti
    currentOptionsText: 'soundCategory_music:0.8\n',
    lastApplied: { soundCategory_music: '0.500' },
  });
  assert.strictEqual(updates.soundCategory_music, '0.200', 'launcher override yazilmali');
  assert.strictEqual(nextLastApplied.soundCategory_music, '0.200');
});

test('audio: null/gecersiz audio -> guncelleme yok', () => {
  assert.deepStrictEqual(computeAudioOptionUpdates({ audio: null }).updates, {});
  assert.deepStrictEqual(
    computeAudioOptionUpdates({ audio: { musicVolume: 'x' }, currentOptionsText: '', lastApplied: {} }).updates,
    {}
  );
});

// ------------------------------------------------- javaRuntimeService (eski surumler)
// 1.16.5 ve oncesi version JSON'da javaVersion tasimaz -> Java 8 (jre-legacy)
// zorunlu. Aksi halde 1.8.x modern Java 17/21 ile chunk render etmez, donar,
// native crash (0xCFFFFFFF) verir.
test('java: javaVersion yoksa (eski surum) Java 8 jre-legacy', () => {
  assert.deepStrictEqual(resolveJavaRequirement({}), { requiredMajor: 8, component: 'jre-legacy' });
  assert.deepStrictEqual(resolveJavaRequirement(null), { requiredMajor: 8, component: 'jre-legacy' });
  assert.deepStrictEqual(
    resolveJavaRequirement({ id: '1.8.3' }),
    { requiredMajor: 8, component: 'jre-legacy' }
  );
});

test('java: javaVersion varsa onu kullanir (component turetimi dahil)', () => {
  assert.deepStrictEqual(
    resolveJavaRequirement({ javaVersion: { majorVersion: 8 } }),
    { requiredMajor: 8, component: 'jre-legacy' }
  );
  assert.deepStrictEqual(
    resolveJavaRequirement({ javaVersion: { majorVersion: 17 } }),
    { requiredMajor: 17, component: 'java-runtime-gamma' }
  );
  assert.deepStrictEqual(
    resolveJavaRequirement({ javaVersion: { majorVersion: 21, component: 'java-runtime-delta' } }),
    { requiredMajor: 21, component: 'java-runtime-delta' }
  );
});

test('java: javaMeetsGameRequirement — <=8 tam eslesme, yenisi >=', () => {
  assert.strictEqual(javaMeetsGameRequirement(8, 8), true);
  assert.strictEqual(javaMeetsGameRequirement(17, 8), false, 'Java 17, Java 8 gereksinimini karsilamaz (tam 8 olmali)');
  assert.strictEqual(javaMeetsGameRequirement(21, 17), true);
  assert.strictEqual(javaMeetsGameRequirement(16, 17), false);
  assert.strictEqual(javaMeetsGameRequirement(null, 8), false);
});

// ----------------------------------------------- modrinthVersionSelect (O4)
// Sürüm-seçim mantığı shaderStackService'ten ayrı modüle çıkarıldı. Bu bloğun iki
// işi var: (1) modülü doğrudan test etmek, (2) shaderStackService'in AYNI fonksiyonu
// yeniden dışa aktardığını (re-export bağlantısının doğru olduğunu) kanıtlamak.
test('modrinthVersionSelect: shaderStackService ile aynı fonksiyon kimliği (re-export kanıtı)', () => {
  for (const name of [
    'extractMcVersionFromModMeta',
    'modrinthLoaderModGameVersionCandidates',
    'modrinthClassicFallbacksForGameVersion',
    'modrinthGameVersionCandidates',
    'versionListsAnyGame',
    'modrinthCandidateRank',
    'pickNewestModrinthVersion',
    'glowingOresVariantLabel',
  ]) {
    assert.strictEqual(shader[name], vsel[name], `${name} aynı referans olmalı`);
  }
});

// Kurulum-akışı çekirdeği: 26.1.2 için yanlış patch'i (26.1.1 jar) SERT reddet.
// Bu tam olarak dünya yüklenirken NoSuchMethodError crash'ini önleyen kural.
test('versionMatchesGamePatch: 26.1.2 için 26.1.1-only sürüm reddedilir', () => {
  assert.strictEqual(
    vsel.versionMatchesGamePatch({ game_versions: ['26.1.1'] }, '26.1.2'),
    false
  );
  // 26.1.2 listeleyen, MC etiketi olmayan sürüm kabul edilir.
  assert.strictEqual(
    vsel.versionMatchesGamePatch({ game_versions: ['26.1.2', '26.1'] }, '26.1.2'),
    true
  );
  // 26.1.2 listeleyip mc26.1.1 etiketli sürüm uyumlu (geriye dönük) -> kabul.
  assert.strictEqual(
    vsel.versionMatchesGamePatch(
      { game_versions: ['26.1.2', '26.1'], files: [{ filename: 'sodium-mc26.1.1.jar' }] },
      '26.1.2'
    ),
    true
  );
  // Klasik 3-parçalı sürümde yanlış MC etiketi reddedilir.
  assert.strictEqual(
    vsel.versionMatchesGamePatch({ game_versions: ['1.21.1'], name: 'x mc1.21.2' }, '1.21.1'),
    false
  );
});

test('versionMatchesGameForFetch: strict patch vs gevşek eşleşme', () => {
  const v = { game_versions: ['26.1.1'] };
  assert.strictEqual(vsel.versionMatchesGameForFetch(v, '26.1.2', { strictPatch: true }), false);
  // gevşek modda 26.1 adayı üzerinden eşleşir (kaynak paketleri için).
  assert.strictEqual(vsel.versionMatchesGameForFetch({ game_versions: ['26.1'] }, '26.1.2'), true);
});

test('pickNewestModrinthVersion: strictPatch yanlış patch\'i eler', () => {
  const versions = [
    { id: 'wrong', game_versions: ['26.1.1'], version_type: 'release', date_published: '2026-02-01' },
    { id: 'right', game_versions: ['26.1.2'], version_type: 'release', date_published: '2026-01-01' },
  ];
  const picked = vsel.pickNewestModrinthVersion(versions, {
    gameVersion: '26.1.2', strictPatch: true, anchorTs: Date.parse('2026-03-01'),
  });
  assert.strictEqual(picked && picked.id, 'right');
});

// Steam 'n' Rails 1.21.1 portu: son release eski, güncel sürüm beta kanalında.
test('pickNewestModrinthVersion: allowPrerelease ile daha yeni beta release\'i geçer', () => {
  const versions = [
    { id: 'beta', game_versions: ['1.21.1'], version_type: 'beta', date_published: '2026-07-27' },
    { id: 'release', game_versions: ['1.21.1'], version_type: 'release', date_published: '2026-06-13' },
  ];
  const opts = { gameVersion: '1.21.1', anchorTs: Date.parse('2026-10-01') };
  assert.strictEqual(vsel.pickNewestModrinthVersion(versions, opts).id, 'release');
  assert.strictEqual(vsel.pickNewestModrinthVersion(versions, { ...opts, allowPrerelease: true }).id, 'beta');
});

test('pickNewestModrinthVersion: anchorTs sonrası yayınları eler', () => {
  const versions = [
    { id: 'future', game_versions: ['26.1.2'], version_type: 'release', date_published: '2026-06-01' },
    { id: 'past', game_versions: ['26.1.2'], version_type: 'release', date_published: '2026-01-01' },
  ];
  const picked = vsel.pickNewestModrinthVersion(versions, {
    gameVersion: '26.1.2', anchorTs: Date.parse('2026-03-01'),
  });
  assert.strictEqual(picked && picked.id, 'past'); // future, çapadan sonra -> elenir
});

test('pickGlowingOresVersion: border/default varyant seçimi', () => {
  const versions = [
    { id: 'b', game_versions: ['26.1.2'], name: 'Glowing Ores Border', date_published: '2026-02-01' },
    { id: 'd', game_versions: ['26.1.2'], name: 'Glowing Ores Default', date_published: '2026-01-01' },
  ];
  assert.strictEqual(vsel.pickGlowingOresVersion(versions, { gameVersion: '26.1.2', wantBorder: true }).id, 'b');
  assert.strictEqual(vsel.pickGlowingOresVersion(versions, { gameVersion: '26.1.2', wantBorder: false }).id, 'd');
  assert.strictEqual(vsel.pickGlowingOresVersion([], { gameVersion: '26.1.2', wantBorder: true }), null);
});

test('versionListsGame + expandResourcePackGameVersions: 26.1.x klasik fallback', () => {
  assert.strictEqual(vsel.versionListsGame(['1.21.11'], '26.1.2'), true); // classic fallback eşleşir
  assert.strictEqual(vsel.versionListsGame(['1.20'], '26.1.2'), false);
  assert.ok(vsel.expandResourcePackGameVersions('26.1.2').includes('1.21.11'));
});

// ---------------------------------------------------- marsanaClient (ESM shared)
// Kaldırılan loader'lar (roblox / forge-optifine) eski kalıcı seçimlerde kırık/boş
// seçim bırakmamalı — migration onları geçerli bir loader'a düşürmeli. marsanaClient
// bir ESM modülü olduğundan dinamik import ile yüklenir.
test('marsanaClient: roblox kaldırıldı — external değil, eski seçim vanilla’ya düşer', async () => {
  const mc = await import('../src/shared/marsanaClient.js');
  assert.strictEqual(mc.EXTERNAL_LOADERS.includes('roblox'), false);
  assert.strictEqual(mc.EXTERNAL_LOADERS.includes('bedrock'), true); // bedrock korunur
  assert.strictEqual(mc.isExternalLoader('roblox'), false);
  const migrated = mc.normalizePersistedSelection({ playMode: 'launcher', selectedLoader: 'roblox' });
  assert.strictEqual(migrated.selectedLoader, 'vanilla');
});

test('marsanaClient: bedrock/fabric seçimleri migration’dan etkilenmez', async () => {
  const mc = await import('../src/shared/marsanaClient.js');
  assert.strictEqual(
    mc.normalizePersistedSelection({ playMode: 'launcher', selectedLoader: 'bedrock' }).selectedLoader,
    'bedrock'
  );
  assert.strictEqual(
    mc.normalizePersistedSelection({ playMode: 'launcher', selectedLoader: 'fabric' }).selectedLoader,
    'fabric'
  );
});

test('marsanaClient: eski forge-optifine seçimi sade forge’a düşer', async () => {
  const mc = await import('../src/shared/marsanaClient.js');
  assert.strictEqual(
    mc.normalizePersistedSelection({ playMode: 'launcher', selectedLoader: 'forge-optifine' })
      .selectedLoader,
    'forge'
  );
});

test('marsanaClient: client modu shader’ı zorla açmaz (preset kapalı, kullanıcı açsa da kapanır)', async () => {
  const mc = await import('../src/shared/marsanaClient.js');
  // Preset artık shader'ı kapalı tutar.
  assert.strictEqual(mc.CLIENT_MOD_PRESET.modShaderFps, false);
  // Kullanıcı state'inde açık olsa bile client preset üzerine yazıp kapatır.
  assert.strictEqual(mc.applyClientPreset({ modShaderFps: true }).modShaderFps, false);
  // Client modu sanitize'ı da shader'ı kapalıya zorlar.
  assert.strictEqual(
    mc.sanitizeSelectionForPlayMode({ playMode: 'client', modShaderFps: true }).modShaderFps,
    false
  );
  // Shader artık client özellik özetinde (kartlarda) görünmez.
  assert.strictEqual(mc.CLIENT_FEATURES.some((f) => f.id === 'shaderFps'), false);
  // Fullbright + voice chat kasıtlı olarak açık kaldı ("bunlar normal").
  assert.strictEqual(mc.applyClientPreset({}).modFullbrightUb, true);
  assert.strictEqual(mc.applyClientPreset({}).modVoiceChat, true);
});

// Marsana Client overlay (CPS/keystrokes/zoom) + H menüsü yalnızca 26.1.2'de yüklenir
// (marsana-client mod `depends: minecraft ~26.1.2`). Client modu başlatmada bu sabit
// sürümü kullanır; sabit yanlış bir sürüme kayarsa mod sessizce elenip HUD kaybolur.
test('marsanaClient: sabit client sürümü 26.1.2 ve bu sürümde HUD + F8 farm mevcut', async () => {
  const mc = await import('../src/shared/marsanaClient.js');
  const vc = await import('../src/shared/versionCompatibility.js');
  // Mod fabric.mod.json'da ~26.1.2 gerektirir → sabit tam olarak 26.1.2 olmalı.
  assert.strictEqual(mc.MARSANA_CLIENT_VERSION, '26.1.2');
  assert.match(mc.MARSANA_CLIENT_VERSION, /^26\.1\./);
  // Sabit sürümde bundled marsana-client jar'ı (overlay + menü) mevcut.
  assert.strictEqual(vc.marsanaBundledClientModsAvailable(mc.MARSANA_CLIENT_VERSION), true);
  // Aynı sürümde Sematik Farm (F8) bundled jar'ı da mevcut.
  assert.strictEqual(vc.schematicFarmBundledAvailable(mc.MARSANA_CLIENT_VERSION), true);
});

// ---------------------------------------------------------- modCompatibilityService
// Client modu 26.1.2'ye sabitlenince paylaşılan mods klasöründe kalan 26.2-özel
// modlar (krypton >=26.2, modernfix ~26.2) oyunu çökertiyordu; dosya adlarında MC
// etiketi yok, sadece jar içindeki fabric.mod.json > depends.minecraft'tan yakalanır.
// Ayrıca cloth-config'in mod sürümü "26.1.154" MC etiketi sanılıp yanlış eleniyordu.
const modCompat = require('../src/core/mods/modCompatibilityService');

test('modCompat: 26.2-özel bağımlılık 26.1.2 için incompatible, 26.2 için compatible', () => {
  // krypton-0.3.1 -> ">=26.2", modernfix-5.27.18 -> "~26.2-"
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.2', '26.1.2'), 'incompatible');
  assert.strictEqual(modCompat.evaluateMcDependency('~26.2-', '26.1.2'), 'incompatible');
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.2', '26.2'), 'compatible');
  assert.strictEqual(modCompat.evaluateMcDependency('~26.2-', '26.2'), 'compatible');
});

test('modCompat: 26.1 bağımlılıkları 26.1.2 için compatible (cloth/ferrite/modmenu gerçek dizeleri)', () => {
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.1-', '26.1.2'), 'compatible'); // cloth-config
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.1 <27', '26.1.2'), 'compatible'); // ferritecore
  assert.strictEqual(modCompat.evaluateMcDependency('>1.26-', '26.1.2'), 'compatible'); // modmenu
  assert.strictEqual(modCompat.evaluateMcDependency('26.1.x', '26.1.2'), 'compatible');
  assert.strictEqual(modCompat.evaluateMcDependency(['26.1.x', '1.21.x'], '26.1.2'), 'compatible');
});

test('modCompat: 26.1-özel bağımlılık 26.2 oyunda incompatible', () => {
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.1 <26.2', '26.2'), 'incompatible');
  assert.strictEqual(modCompat.evaluateMcDependency('26.1.x', '26.2'), 'incompatible');
});

test('modCompat: çözülemeyen/eksik bağımlılık unknown (geçerli mod yanlış silinmez)', () => {
  assert.strictEqual(modCompat.evaluateMcDependency('*', '26.1.2'), 'unknown');
  assert.strictEqual(modCompat.evaluateMcDependency(['*'], '26.4.1'), 'unknown');
  // EMF/ETF: depends.minecraft "*" ama jar 26.2 icin; 26.4.1'de dosya adi elemeli.
  assert.strictEqual(modCompat.isJarFilenameIncompatibleWithGame('entity_model_features-3.3.16-26.2-fabric.jar', '26.4.1'), true);
  assert.strictEqual(modCompat.isJarFilenameIncompatibleWithGame('entity_texture_features-7.2.10-26.2-fabric.jar', '26.4.1'), true);
  assert.strictEqual(modCompat.isJarFilenameIncompatibleWithGame('entity_model_features-3.3.16-26.2-fabric.jar', '26.2'), false);
  assert.strictEqual(modCompat.evaluateMcDependency(undefined, '26.1.2'), 'unknown');
  assert.strictEqual(modCompat.evaluateMcDependency('>=çöp', '26.1.2'), 'unknown');
  // AND'de bir terim çözülemezse ve hiçbir terim kesin başarısız değilse => unknown
  assert.strictEqual(modCompat.evaluateMcDependency('>=26.1 çöp', '26.1.2'), 'unknown');
});

test('modCompat: mc26VersionsCompatible aynı minör içinde patch farkından bağımsız uyumlu', () => {
  // cloth-config mod sürümü 26.1.154 MC gibi görünse de 26.1.2 ile uyumlu sayılmalı
  assert.strictEqual(modCompat.mc26VersionsCompatible('26.1.154', '26.1.2'), true);
  assert.strictEqual(modCompat.mc26VersionsCompatible('26.1', '26.1.2'), true);
  // farklı minör => uyumsuz
  assert.strictEqual(modCompat.mc26VersionsCompatible('26.2', '26.1.2'), false);
  assert.strictEqual(modCompat.mc26VersionsCompatible('26.1.2', '26.2'), false);
});

test('modCompat: jarManifestMcVerdict gerçek bundled cloth-config jar (depends >=26.1-)', () => {
  const nfs = require('node:fs');
  const jar = path.join(__dirname, '..', 'bundled-mods', 'deps', 'cloth-config-26.1.154.jar');
  if (!nfs.existsSync(jar)) return; // dev makinesinde her zaman var; CI'da yoksa atla
  assert.strictEqual(modCompat.readJarMcDependency(jar), '>=26.1-');
  assert.strictEqual(modCompat.jarManifestMcVerdict(jar, '26.1.2'), 'compatible');
  assert.strictEqual(modCompat.jarManifestMcVerdict(jar, '1.21.10'), 'incompatible');
});

// ------------------------------------------------- versionJvmArgs (26.3 cokmesi)
// MCLC version JSON'daki `arguments.jvm`'i aktarmiyor. 26.3'te StackShadowPages
// eksik kalinca oyun rastgele 0xC0000005 (3221225477) ile kapaniyordu.
const WINDOWS_HEAPDUMP_RULE = {
  rules: [{ action: 'allow', os: { name: 'windows' } }],
  value: '-XX:HeapDumpPath=MojangTricksIntelDriversForPerformance_javaw.exe_minecraft.exe.heapdump',
};
const PLACEHOLDER_JVM_TAIL = [
  '-Djava.library.path=${natives_directory}/java',
  '-Djna.tmpdir=${natives_directory}/jna',
  '-Dorg.lwjgl.system.SharedLibraryExtractPath=${natives_directory}/lwjgl',
  '-Dio.netty.native.workdir=${natives_directory}/netty',
  '-Dminecraft.launcher.brand=${launcher_name}',
  '-Dminecraft.launcher.version=${launcher_version}',
  '-cp',
  '${classpath}',
];

test('versionJvmArgs: 26.3 — StackShadowPages ve add-exports cifti aktarilir', () => {
  const args = extractPassthroughJvmArgs({
    arguments: {
      jvm: [
        { rules: [{ action: 'allow', os: { name: 'osx' } }], value: ['-XstartOnFirstThread'] },
        WINDOWS_HEAPDUMP_RULE,
        { rules: [{ action: 'allow', os: { arch: 'x86' } }], value: '-Xss1M' },
        '-XX:StackShadowPages=32',
        '--enable-native-access=ALL-UNNAMED',
        '--add-exports',
        'java.base/jdk.internal.misc=ALL-UNNAMED',
        ...PLACEHOLDER_JVM_TAIL,
      ],
    },
  });
  assert.deepStrictEqual(args, [
    '-XX:StackShadowPages=32',
    '--enable-native-access=ALL-UNNAMED',
    '--add-exports',
    'java.base/jdk.internal.misc=ALL-UNNAMED',
  ]);
});

test('versionJvmArgs: 26.2 — unsafe/native-access bayraklari aktarilir', () => {
  const args = extractPassthroughJvmArgs({
    arguments: {
      jvm: [
        WINDOWS_HEAPDUMP_RULE,
        '--sun-misc-unsafe-memory-access=allow',
        '--enable-native-access=ALL-UNNAMED',
        ...PLACEHOLDER_JVM_TAIL,
      ],
    },
  });
  assert.deepStrictEqual(args, [
    '--sun-misc-unsafe-memory-access=allow',
    '--enable-native-access=ALL-UNNAMED',
  ]);
});

test('versionJvmArgs: yalnizca yer tutuculu surumlerde (1.20.1) hicbir sey eklenmez', () => {
  const args = extractPassthroughJvmArgs({
    arguments: { jvm: [WINDOWS_HEAPDUMP_RULE, ...PLACEHOLDER_JVM_TAIL] },
  });
  assert.deepStrictEqual(args, []);
});

// ------------------------------------------------- Create modu (NeoForge 1.21.1)
// Create secilince surum listesi yalnizca 1.21.1'e daralmali; boylece surum
// otomatik secilir ve uyumsuz surumde Create ile acilis denenmez.
test('create: surum filtresi yalnizca 1.21.1 release birakir', async () => {
  const vc = await import('../src/shared/versionCompatibility.js');
  assert.strictEqual(vc.CREATE_MOD_VERSION, '1.21.1');
  assert.strictEqual(vc.CREATE_MOD_LOADER, 'neoforge');
  const allowed = (versionId, versionType = 'release', modCreate = true) =>
    vc.isVersionAllowedForSelection({ versionId, versionType, loader: 'neoforge', modCreate });
  assert.strictEqual(allowed('1.21.1'), true);
  assert.strictEqual(allowed('1.21'), false);
  assert.strictEqual(allowed('1.21.4'), false);
  assert.strictEqual(allowed('26.3'), false);
  assert.strictEqual(allowed('1.21.1', 'snapshot'), false);
  // Create kapaliyken filtre devreye girmez
  assert.strictEqual(allowed('26.3', 'release', false), true);
});

test('versionJvmArgs: arguments.jvm olmayan eski surum / bozuk girdi bos doner', () => {
  assert.deepStrictEqual(extractPassthroughJvmArgs({ minecraftArguments: '--username x' }), []);
  assert.deepStrictEqual(extractPassthroughJvmArgs(null), []);
  assert.deepStrictEqual(extractPassthroughJvmArgs({ arguments: { jvm: 'x' } }), []);
});

// ---------------------------------------------------------------- marsanaServer
test('marsanaServer: sabit modlarin indirme bilgisi tam', () => {
  const server = require('../src/shared/marsanaServer');
  const { CREATE_BUNDLED_ADDONS } = require('../src/core/mods/shaderStackService');
  for (const mod of [...server.MARSANA_SERVER_PINNED_MODS, ...CREATE_BUNDLED_ADDONS]) {
    assert.match(mod.sha512, /^[0-9a-f]{128}$/, `${mod.slug} sha512 gecersiz`);
    if (mod.bundled) {
      // Launcher'la gelen jar depoda olmali ve hash'i tutmali.
      const p = path.join(__dirname, '..', 'bundled-mods', mod.bundled);
      const hash = require('crypto').createHash('sha512').update(require('node:fs').readFileSync(p)).digest('hex');
      assert.strictEqual(hash, mod.sha512, `${mod.slug} bundled jar hash'i uyusmuyor`);
      assert.strictEqual(path.basename(mod.bundled), mod.file);
      continue;
    }
    assert.ok(mod.url.endsWith(`/${mod.versionId}/${mod.file}`), `${mod.slug} url/versionId/file uyusmuyor`);
  }
});

test('marsanaServer: adres yokken quickPlay kapali', () => {
  const server = require('../src/shared/marsanaServer');
  if (!server.MARSANA_SERVER_HOST) assert.strictEqual(server.marsanaServerQuickPlay(), null);
  else assert.deepStrictEqual(server.marsanaServerQuickPlay(), {
    type: 'multiplayer',
    identifier: server.MARSANA_SERVER_PORT === 25565
      ? server.MARSANA_SERVER_HOST
      : `${server.MARSANA_SERVER_HOST}:${server.MARSANA_SERVER_PORT}`,
  });
});

// ---------------------------------------------------------------- skin galerisi
const skinPng = require('../src/core/skins/png');
const skins = require('../src/core/skins/skinService');

function blankSkin({ slim = false } = {}) {
  const rgba = Buffer.alloc(64 * 64 * 4);
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      if (slim && (x === 54 || x === 55) && y >= 20 && y < 32) continue;
      const i = (y * 64 + x) * 4;
      rgba[i] = x * 4; rgba[i + 1] = y * 4; rgba[i + 2] = 99; rgba[i + 3] = 255;
    }
  }
  return skinPng.encodePng(64, 64, rgba);
}

test('skin png: kodla/çöz gidiş-dönüş aynı pikselleri verir', () => {
  const buf = blankSkin();
  const { width, height, rgba } = skinPng.decodePng(buf);
  assert.strictEqual(width, 64);
  assert.strictEqual(height, 64);
  const i = (10 * 64 + 20) * 4;
  assert.deepStrictEqual([...rgba.subarray(i, i + 4)], [80, 40, 99, 255]);
});

test('skin: kol genişliğinden klasik/ince kalıp tespit edilir', () => {
  assert.strictEqual(skins.validateSkinBuffer(blankSkin()).variant, 'classic');
  assert.strictEqual(skins.validateSkinBuffer(blankSkin({ slim: true })).variant, 'slim');
});

test('skin: 64x64 olmayan ya da PNG olmayan dosya reddedilir', () => {
  assert.throws(() => skins.validateSkinBuffer(skinPng.encodePng(64, 32, Buffer.alloc(64 * 32 * 4))), /64x64/);
  assert.throws(() => skins.validateSkinBuffer(Buffer.from('not a png')), /PNG/);
});

test('skin paketi: sürüme göre pack.mcmeta biçimi', () => {
  assert.deepStrictEqual(skins.skinPackMeta('1.21.1').pack.pack_format, 34);
  const modern = skins.skinPackMeta('26.1.2').pack;
  assert.strictEqual(modern.min_format, modern.max_format);
  assert.strictEqual(modern.pack_format, undefined);
  assert.strictEqual(skins.skinPackMeta('1.20.1').pack.pack_format, 15);
  assert.strictEqual(skins.skinPackMeta('1.8.9').pack.pack_format, 1);
  assert.strictEqual(skins.skinPackMeta('1.7.10'), null);
  assert.strictEqual(skins.skinPackMeta('b1.7.3'), null);
});

test('skin paketi: çevrimdışında etkinleşir, çevrimiçinde options.txt\'ten çıkar', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-skin-'));
  try {
    const gameDir = path.join(dir, 'minecraft');
    fs.mkdirSync(gameDir);
    fs.writeFileSync(path.join(gameDir, 'options.txt'), 'fov:0.0\nresourcePacks:["vanilla","file/other.zip"]\n');
    const service = skins.createSkinService({
      paths: { userDataDir: dir },
      authService: { current: () => null, getMinecraftAccessToken: async () => null },
      logger: { warn() {} },
    });
    const picked = await service.selectPreset('ninja');
    assert.strictEqual(picked.uploaded, false);
    assert.strictEqual(picked.uploadError, null);
    assert.strictEqual(picked.selection.presetId, 'ninja');

    assert.strictEqual(service.syncSkinPackForLaunch({ gameDir, gameVersion: '1.21.1', offline: true }).active, true);
    const opts = fs.readFileSync(path.join(gameDir, 'options.txt'), 'utf8');
    assert.match(opts, /^resourcePacks:\["vanilla","file\/other.zip","file\/marsana-skin"\]$/m);
    assert.match(opts, /^fov:0.0$/m);
    const steve = path.join(gameDir, 'resourcepacks', 'marsana-skin', 'assets', 'minecraft', 'textures', 'entity', 'player', 'wide', 'steve.png');
    assert.ok(fs.existsSync(steve));

    assert.strictEqual(service.syncSkinPackForLaunch({ gameDir, gameVersion: '1.21.1', offline: false }).active, false);
    assert.match(fs.readFileSync(path.join(gameDir, 'options.txt'), 'utf8'), /^resourcePacks:\["vanilla","file\/other.zip"\]$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skin: Microsoft hesabında Mojang API\'ye klasik varyantla yüklenir', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-skin-'));
  const calls = [];
  try {
    const service = skins.createSkinService({
      paths: { userDataDir: dir },
      authService: { current: () => ({ uuid: 'x' }), getMinecraftAccessToken: async () => 'tok' },
      logger: { warn() {} },
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const res = await service.selectPreset('robot');
    assert.strictEqual(res.uploaded, true);
    const writes = () => calls.filter((c) => c.init && (c.init.method === 'POST' || c.init.method === 'DELETE'));
    assert.strictEqual(writes()[0].url, 'https://api.minecraftservices.com/minecraft/profile/skins');
    assert.strictEqual(writes()[0].init.method, 'POST');
    assert.strictEqual(writes()[0].init.headers.Authorization, 'Bearer tok');
    assert.strictEqual(writes()[0].init.body.get('variant'), 'classic');
    await service.selectDefault();
    assert.strictEqual(writes()[1].init.method, 'DELETE');
    assert.ok(writes()[1].url.endsWith('/skins/active'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skin: Microsoft hesabındaki eski skin ilk değişiklikten önce yedeklenir', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-skin-'));
  const oldSkin = blankSkin();
  try {
    const service = skins.createSkinService({
      paths: { userDataDir: dir },
      authService: { current: () => ({ uuid: 'x' }), getMinecraftAccessToken: async () => 'tok' },
      logger: { warn() {} },
      fetchImpl: async (url) => {
        if (url.endsWith('/minecraft/profile')) {
          return { ok: true, json: async () => ({ skins: [{ state: 'ACTIVE', url: 'http://textures.minecraft.net/texture/abc' }] }) };
        }
        if (url.startsWith('https://textures.minecraft.net/')) {
          return { ok: true, arrayBuffer: async () => oldSkin.buffer.slice(oldSkin.byteOffset, oldSkin.byteOffset + oldSkin.length) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const res = await service.selectPreset('ninja');
    assert.ok(res.customDataUrl, 'eski skin "Benim skinim" olarak görünmeli');
    assert.ok(fs.readFileSync(path.join(dir, 'skins', 'custom.png')).equals(oldSkin));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skin: hazır skinler 64x64 PNG ve geçersiz id reddedilir', async () => {
  const fs = require('node:fs');
  const skinDir = path.join(__dirname, '..', 'src', 'renderer', 'assets', 'skins');
  const files = fs.readdirSync(skinDir).filter((f) => f.endsWith('.png'));
  assert.ok(files.length >= 8);
  for (const f of files) assert.strictEqual(skins.validateSkinBuffer(fs.readFileSync(path.join(skinDir, f))).variant, 'classic', f);
  const service = skins.createSkinService({
    paths: { userDataDir: require('node:os').tmpdir() },
    authService: { current: () => null, getMinecraftAccessToken: async () => null },
    logger: { warn() {} },
  });
  await assert.rejects(() => service.selectPreset('../../etc'), /Geçersiz/);
});

// ---------------------------------------------------------------- pelerinler
test('pelerin: launcher COSMETIC_ITEMS ile mod OPTIONS aynı id\'leri taşır ve her birinin dokusu var', () => {
  const fs = require('node:fs');
  const root = path.join(__dirname, '..');
  const shared = fs.readFileSync(path.join(root, 'src', 'shared', 'marsanaClient.js'), 'utf8');
  const block = shared.slice(shared.indexOf('COSMETIC_ITEMS'), shared.indexOf('DEFAULT_COSMETIC'));
  const launcherIds = [...block.matchAll(/id: '([a-z-]+)'/g)].map((m) => m[1]);
  const java = fs.readFileSync(
    path.join(root, 'marsana-client-mod', 'src', 'main', 'java', 'com', 'marsana', 'client', 'cosmetics', 'CosmeticsManager.java'),
    'utf8'
  );
  const modIds = [...java.matchAll(/new CosmeticOption\("([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(launcherIds, modIds);
  for (const id of launcherIds.filter((x) => x !== 'none')) {
    for (const dir of [
      path.join(root, 'src', 'renderer', 'assets', 'capes'),
      path.join(root, 'marsana-client-mod', 'src', 'main', 'resources', 'assets', 'marsana-client', 'textures', 'cosmetic'),
    ]) {
      const size = skinPng.readPngSize(fs.readFileSync(path.join(dir, `${id}.png`)));
      assert.deepStrictEqual(size, { width: 64, height: 32 }, `${id} (${dir})`);
    }
  }
});

test('kaynak paketi: 26.x için yamalanan paket eski sürümde pack_format\'a geri döner', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const AdmZip = require('adm-zip');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-rp-test-'));
  try {
    const zipPath = path.join(dir, 'fullbright-ub.zip');
    const zip = new AdmZip();
    zip.addFile('pack.mcmeta', Buffer.from(JSON.stringify({ pack: { description: 'FUB', pack_format: 34 } })));
    zip.addFile('assets/minecraft/x.txt', Buffer.from('x'));
    zip.writeZip(zipPath);
    const readPack = () => JSON.parse(new AdmZip(zipPath).getEntry('pack.mcmeta').getData().toString('utf8')).pack;

    assert.strictEqual(shader.patchResourcePackZipForGameVersion(zipPath, '1.21.1'), false, 'orijinal pack_format korunur');
    assert.strictEqual(shader.patchResourcePackZipForGameVersion(zipPath, '26.1.2'), true);
    assert.deepStrictEqual(readPack(), { description: 'FUB', min_format: 84, max_format: 84 });
    assert.strictEqual(shader.patchResourcePackZipForGameVersion(zipPath, '1.21.1'), true);
    assert.deepStrictEqual(readPack(), { description: 'FUB', pack_format: 34 });
    assert.ok(new AdmZip(zipPath).getEntry('assets/minecraft/x.txt'), 'paket içeriği korunur');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- NeoForge temizliği
test('neoforge: yalnız aynı serinin tutulmayan sürümleri silinecek listeye girer', () => {
  const { staleNeoForgeVersions } = require('../src/core/mods/neoforgeInstaller');
  const installed = ['21.1.251', '21.1.265', '21.1.266', '21.1.270', '21.10.64', '26.3.0.101', '../evil', '21.1.x/../..'];
  assert.deepStrictEqual(staleNeoForgeVersions(installed, '21.1', ['21.1.270', '21.1.266']), ['21.1.251', '21.1.265']);
  assert.deepStrictEqual(staleNeoForgeVersions(installed, '21.10', ['21.10.64']), []);
  assert.deepStrictEqual(staleNeoForgeVersions(['26.3.0.8-beta', '26.3.0.101'], '26.3', ['26.3.0.101']), ['26.3.0.8-beta']);
});

test('neoforge: eski kurulum dosyaları silinir, korunanlar ve başka seriler kalır', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { createNeoForgeInstaller } = require('../src/core/mods/neoforgeInstaller');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marsana-nf-'));
  try {
    const gameRoot = path.join(root, 'minecraft');
    const mk = (p) => { fs.mkdirSync(path.join(gameRoot, p), { recursive: true }); fs.writeFileSync(path.join(gameRoot, p, 'x'), 'x'); };
    for (const v of ['21.1.251', '21.1.266', '21.1.270', '21.10.64']) {
      mk(`versions/neoforge-${v}`);
      mk(`libraries/net/neoforged/neoforge/${v}`);
      fs.writeFileSync(path.join(gameRoot, `neoforge-${v}-installer.jar.log`), 'log');
    }
    fs.mkdirSync(path.join(root, 'neoforge-installers'));
    fs.writeFileSync(path.join(root, 'neoforge-installers', 'neoforge-21.1.251-installer.jar'), 'jar');
    const inst = createNeoForgeInstaller({ httpClient: {}, paths: { userDataDir: root } });
    const removed = inst.pruneOldVersions({ gameRoot, mcVersion: '1.21.1', current: '21.1.270', keep: ['21.1.266'] });
    assert.deepStrictEqual(removed, ['21.1.251']);
    const exists = (p) => fs.existsSync(path.join(gameRoot, p));
    assert.ok(!exists('versions/neoforge-21.1.251'));
    assert.ok(!exists('libraries/net/neoforged/neoforge/21.1.251'));
    assert.ok(!exists('neoforge-21.1.251-installer.jar.log'));
    assert.ok(!fs.existsSync(path.join(root, 'neoforge-installers', 'neoforge-21.1.251-installer.jar')));
    for (const keep of ['21.1.266', '21.1.270', '21.10.64']) assert.ok(exists(`versions/neoforge-${keep}`), keep);
    assert.deepStrictEqual(inst.pruneOldVersions({ gameRoot, mcVersion: '1.20.1', current: 'x' }), [], 'legacy 1.20.1 dokunulmaz');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Create eklentileri
test('create eklentileri: arayüz listesi kurulumdaki açılıp kapatılabilir slug\'larla aynı', async () => {
  const { pathToFileURL } = require('node:url');
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'shared', 'createAddons.js')).href);
  assert.deepStrictEqual([...mod.CREATE_ADDON_IDS].sort(), [...shader.CREATE_TOGGLEABLE_ADDON_SLUGS].sort());
});

test('create paketi: kapatılan eklentinin gerektirdiği mod yine kurulur, sabitler kapanmaz', () => {
  const { CREATE_PACK } = require('../src/shared/createPack');
  const ids = (list) => list.map((m) => m.id);
  const all = ids(shader.resolveCreatePackMods(new Set()));
  assert.strictEqual(all.length, CREATE_PACK.mods.length);
  for (const m of CREATE_PACK.mods) {
    assert.match(m.sha512, /^[0-9a-f]{128}$/, m.id);
    assert.match(m.url, /^https:\/\/cdn\.modrinth\.com\//, m.id);
  }
  // Hepsi kapalı: yalnız sabitler (+ onların bağımlılıkları) kalır, Create her zaman var.
  const min = ids(shader.resolveCreatePackMods(new Set(shader.CREATE_TOGGLEABLE_ADDON_SLUGS)));
  assert.ok(min.includes('create'));
  assert.ok(!min.includes('create-deco'));
  // Dragons Plus kapalı ama Enchantment Industry açık → Dragons Plus yine kurulur.
  const dep = ids(shader.resolveCreatePackMods(new Set(['create-dragons-plus'])));
  assert.ok(dep.includes('create-dragons-plus'));
});

test('dil dosyaları: hepsi sözdizimi hatasız yüklenir', async () => {
  const fs = require('node:fs');
  const { pathToFileURL } = require('node:url');
  const dir = path.join(__dirname, '..', 'src', 'shared', 'i18n', 'locales');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    assert.ok(mod.default || Object.keys(mod).length, f);
  }
});

test('kaynak kod: bozuk kodlanmış (mojibake) Türkçe metin yok', () => {
  const fs = require('node:fs');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(c?js|html|css)$/.test(e.name) ? [path.join(dir, e.name)] : []);
  // UTF-8 metin Windows-1252 sanılıp yeniden kaydedilince "ı" -> "Ä±", "ç" -> "Ã§" olur.
  const bad = /Ã[\u0080-¿Œ-™]|Ä±|Å[\u009FžŸ]|â€/;
  const offenders = walk(path.join(__dirname, '..', 'src')).filter((f) => bad.test(fs.readFileSync(f, 'utf8')));
  assert.deepStrictEqual(offenders.map((f) => path.relative(path.join(__dirname, '..'), f)), []);
});
