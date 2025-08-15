/* Live WebSocket dashboard for iPhone
 - Subscribes to Binance combined websocket for kline updates
 - Fetches initial historical klines via REST, then updates candles on kline events
 - Polls Fear & Greed + CoinGecko Global every 60s
 - Main page updates live (websocket), plan table refreshes hourly
Notes: For many symbols/timeframes the combined stream URL can get long; keep symbol count small for mobile.
*/

const FNG_URL = 'https://api.alternative.me/fng/?limit=1&format=json';
const CG_GLOBAL = 'https://api.coingecko.com/api/v3/global';
const BIN_REST_KLINES = (sym, tf, limit=200) => `https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${limit}`;
const BIN_TICKER = (sym) => `https://api.binance.com/api/v3/ticker/24hr?symbol=${sym}`;
const BIN_WS_BASE = 'wss://stream.binance.com:9443/stream?streams=';

let symbols = JSON.parse(localStorage.getItem('symbols') || '["BTCUSDT","ETHUSDT"]');
const TIMEFRAMES = ['1m','5m','15m','30m','1h'];
const defaultTF = localStorage.getItem('defaultTF') || '5m';
const PLAN_REFRESH_SEC = 3600; // 1 hour
const METRICS_REFRESH_SEC = 60; // 60s for FNG + global

// state
const charts = {}; // charts[symbol][tf] = {chart, candleSeries, volSeries, data:[]}
let ws = null;

// helpers
const $ = s => document.querySelector(s);
const el = (t,c='')=>{const e=document.createElement(t);if(c)e.className=c;return e;};
const fmtUSD = n=> '$'+(Number(n)||0).toLocaleString();
const pct = n=> (Number(n)||0).toFixed(2)+'%';

// Build UI card for each symbol with multiple timeframe selection
function buildCard(sym){
  const card = el('div','card');
  card.innerHTML = `
    <div class="cardHead"><div class="sym">${sym}</div>
      <div class="right"><span id="badg-${sym}" class="badge neutral">Loading</span>
      <button class="remove" data-rm="${sym}">Remove</button></div></div>
    <div class="cardBody">
      <div class="chips" id="chips-${sym}"></div>
      <div class="chartBox" id="chart-${sym}"></div>
      <div class="indics" id="ind-${sym}">RSI: -- | MACD Hist: -- | EMA12/26: --/--</div>
      <div class="indics" id="sr-${sym}">S/R: --</div>
    </div>`;
  return card;
}

// Initialize charts state
function ensureChartState(sym){
  if(!charts[sym]) charts[sym] = {};
  TIMEFRAMES.forEach(tf=>{
    if(!charts[sym][tf]) charts[sym][tf] = {chart:null,candle:null,vol:null,data:[]};
  });
}

// fetch initial klines via REST and draw chart
async function initKlinesAndDraw(sym, tf){
  ensureChartState(sym);
  try{
    const url = BIN_REST_KLINES(sym, tf, 200);
    const res = await fetch(url);
    if(!res.ok) throw new Error('REST klines failed '+res.status);
    const raw = await res.json();
    const data = raw.map(k=>({time:Math.floor(k[0]/1000), open:+k[1], high:+k[2], low:+k[3], close:+k[4], volume:+k[5]}));
    charts[sym][tf].data = data;
    // draw if DOM exists and this tf is active
    const chartEl = document.getElementById(`chart-${sym}`);
    if(!chartEl) return;
    const activeTf = chartEl.dataset.tf || defaultTF;
    if(activeTf !== tf) return;
    chartEl.innerHTML = '';
    const chart = LightweightCharts.createChart(chartEl, { width: chartEl.clientWidth, height: 220, layout:{background:'#071122', textColor:'#e6eef8'} });
    const cs = chart.addCandlestickSeries({ upColor:'#2ee47d', downColor:'#ff637a', borderVisible:false });
    const vol = chart.addHistogramSeries({ priceFormat:{type:'volume'}, priceScaleId:'' });
    cs.setData(data);
    vol.setData(data.map(d=>({time:d.time,value:d.volume,color:d.close>=d.open? '#26a69a':'#ef5350'})));
    charts[sym][tf].chart = chart;
    charts[sym][tf].candle = cs;
    charts[sym][tf].vol = vol;
    computeIndicatorsAndSR(sym, tf);
  }catch(e){ console.error('initKlinesAndDraw', sym, tf, e); }
}

// compute RSI, EMA, MACD and SR suggestions
async function computeIndicatorsAndSR(sym, tf){
  try{
    const state = charts[sym][tf];
    const data = state.data;
    if(!data || data.length<30) return;
    const rsi = calcRSI(data,14).slice(-1)[0];
    const ema12 = calcEMA(data,12).slice(-1)[0];
    const ema26 = calcEMA(data,26).slice(-1)[0];
    const macdHist = calcMACD(data).hist.slice(-1)[0];
    const ai = aiSignalFromVals(rsi, ema12, ema26, macdHist);
    const badge = document.getElementById(`badg-${sym}`);
    if(badge){ badge.textContent = ai.label; badge.className = 'badge ' + ai.cls; }
    const ind = document.getElementById(`ind-${sym}`);
    if(ind) ind.textContent = `RSI: ${rsi?rsi.toFixed(1):'--'} | MACD Hist: ${macdHist?macdHist.toFixed(4):'--'} | EMA12/26: ${ema12?ema12.toFixed(2):'--'}/${ema26?ema26.toFixed(2):'--'}`;
    const ticker = await fetch(BIN_TICKER(sym)).then(r=>r.json());
    const sr = calcSRFromTickerREST(ticker);
    const srEl = document.getElementById(`sr-${sym}`);
    if(srEl) srEl.textContent = `S: ${sr.s1}, ${sr.s2} | R: ${sr.r1}, ${sr.r2} (24h low:${sr.low} high:${sr.high})`;
    const cardEl = Array.from(document.querySelectorAll('.card')).find(c=> c.querySelector('.sym').textContent===sym);
    if(cardEl){
      const lastPrice = Number(ticker.lastPrice || (data[data.length-1] && data[data.length-1].close) || 0);
      const entry = (parseFloat(sr.s1) * 1.01).toFixed(6);
      const stop = (parseFloat(sr.s1) * 0.985).toFixed(6);
      const tp1 = (lastPrice + (parseFloat(sr.r1)-parseFloat(sr.s1))*0.35).toFixed(6);
      const tp2 = (lastPrice + (parseFloat(sr.r1)-parseFloat(sr.s1))*0.75).toFixed(6);
      cardEl.dataset.sr = JSON.stringify({s1:sr.s1,r1:sr.r1,entry,stop,tp1,tp2,lastPrice,ai:ai.label,conf:ai.conf});
    }
  }catch(e){ console.error('computeIndicatorsAndSR', sym, tf, e); }
}

// indicator functions
function calcEMA(data, period){ const k=2/(period+1); let ema=[], prev=data[0].close; for(let i=0;i<data.length;i++){ const price=data[i].close; prev = i===0?price:price*k + prev*(1-k); ema.push(prev);} return ema; }
function calcRSI(data, period=14){ let rsis=new Array(data.length).fill(null); let gains=0, losses=0; for(let i=1;i<=period;i++){ const ch=data[i].close - data[i-1].close; if(ch>=0) gains+=ch; else losses-=ch;} let avgG=gains/period, avgL=losses/period; rsis[period]=100-(100/(1+(avgG/(avgL||1e-9)))); for(let i=period+1;i<data.length;i++){ const ch=data[i].close - data[i-1].close; const g=Math.max(ch,0), l=Math.max(-ch,0); avgG=(avgG*(period-1)+g)/period; avgL=(avgL*(period-1)+l)/period; const rs=avgL===0?100:avgG/avgL; rsis[i]=100-(100/(1+rs)); } return rsis; }
function calcMACD(data, fast=12, slow=26, signal=9){ const emaF=calcEMA(data,fast); const emaS=calcEMA(data,slow); const macd=emaF.map((v,i)=>v-emaS[i]); const signalLine=calcEMA(macd.map(v=>({close:v})), signal); const hist=macd.map((v,i)=> v - (signalLine[i]||0)); return {macd,signal:signalLine,hist}; }
function aiSignalFromVals(rsi,e12,e26,macdHist){ if(rsi<=30) return {label:'Oversold - Watch/DCA', cls:'buy', conf:'Medium'}; if(e12>e26 && macdHist>0 && rsi>40 && rsi<70) return {label:'Buy (trend+mom)', cls:'buy', conf:'High'}; if(e12<e26 && macdHist<0 && rsi>60) return {label:'Sell (weak)', cls:'sell', conf:'High'}; if(rsi>=75) return {label:'Overbought - Take Profit', cls:'sell', conf:'High'}; return {label:'Neutral', cls:'neutral', conf:'Low'}; }
function calcSRFromTickerREST(ticker){ const high=parseFloat(ticker.highPrice||0); const low=parseFloat(ticker.lowPrice||0); const range=high-low||0; const s1=(low+range*0.2).toFixed(6); const s2=(low+range*0.5).toFixed(6); const r1=(high-range*0.2).toFixed(6); const r2=(high-range*0.5).toFixed(6); return {low:low.toFixed(6),high:high.toFixed(6),s1,s2,r1,r2}; }

// WebSocket
function buildWsStreamUrl(){ const parts=[]; symbols.forEach(sym=>{ const s=sym.toLowerCase(); TIMEFRAMES.forEach(tf=> parts.push(`${s}@kline_${tf}`)); }); if(parts.length===0) return null; return BIN_WS_BASE + parts.join('/'); }
function startWebSocket(){ const url=buildWsStreamUrl(); if(!url) return; try{ if(ws) ws.close(); }catch(e){} ws=new WebSocket(url); ws.onopen=()=>console.log('WS open'); ws.onmessage=(ev)=>{ try{ const msg=JSON.parse(ev.data); const stream=msg.stream; const k=msg.data&&msg.data.k; if(k){ const pair=stream.split('@')[0].toUpperCase(); const tf=stream.split('@')[1].split('_')[1]; const state=charts[pair]&&charts[pair][tf]; if(state){ const candle={time:Math.floor(k.t/1000), open:+k.o, high:+k.h, low:+k.l, close:+k.c, volume:+k.v}; const last=state.data[state.data.length-1]; if(last && last.time===candle.time) state.data[state.data.length-1]=candle; else state.data.push(candle); if(state.candle) state.candle.update({time:candle.time, open:candle.open, high:candle.high, low:candle.low, close:candle.close}); if(state.vol) state.vol.update({time:candle.time, value:candle.volume, color:candle.close>=candle.open? '#26a69a':'#ef5350'}); if(k.x){ computeIndicatorsAndSR(pair, tf); } } } }catch(e){ console.error('WS msg',e);} }; ws.onclose=(e)=>{ console.log('WS closed',e); setTimeout(()=>startWebSocket(),2000); }; ws.onerror=(e)=>{ console.error('WS err',e); ws.close(); }; }

// UI render and plan
function renderAllCards(){ const wrap=$('#cards'); wrap.innerHTML=''; symbols.forEach(sym=>{ const card=buildCard(sym); wrap.appendChild(card); const chips=document.getElementById(`chips-${sym}`); TIMEFRAMES.forEach(tf=>{ const b=el('button','chip'); b.textContent=tf; b.dataset.tf=tf; if(tf===defaultTF) b.classList.add('active'); b.addEventListener('click', ()=>{ Array.from(chips.children).forEach(x=>x.classList.remove('active')); b.classList.add('active'); document.getElementById(`chart-${sym}`).dataset.tf=tf; initKlinesAndDraw(sym, tf); }); chips.appendChild(b); }); initKlinesAndDraw(sym, defaultTF); }); document.getElementById('cards').addEventListener('click',(e)=>{ const rm=e.target.getAttribute('data-rm'); if(rm){ symbols=symbols.filter(s=>s!==rm); localStorage.setItem('symbols', JSON.stringify(symbols)); stopAllAndRebuild(); } }); }

function stopAllAndRebuild(){ try{ if(ws) ws.close(); }catch(e){} for(const k in charts) delete charts[k]; renderAllCards(); startWebSocket(); }
async function refreshMetrics(){ try{ const [fngRaw,gRaw]=await Promise.all([fetch(FNG_URL).then(r=>r.json()), fetch(CG_GLOBAL).then(r=>r.json())]); const fng=Number(fngRaw.data[0].value||0); $('#fngVal').textContent=fng; $('#fngText').textContent=fng<=24?'Extreme Fear': fng<=49?'Fear': fng<75?'Greed':'Extreme Greed'; const g=gRaw.data; const totalMC=g.total_market_cap.usd; const totalVol=g.total_volume.usd; const btcDom=g.market_cap_percentage.btc; const ethDom=g.market_cap_percentage.eth; const othersDom=100-btcDom-ethDom; const othersMC=totalMC*(othersDom/100); $('#totalMC').textContent=fmtUSD(totalMC); $('#totalVol').textContent='Vol 24h: '+fmtUSD(totalVol); $('#btcDom').textContent=pct(btcDom); $('#ethDom').textContent='ETH: '+pct(ethDom); $('#othersDom').textContent=pct(othersDom); $('#othersMC').textContent=fmtUSD(othersMC); }catch(e){ console.error('refreshMetrics',e); } }

function populatePlanTable(){ const tbody=document.querySelector('#planTable tbody'); tbody.innerHTML=''; const cardEls=document.querySelectorAll('.card'); cardEls.forEach(card=>{ const sym=card.querySelector('.sym').textContent.trim(); const srData=card.dataset.sr ? JSON.parse(card.dataset.sr) : null; const aiLabel=srData ? srData.ai : (card.querySelector('.badge')?card.querySelector('.badge').textContent:'--'); const support=srData?srData.s1:'--'; const resistance=srData?srData.r1:'--'; const entry=srData?srData.entry:'--'; const stop=srData?srData.stop:'--'; const tp1=srData?srData.tp1:'--'; const tp2=srData?srData.tp2:'--'; const conf=srData?srData.conf:'Low'; const tr=el('tr'); tr.innerHTML=`<td>${sym}</td><td>${aiLabel}</td><td>${support}</td><td>${resistance}</td><td>${entry}</td><td>${stop}</td><td>${tp1}</td><td>${tp2}</td><td>${conf}</td>`; tbody.appendChild(tr); }); }

function exportPlanCSV(){ const rows=Array.from(document.querySelectorAll('#planTable tbody tr')).map(tr=>Array.from(tr.children).map(td=>td.textContent)); let csv=rows.map(r=> r.map(c=> `"${c.replace(/"/g,'""')}"`).join(',')).join('\n'); const blob=new Blob([csv],{type:'text/csv'}); const url=URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download='daily_trade_plan.csv'; a.click(); URL.revokeObjectURL(url); }

function bindUI(){ $('#addBtn').addEventListener('click', ()=>{ const v=$('#symInput').value.trim().toUpperCase(); if(v && !symbols.includes(v)){ symbols.push(v); localStorage.setItem('symbols', JSON.stringify(symbols)); stopAllAndRebuild(); } $('#symInput').value=''; }); $('#clearBtn').addEventListener('click', ()=>{ if(confirm('Clear symbols?')){ symbols=[]; localStorage.setItem('symbols', JSON.stringify(symbols)); stopAllAndRebuild(); } }); $('#refreshBtn').addEventListener('click', ()=>{ refreshMetrics(); stopAllAndRebuild(); }); document.getElementById('planModal').addEventListener('click',(e)=>{ if(e.target.id==='planModal') document.getElementById('planModal').style.display='none'; }); document.getElementById('planModal').querySelector('#closePlan')?.addEventListener('click', ()=>{ document.getElementById('planModal').style.display='none'; }); document.getElementById('exportPlan').addEventListener('click', exportPlanCSV); document.getElementById('planModal').querySelector('.modalButtons')?.addEventListener('click', ()=>{}); document.addEventListener('keydown',(e)=>{ if(e.key==='Escape') document.getElementById('planModal').style.display='none'; }); }

// start
function start(){ renderAllCards(); refreshMetrics(); startWebSocket(); setInterval(refreshMetrics, METRICS_REFRESH_SEC*1000); setInterval(populatePlanTable, PLAN_REFRESH_SEC*1000); }

window.addEventListener('load', ()=>{ bindUI(); start(); });
