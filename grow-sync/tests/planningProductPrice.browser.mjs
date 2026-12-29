// UI real (Chromium/Edge headless) de los productos de una planificación con precios.
// Datos ficticios y API sintética: no usa Supabase, backend ni ningún servicio real.
// Ejecutar: PLAYWRIGHT_MODULE=<ruta a playwright> node --test tests/planningProductPrice.browser.mjs
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {realpathSync} from 'node:fs';
import {createServer} from 'vite';
import conversion from '../vite/inventoryConversionPlugin.mjs';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
let server,browser,origin;

before(async()=>{
  const root=fileURLToPath(new URL('..',import.meta.url));
  server=await createServer({root,configFile:false,plugins:[conversion(),{name:'planning-product-price-fixture',configureServer(s){s.middlewares.use((req,res,next)=>{
    if(req.url.split('?')[0]!=='/')return next();res.setHeader('Content-Type','text/html');
    res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/tests/planningProductPrice.fixture.jsx"></script>');
  });}}],cacheDir:process.env.GS_TEST_CACHE_DIR||'../.test-tools/vite-planning-product-price',
  server:{host:'127.0.0.1',port:0,hmr:false,fs:{allow:[root+'/..',realpathSync(root+'/node_modules')]}},
  optimizeDeps:{entries:[],include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','antd','axios','dayjs','@ant-design/v5-patch-for-react-19','@hugeicons/react','@hugeicons/core-free-icons']}});
  await server.listen();origin=`http://127.0.0.1:${server.httpServer.address().port}`;
  browser=await chromium.launch({channel:'msedge',headless:true});
});
after(async()=>{await browser?.close();await server?.close();});

async function open(width=1024,query=''){
  const page=await browser.newPage({viewport:{width,height:900},reducedMotion:'reduce',timezoneId:'America/Argentina/Buenos_Aires'});
  page.setDefaultTimeout(15000);
  await page.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  await page.goto(origin+'/'+query,{waitUntil:'domcontentloaded',timeout:60000});
  await page.getByRole('button',{name:'Abrir planificación'}).waitFor({timeout:60000});
  await page.getByRole('button',{name:'Abrir planificación'}).click();
  return page;
}
const SUGGEST=(over={})=>({unit_price:5,currency:'USD',unit:'L',source:'reference',status:'confirmed',reference_id:'ref-ficticia',as_of_date:'2026-11-01',...over});
const entryPrice=page=>page.locator('.planning-product-entry-price input');
const entryAmount=page=>page.locator('.planning-product-entry-field').filter({hasText:'Cantidad'}).locator('input');
const itemPrice=page=>page.locator('.planning-product-item-price');
const suggestion=page=>page.locator('.planning-product-entry-suggestion');
const pending=page=>page.evaluate(()=>window.__pending.map(p=>({productId:p.productId,date:p.date})));
const lastPatch=page=>page.evaluate(()=>window.__patches.at(-1));
async function fits(page){assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'sin overflow horizontal');}
async function startEdit(page){
  await page.getByRole('button',{name:'Editar'}).first().click();
  await page.waitForFunction(()=>window.__pending.length>=1);
}

test('USD 6/L manual con sugerencia 5/L: editar solo la cantidad, guardar y recargar sigue en USD 6/L',async()=>{
  const page=await open();
  assert.match(await itemPrice(page).innerText(),/USD\s*6\s*\/\s*L/);
  assert.match(await itemPrice(page).innerText(),/Manual/);

  await startEdit(page);
  assert.deepEqual(await pending(page),[{productId:'prod-a',date:'2026-11-10'}]);
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST());
  await suggestion(page).waitFor();
  assert.match(await suggestion(page).innerText(),/USD\s*5/);                  // la sugerencia se muestra…
  assert.equal(await entryPrice(page).inputValue(),'6');                      // …pero NO toca el precio
  assert.equal(await page.locator('.planning-product-entry-currency .ant-select-selection-item').innerText(),'USD');

  await entryAmount(page).fill('12');                                          // solo la cantidad
  await page.getByRole('button',{name:'Actualizar'}).click();
  assert.match(await itemPrice(page).innerText(),/USD\s*6\s*\/\s*L/);

  await page.getByRole('button',{name:'Guardar'}).click();
  const [a]=await lastPatch(page);
  assert.equal(Number(a.unit_price),6);
  assert.equal(a.price_currency,'USD');
  assert.equal(a.price_source,'manual');
  assert.equal(a.price_status,'estimated');
  assert.equal(a.price_reference_id,null);
  assert.equal(Number(a.amount),12);

  await page.getByRole('button',{name:'Recargar'}).click();                    // recarga desde el "servidor"
  assert.match(await itemPrice(page).innerText(),/USD\s*6\s*\/\s*L/);
  assert.match(await itemPrice(page).innerText(),/Manual/);
  assert.match(await page.locator('.planning-product-item-qty').innerText(),/12/);
  await page.close();
});

test('la sugerencia solo se aplica con la acción explícita "Usar sugerido"',async()=>{
  const page=await open();
  await startEdit(page);
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST());
  await suggestion(page).waitFor();
  assert.equal(await entryPrice(page).inputValue(),'6');
  await page.getByRole('button',{name:'Usar sugerido'}).click();
  assert.equal(await entryPrice(page).inputValue(),'5');
  await page.getByRole('button',{name:'Actualizar'}).click();
  await page.getByRole('button',{name:'Guardar'}).click();
  const [a]=await lastPatch(page);
  assert.equal(Number(a.unit_price),5);
  assert.equal(a.price_source,'reference');
  assert.equal(a.price_status,'confirmed');
  assert.equal(a.price_reference_id,'ref-ficticia');
  await page.close();
});

test('respuesta tardía ignorada si el usuario editó el precio',async()=>{
  const page=await open();
  await startEdit(page);
  await entryPrice(page).fill('7');                                            // edita antes de que llegue
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST());
  await page.waitForTimeout(300);
  assert.equal(await suggestion(page).count(),0,'no se muestra una sugerencia vieja');
  assert.equal(await entryPrice(page).inputValue(),'7');
  await page.close();
});

test('respuesta tardía ignorada si cambió la fecha: solo vale la de la fecha vigente',async()=>{
  const page=await open();
  await startEdit(page);
  await page.getByRole('button',{name:'Fecha 15/11'}).click();
  await page.waitForFunction(()=>window.__pending.length>=2);
  assert.deepEqual(await pending(page),[{productId:'prod-a',date:'2026-11-10'},{productId:'prod-a',date:'2026-11-15'}]);
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST({unit_price:9}));      // llega tarde: fecha vieja
  await page.waitForTimeout(300);
  assert.equal(await suggestion(page).count(),0,'la de la fecha vieja se descarta');
  await page.evaluate(s=>window.__resolve(1,s),SUGGEST({unit_price:5}));
  await suggestion(page).waitFor();
  const text=await suggestion(page).innerText();
  assert.match(text,/USD\s*5/);
  assert.doesNotMatch(text,/USD\s*9/);
  assert.equal(await entryPrice(page).inputValue(),'6');
  await page.close();
});

test('respuesta tardía ignorada si cambió el producto y el precio de la entrada se reinicia',async()=>{
  const page=await open();
  await startEdit(page);                                                       // solicitud 0: prod-a
  await page.locator('.planning-product-entry-product .ant-select').click();
  await page.locator('.ant-select-dropdown:visible').getByText('Fertilizante Ficticio',{exact:true}).click();
  await page.waitForFunction(()=>window.__pending.length>=2);                  // solicitud 1: prod-b
  assert.equal((await pending(page))[1].productId,'prod-b');
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST({unit_price:9}));      // llega tarde: producto viejo
  await page.waitForTimeout(300);
  assert.equal(await suggestion(page).count(),0);
  await page.evaluate(s=>window.__resolve(1,s),SUGGEST({unit_price:4}));
  await suggestion(page).waitFor();
  const text=await suggestion(page).innerText();
  assert.match(text,/USD\s*4/);
  assert.doesNotMatch(text,/USD\s*9/);
  assert.equal(await entryPrice(page).inputValue(),'');                        // producto nuevo: sin precio heredado
  await page.close();
});

test('sin acceso a precios: no hay campos de precio ni se consulta el endpoint de sugerencias',async()=>{
  const page=await open(1024,'?sinPrecios');
  await page.getByRole('button',{name:'Editar'}).first().click();
  await page.waitForTimeout(400);
  assert.equal(await entryPrice(page).count(),0);
  assert.equal(await suggestion(page).count(),0);
  assert.equal(await itemPrice(page).count(),0);
  assert.equal((await pending(page)).length,0,'ninguna request de sugerencia');
  await page.close();
});

test('mobile 390px: editar un producto con precio no genera overflow horizontal',async()=>{
  const page=await open(390);
  await fits(page);
  await startEdit(page);
  await page.evaluate(s=>window.__resolve(0,s),SUGGEST());
  await suggestion(page).waitFor();
  await fits(page);
  assert.ok(await entryPrice(page).isVisible());
  assert.ok(await page.getByRole('button',{name:'Usar sugerido'}).isVisible());
  await page.close();
});
