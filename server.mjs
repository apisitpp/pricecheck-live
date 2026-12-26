import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {gzipSync} from 'node:zlib'
import {timingSafeEqual} from 'node:crypto'

const origins=['https://www.ekkaraj.co.th','https://addin.co.th','https://2beshop.com']
const paths=['/product-page/','/shop/','/']
const clean=v=>decodeURIComponent(new URL(v).pathname).replace(/\/$/,'')
const amount=v=>/^\d+(?:\.\d{1,2})?$/.test(String(v))&&Number(v)>0&&Number(v)<1e8?Number(v):0
function parse(text,index,key,url){
 const products=[]
 for(const m of text.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)){
  let j
  try{j=JSON.parse(m[1])}catch{continue}
  for(const p of Array.isArray(j)?j:j?.['@graph']||[j]){
   if(p?.['@type']!=='Product')continue
   const offers=Array.isArray(p.offers)?p.offers:[p.offers]
   if(offers.length!==1||!offers[0])continue
   const offer=offers[0]
   const link=offer.url||p.url
   if(!link||new URL(link).origin!==origins[index]||clean(link)!==clean(url))continue
   const sku=String(p.sku||'').trim().toUpperCase()
   const name=String(p.name||'').toUpperCase()
   const k=key.trim().toUpperCase()
   if(k&&sku!==k&&!name.includes('('+k+')')&&!name.includes('['+k+']')&&!name.split(/\s+/).includes(k))continue
   products.push(offer)
  }
 }
 if(products.length!==1)throw Error('identity')
 const offer=products[0]
 let p=offer.priceCurrency==='THB'?amount(offer.price):0
 let sold=/\/(OutOfStock|SoldOut|Discontinued)$/.test(offer.availability)
 let state=sold?'สินค้าหมด':/\/(BackOrder|PreOrder)$/.test(offer.availability)?'เช็กสต็อก':''
 if(index===1&&sold&&/class=["']stock out-of-stock["'][^>]*>[^<]*ติดต่อเพื่อเช็ค Stock/i.test(text))state='เช็กสต็อก'
 if(index===2){
  // 2BeShop JSON-LD includes VAT. Use only the displayed pre-tax amount in this column.
  const matches=[...text.matchAll(/ก่อนภาษี\s*<\/span>\s*<strong>\s*([\d,.]+)\s*บาท/g)]
  if(text.includes('สินค้ารุ่นนี้หมดแล้ว'))state='สินค้าหมด'
  p=matches.length===1?amount(matches[0][1].replaceAll(',','')):0
 }
 if(url.includes('/end-of-life/')||/\/Discontinued$/.test(offer.availability))state='End of Life'
 if(!p&&!['สินค้าหมด','End of Life'].includes(state))throw Error('price')
 return {p,state}
}
let next=0
const locks=[0,0,0]
async function vendor(url,i,key){
 if(!url)return null
 if(Date.now()<locks[i])return {error:'busy'}
 const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),12000)
 try{
  const u=new URL(url)
  if(u.origin!==origins[i]||!u.pathname.startsWith(paths[i])||u.search||u.username||u.password||i===2&&!/^\/[^/]+\/[^/]+\.html$/.test(u.pathname))throw Error('url')
  const send=()=>fetch(url,{redirect:'manual',signal:abort.signal,headers:{'User-Agent':'PriceCheckTH/1.0 (+https://github.com/apisitpp/pricecheck)','Cache-Control':'no-cache',Accept:'text/html'}})
  let r=await send()
  if([502,503,504].includes(r.status)&&!r.headers.has('Retry-After')){
   await r.body?.cancel()
   await new Promise(resolve=>setTimeout(resolve,1700))
   r=await send()
  }
  if([403,429].includes(r.status))locks[i]=Date.now()+Math.max(60000,(Number(r.headers.get('Retry-After'))||0)*1000)
  if(r.status!==200||!r.headers.get('content-type')?.includes('text/html')){await r.body?.cancel();return {error:'source'}}
  const stream=r.body.getReader(),dec=new TextDecoder()
  let page='',length=0
  while(true){
   const {value,done}=await stream.read()
   if(done)break
   if((length+=value.length)>6400000){await stream.cancel();throw Error('large')}
   page+=dec.decode(value,{stream:true})
  }
  return {...parse(page+dec.decode(),i,key,url),at:new Date().toISOString()}
 }catch(e){return {error:abort.signal.aborted?'timeout':['price','identity'].includes(e.message)?e.message:'source'}}
 finally{clearTimeout(timer)}
}
// The client sends only a catalog index. Never fetch a URL from a browser parameter.
const template=readFileSync(new URL('./index.html',import.meta.url),'utf8')
const {rows,asof}=JSON.parse(template.split('const dataset=')[1].split(';</script>')[0])
if(!Array.isArray(rows)||!rows.length||rows.some(r=>r.u?.length!==3)||!template.includes('<html lang=th>'))throw Error('Use the matching PriceCheck index.html')
if(process.argv.includes('--check')){
 console.log('PriceCheck OK: '+rows.length+' products. Catalog date '+asof)
 process.exit(0)
}
const port=Number(process.env.PORT||10000)
const home=process.env.RENDER_EXTERNAL_URL||''
const web=/^https:\/\/[a-z0-9-]+\.onrender\.com\/?$/i.test(home)?new URL(home).origin+'/':''
const page=template.replace("const serviceURL=''","const serviceURL='"+web+"'")
function pack(s){
 const raw=Buffer.from(s)
 return {raw,gzip:gzipSync(raw,{level:6})}
}
const live=pack(page.replace('<html lang=th>','<html lang=th><meta name="pricecheck" content="server">'))
const file=pack(page)
const password=process.env.PRICECHECK_PASSWORD
const auth=Buffer.from('Basic '+Buffer.from('admin:'+(password||'')).toString('base64'))
const recent=new Map()
let inFlight=0
async function lookup(i){
 const row=rows[i]
 const now=Date.now()
 const previous=recent.get(i)
 if(previous&&now-previous.start<2200)return previous.promise
 if(now<next||inFlight>=4)return null
 next=now+2200
 inFlight++
 const promise=Promise.all(row.u.map((u,v)=>vendor(u,v,row.k))).then(offers=>({id:row.id,offers})).finally(()=>inFlight--)
 recent.clear()
 recent.set(i,{start:now,promise})
 return promise
}
const server=createServer(async(req,res)=>{
 res.setHeader('X-Content-Type-Options','nosniff')
 res.setHeader('X-Frame-Options','DENY')
 res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('Cache-Control','no-store')
 res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; form-action 'self'")
 const json=(status,data)=>{
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(data))
 }
 try{
  if(!['HEAD','GET'].includes(req.method))return json(405,{error:'method'})
  const path=new URL(req.url,'http://localhost').pathname
  if(path==='/api/health')return json(200,{ready:true,products:rows.length})
  if(password){
   const got=Buffer.from(req.headers.authorization||'')
   if(got.length!==auth.length||!timingSafeEqual(got,auth)){
    res.setHeader('WWW-Authenticate','Basic realm="PriceCheck", charset="UTF-8"')
    return json(401,{error:'login required'})
   }
  }
  if(['/','/index.html','/PriceCheck.html'].includes(path)){
   const download=path==='/PriceCheck.html'
   const content=download?file:live
   const useGzip=/\bgzip\b/.test(req.headers['accept-encoding']||'')
   const bytes=useGzip?content.gzip:content.raw
   if(download)res.setHeader('Content-Disposition','attachment; filename="PriceCheck.html"')
   if(useGzip)res.setHeader('Content-Encoding','gzip')
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':bytes.length,'Vary':'Accept-Encoding'})
   return res.end(req.method==='HEAD'?undefined:bytes)
  }
  const m=path.match(/^\/api\/check\/(\d{1,5})$/)
  if(!m||!rows[+m[1]])return json(404,{error:'unknown'})
  if(req.method!=='GET'||req.headers['x-pricecheck']!=='1'||(req.headers['sec-fetch-site']||'same-origin')!=='same-origin')return json(403,{error:'origin'})
  const data=await lookup(+m[1])
  if(!data){res.setHeader('Retry-After','3');return json(429,{error:'busy'})}
  return json(200,data)
 }catch{
  if(!res.headersSent)json(500,{error:'unavailable'})
  else res.end()
 }
})
server.listen(port,'0.0.0.0',()=>console.log('PriceCheck ready on port '+port))
