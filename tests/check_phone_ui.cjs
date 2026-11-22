const assert = require('node:assert/strict');
const {File} = require('node:buffer');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const KPD = require('../phone/codec.js');
const KPDStore = require('../phone/store.js');
require('../phone/samples.js');

const app = ['i18n.js', 'app.js'].map(name => readFileSync(join(__dirname, '../phone', name), 'utf8')).join('\n');
const oldPages = readFileSync(join(__dirname, 'fixtures/stock-probe-06-pages.txt'), 'utf8').trim().split(/\r?\n/);
const oldPage = KPD.parsePage(oldPages[1]);
const measurements = JSON.parse(readFileSync(0, 'utf8'));

// Run the page's handlers without a browser dependency in CI.
class Element {
  constructor() {
    this.value = '';
    this.children = [];
    this.textContent = '';
    this.classList = {add() {}, remove() {}, toggle() {}};
  }
  get firstElementChild() { return this.children[0]; }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  scrollIntoView() {}
  setAttribute(name, value) { this[name] = value; }
}

function importer(storage, {path = '/', languages = []} = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  let download, downloadedName, shared;
  element('progressText').append(new Element());
  const document = {
    documentElement: {},
    querySelectorAll: () => [],
    getElementById: element,
    createElement(tag) {
      const node = new Element();
      if (tag === 'a') node.click = () => { downloadedName = node.download; };
      return node;
    },
  };
  const window = {
    localStorage: storage, location: new URL(path, 'https://example.test/'), addEventListener() {},
    history: {replaceState(_state, _title, url) { window.location = new URL(url, window.location); }},
  };
  const navigator = {
    languages,
    canShare: ({files}) => files.length === 1 && files[0].type === 'application/json',
    async share({files}) { shared = files[0]; },
  };
  class TestURL extends URL {
    static createObjectURL(file) { download = file; return 'blob:download'; }
  }
  runInNewContext(app, {document, window, navigator, URL: TestURL, URLSearchParams, KPD, KPDStore, KPDSamples, File, setTimeout() {}});
  return {
    element, window, document,
    select(id, value) { element(id).value = value; element(id).onchange(); },
    import(pages) { element('pages').value = pages.join('\n'); element('add').onclick(); },
    async exported() {
      download = shared = null;
      element('save').onclick();
      await element('share').onclick();
      assert.ok(download && shared);
      assert.equal(downloadedName, download.name);
      assert.equal(shared.name, download.name);
      const savedText = await download.text();
      assert.equal(await shared.text(), savedText);
      assert.equal(element('raw').textContent, savedText.trimEnd());
      return JSON.parse(savedText);
    },
  };
}

test('demo downloads and shares keep their provenance across languages and never alter QR history', async () => {
  // The storage entry contains only the original QR pages in the v1 layout.
  const stored = new Map([[KPDStore.STORAGE_KEY, JSON.stringify({
    version: 1, active: oldPage.key, transfers: {[oldPage.key]: {pages: [oldPage.text], updatedAt: 1}},
  })]]);
  const storage = {getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value)};
  const original = storage.getItem(KPDStore.STORAGE_KEY);
  const ui = importer(storage);
  assert.match(ui.element('counter').textContent, /^1 \/ 5 pages$/);

  for (const [type, pages] of Object.entries(KPDSamples)) {
    const expected = {...KPD.assemble(pages).snapshot, demo: true, synthetic: true, sample_type: type};
    ui.select('sample', type);
    for (const [lang, notice, badge] of [['ja', /デモ用の架空データ/, 'DEMO'], ['en', /demo uses synthetic data/, 'DEMO'],
      ['zh-CN', /模拟数据/, '示例'], ['zh-TW', /模擬資料/, '範例']]) {
      ui.select('language', lang);
      assert.equal(ui.element('badges').children.filter(node => node.textContent === badge).length, 1);
      assert.match(ui.element('notice').textContent, notice);
      assert.deepEqual(await ui.exported(), expected);
      assert.equal(storage.getItem(KPDStore.STORAGE_KEY), original);
    }
  }

  // Resume the saved transfer with a mixture of URL and legacy text pages,
  // out of order and with a duplicate. A successful import leaves the sample.
  ui.select('language', 'ja');
  ui.import([oldPages[4], oldPages[2], oldPage.text, oldPages[0], oldPages[3]]);
  const expected = KPD.assemble(oldPages).snapshot;
  assert.equal(ui.element('sample').value, '');
  assert.doesNotMatch(ui.element('notice').textContent, /デモ/);
  assert.deepEqual(await ui.exported(), expected);
  const finished = storage.getItem(KPDStore.STORAGE_KEY);
  const reopened = importer(storage);
  assert.match(reopened.element('counter').textContent, /^5 \/ 5 枚$/);
  reopened.select('sample', 'pps');
  reopened.select('language', 'en');
  assert.equal(storage.getItem(KPDStore.STORAGE_KEY), finished);
  reopened.select('history', oldPage.key);
  assert.deepEqual(await reopened.exported(), expected);
});

test('entry language honors the link, saved choice and ordered browser languages', () => {
  const stored = new Map();
  const storage = {getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value)};
  for (const [languages, expected] of [
    [['fr', 'zh-HK', 'en'], 'zh-TW'], [['zh-MO'], 'zh-TW'], [['zh-Hant-CN'], 'zh-TW'],
    [['zh-Hans-TW'], 'zh-CN'], [['zh-SG'], 'zh-CN'], [['zh'], 'zh-CN'],
    [['ja-JP'], 'ja'], [['en-GB', 'ja'], 'en'], [['fr'], 'en'],
  ]) {
    assert.equal(importer(storage, {path: '/?lang=invalid', languages}).document.documentElement.lang, expected);
  }
  const denied = {getItem() { throw Error(); }, setItem() { throw Error(); }};
  const partial = '/' + '?lang=zh-Hant&source=lab#' + oldPage.text;
  const ui = importer(denied, {path: partial, languages: ['en']});
  assert.equal(ui.element('language').value, 'zh-TW');
  assert.equal(ui.element('counter').textContent, '1 / 5 頁');
  ui.select('language', 'zh-CN');
  assert.equal(ui.window.location.searchParams.get('source'), 'lab');
  assert.equal(ui.window.location.searchParams.get('lang'), 'zh-CN');
  assert.equal(ui.window.location.hash, '#' + oldPage.text);
  assert.equal(ui.element('counter').textContent, '1 / 5 页');

  importer(storage).select('language', 'ja');
  assert.equal(importer(storage, {languages: ['zh-CN']}).element('language').value, 'ja');
  const linked = importer(storage, {path: partial, languages: ['en']});
  assert.equal(linked.element('language').value, 'zh-TW');
  assert.equal(linked.window.location.hash, '');
  assert.equal(linked.window.location.searchParams.get('lang'), 'zh-Hant');
  linked.import(['invalid']);
  assert.match(linked.element('error').textContent, /文字不符合支援的 KPD1 格式/);
  linked.select('language', 'zh-CN');
  assert.match(linked.element('error').textContent, /文本不符合支持的 KPD1 格式/);
});

test('an imported legacy demo is marked synthetic by its KPD1 origin', async () => {
  const ui = importer(null);
  ui.import(KPDSamples.source);
  assert.equal(ui.element('badges').children[0].textContent, 'DEMO');
  assert.deepEqual(await ui.exported(), {...KPD.assemble(KPDSamples.source).snapshot, synthetic: true});
});

test('cable and PPS measurements sharing sample origins export without demo flags', async () => {
  const ui = importer(null);
  for (const [origin, pages] of Object.entries(measurements)) {
    ui.select('sample', origin.slice('km003c_'.length));
    ui.import(pages);
    assert.equal(ui.element('sample').value, '');
    assert.equal(ui.element('badges').children.some(badge => badge.textContent === 'DEMO'), false);
    const expected = KPD.assemble(pages).snapshot;
    assert.equal(expected.origin, origin);
    assert.deepEqual(await ui.exported(), expected);
  }
});
