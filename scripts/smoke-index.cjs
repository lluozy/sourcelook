/* Development index smoke test: node scripts/smoke-index.cjs */
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const plugin = path.join(__dirname, '..');
const svc = require(path.join(plugin, 'host', 'fs-service.js'));
/* fixture 必须跟着仓库走（`tmp/` 被 .gitignore 排除，CI 上没有它）。 */
const fixture = path.join(plugin, 'test', 'fixture');
const cache = path.join(plugin, 'data', 'index-test');

function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log('ok  ', message);
}

(async () => {
  /* 冷启动子进程：全新 Node 进程，只从磁盘加载索引并查询（不经过内存里的构建结果）。 */
  if (process.env.SOURCELOOK_SMOKE_COLD === '1') {
    svc.setCacheDir(cache);
    await svc.setProjectRoot(fixture);
    await svc.loadIndexFromDisk();
    assert(svc.indexState().built === true, 'cold process loads the persisted index');
    const outline = await svc.outline('main.c');
    assert((outline.symbols || []).some((symbol) => symbol.name === 'main'), 'cold outline contains main');
    const definition = await svc.findDefinition('kv_put', 'main.c');
    assert((definition.definitions || []).length === 2, 'cold finds both kv_put definitions');
    const search = await svc.searchSymbols('kv_put', 10);
    assert((search.symbols || []).length === 2, 'cold symbol search returns both kv_put entries');
    return;
  }
  fs.rmSync(cache, { recursive: true, force: true });
  fs.mkdirSync(cache, { recursive: true });
  svc.setCacheDir(cache);
  /* 本地索引实际落在项目的 .sourcelook/ 下；先删旧产物，避免本次 build 失败时
     冷加载测试仍读到上一次的缓存。 */
  for (const name of ['index.json', 'index.crdb']) {
    fs.rmSync(path.join(fixture, '.sourcelook', name), { force: true });
  }
  await svc.setProjectRoot(fixture);
  await svc.buildIndexNow(() => {});
  const state = svc.indexState();
  assert(state.built === true, 'builds an index');
  assert(state.symbolCount > 0 && state.fileCount === 5, `indexes the fixture (${state.symbolCount} symbols / ${state.fileCount} files)`);

  const outline = await svc.outline('main.c');
  assert((outline.symbols || []).some((symbol) => symbol.name === 'main'), 'outline contains main');

  const definition = await svc.findDefinition('kv_put', 'main.c');
  assert((definition.definitions || []).length === 2, 'finds the declaration and definition of kv_put');

  const references = await svc.findReferences('kv_put', 'main.c');
  assert(references.counts.references >= 3, 'finds kv_put call sites');

  const search = await svc.searchSymbols('kv_put', 10);
  assert((search.symbols || []).length === 2, 'symbol search returns both kv_put entries');

  await svc.loadIndexFromDisk();
  assert(svc.indexState().built === true, 'reloads the persisted index');

  const cold = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, SOURCELOOK_SMOKE_COLD: '1' },
    encoding: 'utf8',
  });
  if (cold.status !== 0) {
    if (cold.stdout) console.error(cold.stdout);
    if (cold.stderr) console.error(cold.stderr);
    throw new Error('cold-process index load failed');
  }
  process.stdout.write(cold.stdout || '');
})().catch((error) => {
  console.error('FAILED', error);
  process.exit(1);
});
