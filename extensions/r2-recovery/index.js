import { authenticate, AUTH_SCOPE } from '../../functions/utils/auth/authCore.js';
import { fetchSecurityConfig } from '../../functions/utils/sysConfig.js';
import { createDatabaseAdapter } from '../../functions/utils/databaseAdapter.js';

const BASE_PATH = '/r2re';
const PAGE_SIZE_MAX = 500;
const RESTORE_BATCH_MAX = 100;
const INSERT_BATCH_SIZE = 50;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function isRecoverableKey(key) {
  return typeof key === 'string'
    && key.length > 0
    && !key.startsWith('manage@')
    && !key.startsWith('chunk_')
    && !key.includes('\0');
}

function resolveDatabase(env) {
  const hasD1 = Boolean(env.img_d1 && typeof env.img_d1.prepare === 'function');
  const hasKV = Boolean(env.img_url && typeof env.img_url.get === 'function' && typeof env.img_url.put === 'function');

  if (hasD1 && hasKV) {
    return { ok: false, error: '同时检测到 img_d1 和 img_url。请只保留原版当前使用的一个数据库绑定，避免恢复到错误的数据库。' };
  }
  if (!hasD1 && !hasKV) {
    return { ok: false, error: '未检测到数据库绑定：请绑定原版 D1（img_d1）或 KV（img_url）。' };
  }

  try {
    const adapter = createDatabaseAdapter(env);
    if (!adapter || typeof adapter.getFile !== 'function' || typeof adapter.putFile !== 'function') {
      return { ok: false, error: '无法创建原版数据库适配器，请检查数据库绑定。' };
    }
    return { ok: true, type: hasD1 ? 'D1' : 'KV', adapter };
  } catch (error) {
    return { ok: false, error: error.message || '数据库初始化失败。' };
  }
}

async function authorize(request, env) {
  const database = resolveDatabase(env);
  if (!database.ok) {
    return { ok: false, response: json({ success: false, error: database.error }, 503) };
  }
  if (!env.img_r2 || typeof env.img_r2.list !== 'function' || typeof env.img_r2.head !== 'function') {
    return { ok: false, response: json({ success: false, error: '未绑定可用的 R2：请将原版存储桶绑定为 img_r2。' }, 503) };
  }

  // 扩展拒绝在未启用管理员账号/密码的实例上开放恢复能力。
  let securityConfig;
  try {
    securityConfig = await fetchSecurityConfig(env, { throwOnError: true });
  } catch {
    return { ok: false, response: json({ success: false, error: '无法读取原版安全配置，已拒绝访问。' }, 503) };
  }
  const admin = securityConfig?.auth?.admin || {};
  if (!(admin.adminUsername && admin.adminUsername.trim()) && !(admin.adminPassword && admin.adminPassword.trim())) {
    return { ok: false, response: json({ success: false, error: '请先在原版后台启用管理员账号/密码认证，再使用恢复扩展。' }, 403) };
  }

  // 与原版管理 API 使用同一认证核心及 manage 权限。
  const result = await authenticate({
    env,
    request,
    requiredPermission: 'manage',
    authScope: AUTH_SCOPE.ADMIN,
  });

  if (!result.authorized) {
    const pathname = new URL(request.url).pathname.toLowerCase();
    const acceptsHtml = request.headers.get('Accept')?.includes('text/html');
    if ((pathname === BASE_PATH || pathname === BASE_PATH + '/') && acceptsHtml) {
      return {
        ok: false,
        response: new Response(LOGIN_REQUIRED_PAGE, {
          status: 401,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          },
        }),
      };
    }
    return { ok: false, response: json({ success: false, error: '未通过管理员身份验证，请先登录原版后台。' }, 401) };
  }

  return { ok: true, database };
}

async function findExistingIds(env, database, ids) {
  const existing = new Set();
  if (database.type === 'D1') {
    for (let offset = 0; offset < ids.length; offset += 100) {
      const group = ids.slice(offset, offset + 100);
      if (!group.length) continue;
      const placeholders = group.map(() => '?').join(',');
      const result = await env.img_d1.prepare(
        `SELECT id FROM files WHERE id IN (${placeholders})`
      ).bind(...group).all();
      for (const row of result.results || []) existing.add(row.id);
    }
    return existing;
  }

  // KV 没有批量读取接口，分组并发读取，避免一次性发起过多请求。
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset, offset + 50);
    const results = await Promise.all(group.map(async key => ({
      key,
      record: await database.adapter.getFile(key),
    })));
    for (const item of results) {
      if (item.record && item.record.value !== null && item.record.value !== undefined) existing.add(item.key);
    }
  }
  return existing;
}

async function scanPage(env, url, database) {
  const requestedLimit = Number(url.searchParams.get('limit')) || 200;
  const limit = Math.max(1, Math.min(PAGE_SIZE_MAX, Math.floor(requestedLimit)));
  const cursor = url.searchParams.get('cursor') || undefined;
  const prefix = url.searchParams.get('prefix') || undefined;

  const listed = await env.img_r2.list({
    limit,
    cursor,
    prefix,
    include: ['httpMetadata', 'customMetadata'],
  });

  const objects = (listed.objects || []).filter(object => isRecoverableKey(object.key));
  const existing = await findExistingIds(env, database, objects.map(object => object.key));

  return {
    success: true,
    databaseType: database.type,
    scanned: objects.length,
    objects: objects.map(object => ({
      key: object.key,
      size: Number(object.size) || 0,
      uploaded: object.uploaded ? new Date(object.uploaded).toISOString() : null,
      contentType: object.httpMetadata?.contentType || null,
      exists: existing.has(object.key),
    })),
    truncated: Boolean(listed.truncated),
    cursor: listed.truncated ? listed.cursor : null,
  };
}

function guessContentType(key) {
  const extension = key.split('.').pop()?.toLowerCase() || '';
  const types = {
    avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif',
    heic: 'image/heic', heif: 'image/heif', jpeg: 'image/jpeg',
    jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml',
    tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp',
    ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm',
    mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf',
    txt: 'text/plain', json: 'application/json', zip: 'application/zip',
  };
  return types[extension] || 'application/octet-stream';
}

function buildMetadata(object, channelName) {
  const key = object.key;
  const slash = key.lastIndexOf('/');
  const fileName = slash >= 0 ? key.slice(slash + 1) : key;
  const directory = slash >= 0 ? key.slice(0, slash + 1) : '';
  const sizeBytes = Number(object.size) || 0;
  const uploadedAt = object.uploaded ? new Date(object.uploaded).getTime() : Date.now();

  return {
    FileName: fileName,
    FileType: object.httpMetadata?.contentType || guessContentType(key),
    FileSize: (sizeBytes / 1024 / 1024).toFixed(2),
    FileSizeBytes: sizeBytes,
    ListType: 'None',
    TimeStamp: Number.isFinite(uploadedAt) ? uploadedAt : Date.now(),
    Label: 'None',
    Directory: directory,
    Channel: 'CloudflareR2',
    ChannelName: channelName,
    Tags: [],
    IsChunked: false,
    Recovery: {
      Source: 'R2',
      RecoveredAt: Date.now(),
      MetadataIncomplete: true,
    },
  };
}

async function resolveChannelName() {
  // R2 对象本身不保存上传时选择的渠道名称；使用明确标记的恢复名称，避免伪装成原始渠道。
  return 'R2_env (recovered)';
}

async function restoreKeys(env, database, keys) {
  if (!Array.isArray(keys) || keys.length === 0) {
    return { success: false, error: '请提供需要恢复的 R2 文件 Key。' };
  }
  if (keys.length > RESTORE_BATCH_MAX) {
    return { success: false, error: `单次最多恢复 ${RESTORE_BATCH_MAX} 个文件。` };
  }

  const uniqueKeys = [...new Set(keys)].filter(isRecoverableKey);
  const channelName = await resolveChannelName();
  const d1Statements = [];
  let inserted = 0;
  let alreadyPresent = 0;
  let missingInR2 = 0;

  for (const key of uniqueKeys) {
    // 每次恢复前重新检查 R2 对象；不接受客户端提交的 metadata。
    const object = await env.img_r2.head(key);
    if (!object) {
      missingInR2++;
      continue;
    }

    // 再检查一次目标数据库，避免扫描后记录已由正常上传流程补齐。
    const existing = await database.adapter.getFile(key);
    if (existing && existing.value !== null && existing.value !== undefined) {
      alreadyPresent++;
      continue;
    }

    const metadata = buildMetadata(object, channelName);
    if (database.type === 'D1') {
      // D1 使用 INSERT OR IGNORE，保证并发情况下也不会覆盖已有记录。
      d1Statements.push(env.img_d1.prepare(
        `INSERT OR IGNORE INTO files (
          id, value, metadata, file_name, file_type, file_size,
          upload_ip, upload_address, list_type, timestamp, label,
          directory, channel, channel_name, tg_file_id, tg_chat_id,
          tg_bot_token, is_chunked
        ) VALUES (?, '', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0)`
      ).bind(
        key,
        JSON.stringify(metadata),
        metadata.FileName,
        metadata.FileType,
        metadata.FileSize,
        metadata.ListType,
        metadata.TimeStamp,
        metadata.Label,
        metadata.Directory,
        metadata.Channel,
        metadata.ChannelName,
      ));
    } else {
      // KV 通过原版适配器写入，保留原版 value + metadata 的记录格式及有效期处理。
      await database.adapter.putFile(key, '', { metadata });
      inserted++;
    }
  }

  if (database.type === 'D1') {
    for (let offset = 0; offset < d1Statements.length; offset += INSERT_BATCH_SIZE) {
      const batch = d1Statements.slice(offset, offset + INSERT_BATCH_SIZE);
      const results = await env.img_d1.batch(batch);
      for (const result of results || []) {
        const changes = Number(result?.meta?.changes) || 0;
        if (changes > 0) inserted += changes;
        else alreadyPresent++;
      }
    }
  }

  return {
    success: true,
    databaseType: database.type,
    requested: uniqueKeys.length,
    inserted,
    alreadyPresent,
    missingInR2,
    note: database.type === 'D1'
      ? '只新增 D1 文件记录；不会修改或删除 R2 对象，也不会覆盖已有记录。'
      : '通过原版 KV 适配器新增文件记录；不会修改或删除 R2 对象。KV 不提供原子性的仅当不存在时写入，恢复期间请避免同时上传同 Key 文件。',
  };
}

const LOGIN_REQUIRED_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要管理员权限 - R2 文件记录恢复</title>
<style>
*{box-sizing:border-box}
:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
body{min-height:100vh;margin:0;padding:24px;display:grid;place-items:center;background:#f3f5f9;color:#202633}
.card{width:min(100%,520px);padding:38px 32px;text-align:center;background:#fff;border:1px solid #e1e6ef;border-radius:18px;box-shadow:0 18px 55px #1c2b461c}
.icon{width:58px;height:58px;margin:0 auto 20px;display:grid;place-items:center;border-radius:50%;background:#fff0d6;color:#a65b00;font-size:30px;font-weight:700}
h1{margin:0 0 14px;font-size:23px;line-height:1.4}
p{margin:0;color:#586273;font-size:16px;line-height:1.8}
a{display:inline-block;margin-top:24px;padding:12px 20px;border-radius:10px;background:#2563eb;color:#fff;text-decoration:none;font-weight:700}
a:hover{background:#1d4ed8}
@media(prefers-color-scheme:dark){body{background:#111827;color:#f3f4f6}.card{background:#1f2937;border-color:#374151;box-shadow:0 18px 55px #0005}p{color:#c3ccda}.icon{background:#49351c;color:#ffd18a}a{background:#3b82f6}a:hover{background:#2563eb}}
</style>
</head>
<body>
<main class="card">
<div class="icon" aria-hidden="true">!</div>
<h1>需要管理员权限</h1>
<p>本扩展程序需要管理员权限。<br>请登录后台后，刷新本页。</p>
<a href="/adminLogin" target="_blank" rel="noopener noreferrer">后台登录入口（点击打开链接）</a>
</main>
</body>
</html>`;

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>R2 文件记录恢复</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
body{max-width:1100px;margin:32px auto;padding:0 18px;line-height:1.6}
h1{font-size:24px;margin-bottom:8px}.muted{opacity:.72}
.toolbar{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
button{border:0;border-radius:8px;padding:10px 16px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:wait}
input{padding:9px;border:1px solid #8888;border-radius:8px;min-width:220px}
.panel{padding:14px;border:1px solid #8885;border-radius:10px;margin:14px 0}
.stats{display:flex;gap:20px;flex-wrap:wrap}.stat strong{font-size:22px;display:block}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:9px;border-bottom:1px solid #8884}
td.key{overflow-wrap:anywhere;max-width:560px}.status{margin:12px 0;white-space:pre-wrap}
.warning{border-left:4px solid #d99a25;padding:10px 14px;background:#d99a2518}
.small{font-size:12px;opacity:.72}
</style>
</head>
<body>
<h1>R2 文件记录恢复</h1>
<p class="muted">自动识别原版 D1 或 KV 数据库，扫描 R2 并补齐缺失的文件记录。不会下载、修改或删除 R2 文件。</p>
<div class="panel warning">
<strong>注意：</strong>恢复前请先备份当前数据库（D1 或 KV）。R2 无法还原原数据库中的原始文件名、IP、地理位置、标签、审核结果、图片尺寸和有效期等历史信息；恢复记录会标记为 metadata 不完整。原记录如果设置过有效期，恢复后无法自动还原到期时间，请先确认这批 R2 对象是否包含已过期文件。
</div>
<div class="toolbar">
<label>Key 前缀（可留空）<input id="prefix" placeholder="例如：2026/"></label>
<button id="scan">扫描 R2</button>
<button id="restore" disabled>恢复缺失记录</button>
</div>
<div class="panel">
<div class="stats">
<div class="stat"><strong id="databaseType">-</strong><span>当前数据库</span></div>
<div class="stat"><strong id="scanned">0</strong><span>已扫描对象</span></div>
<div class="stat"><strong id="missing">0</strong><span>数据库缺失记录</span></div>
<div class="stat"><strong id="present">0</strong><span>数据库已有记录</span></div>
</div>
<div id="status" class="status muted">等待扫描。</div>
</div>
<div class="panel">
<table><thead><tr><th>R2 对象 Key</th><th>大小</th><th>上传时间</th><th>数据库状态</th></tr></thead>
<tbody id="rows"><tr><td colspan="4" class="muted">尚无扫描结果</td></tr></tbody></table>
<p class="small">列表仅展示缺失记录中的前 300 条；点击恢复会处理本次扫描发现的全部缺失记录。</p>
</div>
<script>
const BASE = '/r2re';
const state = {missing:[],scanned:0,present:0,databaseType:'-',busy:false};
const el = id => document.getElementById(id);
function setStatus(text){el('status').textContent=text}
function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function formatSize(bytes){if(bytes<1024)return bytes+' B';if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';return (bytes/1048576).toFixed(2)+' MB'}
function render(){
 el('databaseType').textContent=state.databaseType;
 el('scanned').textContent=state.scanned.toLocaleString();
 el('missing').textContent=state.missing.length.toLocaleString();
 el('present').textContent=state.present.toLocaleString();
 el('restore').disabled=state.busy||state.missing.length===0;
 const visible=state.missing.slice(0,300);
 el('rows').innerHTML=visible.length?visible.map(o=>'<tr><td class="key">'+escapeHtml(o.key)+'</td><td>'+formatSize(o.size)+'</td><td>'+escapeHtml(o.uploaded||'未知')+'</td><td>缺失</td></tr>').join(''):'<tr><td colspan="4" class="muted">没有发现缺失记录</td></tr>';
}
async function api(path,body){
 const response=await fetch(BASE+path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,credentials:'same-origin'});
 const data=await response.json().catch(()=>({error:'服务器返回了无法解析的响应'}));
 if(!response.ok)throw new Error(data.error||('HTTP '+response.status));
 return data;
}
el('scan').addEventListener('click',async()=>{
 if(state.busy)return;
 state.busy=true;state.missing=[];state.scanned=0;state.present=0;render();
 el('scan').disabled=true;setStatus('正在扫描 R2，请不要关闭页面……');
 try{
  let cursor=null,page=0;
  do{
   const params=new URLSearchParams({limit:'500'});
   const prefix=el('prefix').value.trim();if(prefix)params.set('prefix',prefix);
   if(cursor)params.set('cursor',cursor);
   const result=await api('/api/scan?'+params.toString());
   page++;state.databaseType=result.databaseType||state.databaseType;state.scanned+=result.scanned;
   for(const object of result.objects){if(object.exists)state.present++;else state.missing.push(object)}
   cursor=result.cursor||null;render();
   setStatus('已完成 '+page+' 页，扫描 '+state.scanned+' 个对象，发现 '+state.missing.length+' 条缺失记录……');
  }while(cursor);
  setStatus('扫描完成。已识别 '+state.databaseType+' 数据库；共扫描 '+state.scanned+' 个 R2 对象；数据库已有 '+state.present+' 条；待恢复 '+state.missing.length+' 条。');
 }catch(error){setStatus('扫描失败：'+error.message)}
 finally{state.busy=false;el('scan').disabled=false;render()}
});
el('restore').addEventListener('click',async()=>{
 if(state.busy||!state.missing.length)return;
 const keys=state.missing.map(item=>item.key);
 if(!keys.length){setStatus('没有选择需要恢复的记录。');return}
 if(!confirm('将为 '+keys.length+' 个 R2 对象补录数据库文件记录。已有记录不会覆盖，是否继续？'))return;
 state.busy=true;render();el('scan').disabled=true;
 let inserted=0,already=0,missing=0;
 try{
  for(let offset=0;offset<keys.length;offset+=100){
   const result=await api('/api/restore',{keys:keys.slice(offset,offset+100)});
   inserted+=result.inserted;already+=result.alreadyPresent;missing+=result.missingInR2;
   setStatus('恢复进度 '+Math.min(offset+100,keys.length)+' / '+keys.length+'；新增 '+inserted+' 条……');
  }
  state.missing=[];state.present+=inserted+already;render();
  setStatus('恢复完成：新增 '+inserted+' 条；执行时发现已存在 '+already+' 条；R2 对象已不存在 '+missing+' 个。请返回原版后台手动执行「重新索引」。');
 }catch(error){setStatus('恢复中断：'+error.message+'。可以重新扫描后再次恢复；已写入的记录不会被覆盖。')}
 finally{state.busy=false;el('scan').disabled=false;render()}
});
</script>
</body></html>`;

export default {
  async fetch(request, env) {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const pathname = url.pathname.toLowerCase();
    if (pathname === BASE_PATH || pathname === BASE_PATH + '/') {
      return new Response(PAGE, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (pathname === BASE_PATH + '/api/scan' && request.method === 'GET') {
      try {
        return json(await scanPage(env, url, auth.database));
      } catch (error) {
        console.error('R2 recovery scan failed:', error);
        return json({ success: false, error: error.message || 'R2 扫描失败' }, 500);
      }
    }

    if (pathname === BASE_PATH + '/api/restore' && request.method === 'POST') {
      try {
        const body = await request.json();
        const result = await restoreKeys(env, auth.database, body?.keys);
        return json(result, result.success ? 200 : 400);
      } catch (error) {
        console.error('R2 recovery restore failed:', error);
        return json({ success: false, error: error.message || '数据库恢复失败' }, 500);
      }
    }

    return json({ success: false, error: 'Not Found' }, 404);
  },
};
