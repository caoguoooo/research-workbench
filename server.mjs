import { createArchiveDrafts } from './ai-archive.mjs';
import { createAIConversationStore } from './ai-conversation-store.mjs';
import http from 'node:http';
import { readFile, mkdir, writeFile, unlink, realpath, stat, mkdtemp, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { createLoginLimiter } from './login-rate-limit.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ArchiveError, removeRendering, addFile, addFloorplan, addVisit, createAICompetitor, createCompetitor, deleteCompetitor, getCompetitor, initializeArchive, listCompetitors, restoreCompetitor, updateCompetitor, updateCompetitorResearch, updateCompetitorAmenities, updateFloorplan, updateVisit } from './competitor-store.mjs';
import { createAISettingsStore } from './ai-settings.mjs';
import { createAIClient } from './ai-client.mjs';
import { collectionInput, createCompetitorCollector } from './ai-collection.mjs';
import { runtimeConfig, validOrigin } from './runtime-config.mjs';
import { createHomeVisualStore } from './home-visual.mjs';
import { accountRecord, readAccount, saveAccount, verifyPassword } from './auth-store.mjs';
import { createUserProfileStore, MAX_AVATAR_BYTES } from './user-profile-store.mjs';
import { createUserStore } from './user-store.mjs';
import { createSessionStore, REMEMBER_AGE } from './session-store.mjs';
import { collectProjectMap } from './map-refresh.mjs';
import { createMapSettingsStore, createMapService } from './map-service.mjs';
import { AMAP_FRAME_HEADERS, mapClientConfig, createAMapProxy } from './amap-proxy.mjs';
import { createAssetLibraryStore } from './asset-library-store.mjs';
import { createPolicyStore } from './policy-store.mjs';
import { createProjectLibrary, PROJECT_ID } from './project-library-store.mjs';
import { createThumbnailCache, inspectRaster } from './image-raster.mjs';
import { createPinterestSettings, createPinterestService } from './pinterest-service.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = runtimeConfig(process.env, root);
const dataRoot = config.dataRoot;
process.umask(0o077);
const aiSettings = createAISettingsStore(dataRoot);
const mapSettings = createMapSettingsStore(dataRoot);
const mapService = createMapService(() => mapSettings.getCredentials());
const amapProxy = createAMapProxy(() => mapSettings.getCredentials());
const aiClient = createAIClient(() => aiSettings.getCredentials());
const collector = createCompetitorCollector(dataRoot,aiClient);
const aiBusy = new Set();
const competitorFilesPath = path.join(dataRoot, 'competitor-files');
const competitorThumbnail = createThumbnailCache(path.join(dataRoot, 'competitor-thumbnails'));
const { host, port } = config;
const allowEmptyPassword = config.passwordOptional;
const attempts = new Map();
const loginLimiter = createLoginLimiter();
const aiConversations = createAIConversationStore(dataRoot);
const archiveDrafts = createArchiveDrafts(async draft => {
  if ([...await listCompetitors(),...await listCompetitors({ deletedOnly:true })].some(item => item.aiResearch?.draftId === draft.draftId)) return createAICompetitor(draft);
  const prepared = await collector.prepare(draft);
  try { return await createAICompetitor(prepared); }
  finally { await collector.discard({ images:prepared.selectedImages }); }
}, { persistence:aiConversations });
const maxBody = 16 * 1024;
const maxFile = 25 * 1024 * 1024;
const maxAerialImage = 100 * 1024 * 1024;
let activeUploads = 0;
let aerialUploadActive = false;
let auth = await readAccount(dataRoot);
let authQueue = Promise.resolve();
function serializeAuth(action) {
  const pending = authQueue.then(action);
  authQueue = pending.catch(() => {});
  return pending;
}
if (config.production && (!auth || !/^[0-9a-f]{128}$/.test(auth.hash || '') || !/^[0-9a-f]{48}$/.test(auth.salt || '') || verifyPassword(auth, ''))) throw new Error('正式版本需要先在服务器本机初始化非空密码账号，请运行 npm run admin:init');
const users = await createUserStore(dataRoot, () => auth);
const userProfiles = await createUserProfileStore(dataRoot);
const assetLibrary = await createAssetLibraryStore(dataRoot);
const policies = await createPolicyStore(dataRoot);
const projectLibrary = await createProjectLibrary(dataRoot);
const pinterestSettings = createPinterestSettings(dataRoot);
const pinterestService = createPinterestService(pinterestSettings);
const sessions = await createSessionStore(dataRoot, username => users.find(username), { realm: config.production ? 'production' : 'development' });
await initializeArchive();
const homeVisual = await createHomeVisualStore(dataRoot);

function responseHeaders(headers = {}) {
  return {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...headers
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, responseHeaders(headers));
  res.end(body);
}

function json(res, status, value, headers) {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

function redirect(res, location) {
  send(res, 302, '', { Location: location });
}

function getSession(req) {
  const match = /(?:^|; )workbench_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!match) return null;
  const record = sessions.get(match[1]);
  if (!record) return null;
  return { token: match[1], username: record.username, role: users.isPrimary(record.username) ? 'admin' : users.find(record.username).role };
}

async function readBody(req, limit = maxBody) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { req.resume(); throw new Error('请求内容过大'); }
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ArchiveError('请求格式不正确');
  return body;
}

async function readFileBody(req, limit = maxFile) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { req.resume(); throw new ArchiveError(limit === MAX_AVATAR_BYTES ? '头像文件不能超过 5 MB' : '单个附件不能超过 25 MB', 413); }
    chunks.push(chunk);
  }
  if (!size) throw new ArchiveError('请选择要上传的文件');
  return Buffer.concat(chunks);
}

const inlineFileTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

function safeFileType(value) {
  const type = String(value || '').toLowerCase().split(';')[0].trim();
  return inlineFileTypes.has(type) ? type : 'application/octet-stream';
}

async function streamFile(req, res, filename, headers, info = null) {
  info ||= await stat(filename).catch(error => { if (error.code === 'ENOENT') throw new ArchiveError('附件文件不存在', 404); throw error; });
  if (!info.isFile()) throw new ArchiveError('附件文件不存在', 404);
  headers = { ...headers, 'Accept-Ranges': 'bytes' };
  let start = 0;
  let end = info.size - 1;
  if (req.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    const invalid = () => send(res, 416, '', { ...headers, 'Content-Range': `bytes */${info.size}` });
    if (!range || (!range[1] && !range[2]) || !info.size) return invalid();
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) { const requestedEnd = Number(range[2]); if (!Number.isSafeInteger(requestedEnd)) return invalid(); end = Math.min(requestedEnd, end); }
    } else {
      const suffix = Number(range[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return invalid();
      start = Math.max(0, info.size - suffix);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) return invalid();
    headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  }
  headers['Content-Length'] = info.size ? end - start + 1 : 0;
  res.writeHead(req.headers.range ? 206 : 200, responseHeaders(headers));
  if (!info.size) { res.end(); return; }
  await pipeline(createReadStream(filename, { start, end }), res);
}

async function handleCompetitorRequest(req, res, url, session) {
  const match = /^\/api\/competitors(?:\/([0-9a-f-]{36})(?:\/(visits|files|floorplans|restore|research|amenities)(?:\/([0-9a-f-]{36}|floorplan-\d{2}))?)?)?$/.exec(url.pathname);
  if (!match) return false;
  if (!session) {
    json(res, 401, { error: '请先登录' });
    return true;
  }
  const [, id, section, childId] = match;
  if (req.method === 'GET' && !id) {
    json(res, 200, { items: await listCompetitors({ deletedOnly: url.searchParams.get('deleted') === 'true', summaryOnly: url.searchParams.get('view') === 'directory' }) });
    return true;
  }
  if (req.method === 'GET' && id && !section) {
    json(res, 200, { item: await getCompetitor(id) });
    return true;
  }
  if (req.method === 'GET' && id && section === 'files' && childId) {
    const item = await getCompetitor(id);
    const file = item.files.find(entry => entry.id === childId);
    if (!file) throw new ArchiveError('找不到这个附件', 404);
    let filename;
    let info;
    try {
      const basePath = await realpath(competitorFilesPath);
      filename = await realpath(path.resolve(competitorFilesPath, file.storedName));
      if (!filename.startsWith(basePath + path.sep)) throw new ArchiveError('附件路径不正确', 404);
      info = await stat(filename);
      if (!info.isFile()) throw new ArchiveError('附件文件不存在', 404);
    }
    catch (error) { if (error.code === 'ENOENT') throw new ArchiveError('附件文件不存在', 404); throw error; }
    if (url.searchParams.get('thumbnail') === '1') {
      if (!file.type?.startsWith('image/')) throw new ArchiveError('此附件没有图片缩略图', 404);
      let thumbnail;
      try { thumbnail = await competitorThumbnail(filename, info); }
      catch (error) { throw new ArchiveError(error.status === 429 ? error.message : '无法生成图片缩略图，请查看原文件', error.status === 429 ? 429 : 422); }
      await streamFile(req, res, thumbnail, { 'Content-Type': 'image/webp', 'Content-Disposition': 'inline' });
      return true;
    }
    const inline = inlineFileTypes.has(file.type);
    const headers = {
      'Content-Type': inline ? file.type : 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", '%27')}`
    };
    await streamFile(req, res, filename, headers, info);
    return true;
  }
  if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
  if (section === 'amenities') {
    if (!id || childId || req.method !== 'PATCH') throw new ArchiveError('不支持这个操作', 405);
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
    json(res, 200, { item: await updateCompetitorAmenities(id, await readBody(req, 512 * 1024)) });
    return true;
  }
  if (section === 'research') {
    if (!id || childId || req.method !== 'PATCH') throw new ArchiveError('不支持这个操作', 405);
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
    json(res, 200, { item: await updateCompetitorResearch(id, await readBody(req, 1024 * 1024), session.username) });
    return true;
  }
  if (req.method === 'DELETE' && id && !section) {
    await deleteCompetitor(id);
    json(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'DELETE' && id && section === 'files' && childId) {
    await removeRendering(id, childId);
    json(res, 200, { ok: true });
    return true;
  }
  if (id && section === 'files' && ((req.method === 'POST' && !childId) || (req.method === 'PUT' && childId))) {
    if (activeUploads >= 3) throw new ArchiveError('正在上传其他资料，请稍后重试', 429);
    activeUploads++;
    try {
    await getCompetitor(id);
    const name = url.searchParams.get('name');
    const category = url.searchParams.get('category');
    const visitId = url.searchParams.get('visitId');
    const slotId = url.searchParams.get('slotId');
    if (visitId && !/^[0-9a-f-]{36}$/.test(visitId)) throw new ArchiveError('踩盘记录编号不正确');
    if (slotId && !/^(masterplan|floorplan-\d{2}|[0-9a-f-]{36})$/.test(slotId)) throw new ArchiveError('图像位置编号不正确');
    const type = safeFileType(req.headers['content-type']);
    const content = await readFileBody(req);
    let verification;
    if (type.startsWith('image/') || ['总规划', '效果图', '户型图'].includes(category)) {
      try { verification = await inspectRaster(content, type); }
      catch { throw new ArchiveError('图片无法完整解码、类型不匹配或超过像素限制，请上传完整的 JPG / PNG / WebP 静态图片', 422); }
    }
    const fileId = randomUUID();
    const folder = category === '总规划' ? 'masterplan'
      : category === '效果图' ? 'renderings'
      : category === '户型图' ? path.join('floorplans', slotId || 'unassigned')
      : visitId ? path.join('visits', visitId) : 'documents';
    const storedName = path.join(id, folder, `${fileId}.bin`);
    await mkdir(path.join(competitorFilesPath, id, folder), { recursive: true, mode: 0o700 });
    await writeFile(path.join(competitorFilesPath, storedName), content, { flag: 'wx', mode: 0o600 });
    try {
      const file = await addFile(id, { id: fileId, name, category, visitId, slotId, type, size: content.length, storedName, verification, replaceId: req.method === 'PUT' ? childId : null });
      json(res, 201, { file });
    } catch (error) {
      await unlink(path.join(competitorFilesPath, storedName));
      throw error;
    }
    return true;
    } finally { activeUploads--; }
  }
  if (['POST', 'PATCH'].includes(req.method)) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
    const body = await readBody(req, !section ? 32 * 1024 : maxBody);
    if (req.method === 'POST' && !id) json(res, 201, { item: await createCompetitor(body) });
    else if (req.method === 'POST' && id && section === 'restore' && !childId) json(res, 200, { item: await restoreCompetitor(id) });
    else if (req.method === 'PATCH' && id && !section) json(res, 200, { item: await updateCompetitor(id, body) });
    else if (req.method === 'POST' && id && section === 'visits' && !childId) json(res, 201, { visit: await addVisit(id, body) });
    else if (req.method === 'PATCH' && id && section === 'visits' && childId) json(res, 200, { visit: await updateVisit(id, childId, body) });
    else if (req.method === 'POST' && id && section === 'floorplans' && !childId) json(res, 201, { floorplan: await addFloorplan(id, body) });
    else if (req.method === 'PATCH' && id && section === 'floorplans' && childId) json(res, 200, { floorplan: await updateFloorplan(id, childId, body) });
    else throw new ArchiveError('找不到这个操作', 404);
    return true;
  }
  throw new ArchiveError('不支持这个操作', 405);
}

function allowedOrigin(req) {
  return validOrigin(req, config);
}

async function staticFile(res, filename, type, headers = {}) {
  try {
    const content = await readFile(path.join(root, filename));
    send(res, 200, content, { 'Content-Type': type, ...headers });
  } catch (error) {
    if (error.code === 'ENOENT') send(res, 404, 'Not found');
    else throw error;
  }
}

async function handleProjectLibrary(req, res, url, session) {
  if (!session) throw new ArchiveError('请先登录', 401);
  if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
  const parts = url.pathname.split('/').slice(3);
  const [id, section, key] = parts;
  const method = req.method;
  if (parts.length > 3 || parts.length && !PROJECT_ID.test(id)) throw new ArchiveError('项目资料接口不存在', 404);

  if (method === 'GET' && !section) {
    return json(res, 200, id ? { item: projectLibrary.get(id) } : { items: projectLibrary.list() });
  }
  if (method === 'GET' && section === 'aerial' && PROJECT_ID.test(key)) {
    const view = url.searchParams.get('view') || 'preview';
    if (!['preview', 'thumbnail', 'original'].includes(view)) throw new ArchiveError('照片版本不存在', 404);
    const file = await projectLibrary.fileInfo(id, key, view);
    return await streamFile(req, res, file.filename, { 'Content-Type': file.type });
  }
  if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
  if (method === 'POST' && section === 'aerial' && !key) {
    if (aerialUploadActive || activeUploads >= 3) throw new ArchiveError('正在处理其他图片，请稍后重试', 429);
    aerialUploadActive = true;
    activeUploads++;
    let staging;
    let item;
    try {
      const tooLarge = () => new ArchiveError('单张航拍照片不能超过 100 MB', 413);
      if (Number(req.headers['content-length']) > maxAerialImage) {
        req.resume();
        throw tooLarge();
      }
      const uploadRoot = path.join(dataRoot, 'project-uploads');
      await mkdir(uploadRoot, { recursive: true, mode: 0o700 });
      staging = await mkdtemp(path.join(uploadRoot, 'upload-'));
      const filename = path.join(staging, 'source');
      async function* chunks() {
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > maxAerialImage) {
            req.resume();
            throw tooLarge();
          }
          yield chunk;
        }
        if (!size) throw new ArchiveError('请选择要上传的文件');
      }
      await pipeline(chunks(), createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
      const fields = Object.fromEntries(url.searchParams);
      item = await projectLibrary.upload(id, filename, fields);
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      activeUploads--;
      aerialUploadActive = false;
    }
    return json(res, 201, { item });
  }
  if (['POST', 'PATCH'].includes(method)) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
    const body = await readBody(req);
    if (method === 'POST' && !id) return json(res, 201, { item: await projectLibrary.save(body) });
    if (method === 'PATCH' && id && !section) return json(res, 200, { item: await projectLibrary.save(body, id) });
    if (method === 'PATCH' && section === 'groups' && key) return json(res, 200, { item: await projectLibrary.updateGroup(id, key, body) });
    if (method === 'PATCH' && section === 'aerial' && PROJECT_ID.test(key)) return json(res, 200, { item: await projectLibrary.updatePhoto(id, key, body) });
  }
  throw new ArchiveError('不支持这个操作', 405);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const session = getSession(req);
    res.setHeader('X-Request-ID', randomUUID());

    // Deny by default: viewers may read archives and manage only their own profile and password.
    if (session?.role === 'viewer' && pathname.startsWith('/api/')) {
      const policyRead = /^\/api\/policies(?:\/[0-9a-f-]{36}(?:\/files\/[0-9a-f-]{36})?)?$/.test(pathname);
      const publicRead = policyRead || ['/api/status', '/api/home-visual', '/api/home-visual/image', '/api/account/profile', '/api/maps/client'].includes(pathname) || /^\/api\/competitors(?:\/[0-9a-f-]{36}(?:\/files\/[0-9a-f-]{36})?)?$/.test(pathname) || /^\/api\/assets(?:\/[0-9a-f-]{36}(?:\/(?:image|thumbnail|pinterest|pinterest-image\/\d{5,32}))?)?$/.test(pathname);
      const ownAccount = req.method === 'POST' && ['/api/logout', '/api/account/password', '/api/account/avatar'].includes(pathname) || req.method === 'PATCH' && pathname === '/api/account/profile' || req.method === 'DELETE' && pathname === '/api/account/avatar';
      const avatarRead = /^\/api\/users\/[^/]+\/avatar$/.test(pathname);
      const archiveTrash = ['/api/competitors', '/api/assets', '/api/policies'].includes(pathname) && url.searchParams.get('deleted') === 'true';
      if (!(req.method === 'GET' && (publicRead || avatarRead) && !archiveTrash) && !ownAccount) throw new ArchiveError('普通用户仅可浏览资料，此操作需要管理员权限', 403);
    }
    if (pathname === '/api/internal-projects' || pathname.startsWith('/api/internal-projects/')) {
      return await handleProjectLibrary(req, res, url, session);
    }
    if (pathname === '/api/policy-directory') {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (req.method !== 'POST') throw new ArchiveError('不支持这个操作', 405);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      return json(res, 200, { cities: await policies.directoryChange(await readBody(req)) });
    }
    if (pathname === '/api/policies' || pathname.startsWith('/api/policies/')) {
      if (!session) throw new ArchiveError('请先登录', 401);
      const match = /^\/api\/policies(?:\/([0-9a-f-]{36})(?:\/(restore|files)(?:\/([0-9a-f-]{36}))?)?)?$/.exec(pathname);
      if (!match) throw new ArchiveError('政策规范接口不存在', 404);
      const [, id, section, fileId] = match;
      if (req.method === 'GET' && !section) return json(res, 200, id ? { item: policies.get(id) } : { cities: policies.directory(), items: policies.list({ deletedOnly: url.searchParams.get('deleted') === 'true' }) });
      if (req.method === 'GET' && section === 'files' && fileId) {
        const file = await policies.fileInfo(id, fileId);
        const inline = file.type === 'application/pdf' || file.type.startsWith('image/');
        return await streamFile(req, res, file.filename, { 'Content-Type': file.type, 'Content-Disposition': `${inline && url.searchParams.get('download') !== '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", '%27')}` });
      }
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (req.method === 'POST' && section === 'files' && !fileId) {
        if (activeUploads >= 3) throw new ArchiveError('正在上传其他资料，请稍后重试', 429);
        activeUploads++;
        try { return json(res, 201, { item: await policies.upload(id, await readFileBody(req), url.searchParams.get('name')) }); }
        finally { activeUploads--; }
      }
      if (req.method === 'DELETE' && section === 'files' && fileId) return json(res, 200, { item: await policies.removeFile(id, fileId) });
      if (req.method === 'DELETE' && id && !section) { await policies.remove(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && section === 'restore' && !fileId) return json(res, 200, { item: await policies.restore(id) });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      if (req.method === 'POST' && !id) return json(res, 201, { item: await policies.save(await readBody(req)) });
      if (req.method === 'PATCH' && id && !section) return json(res, 200, { item: await policies.save(await readBody(req), id) });
      throw new ArchiveError('不支持这个操作', 405);
    }
    if (pathname === '/api/asset-categories') {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      const body = await readBody(req);
      if (req.method === 'POST') return json(res, 201, { categories: await assetLibrary.addCategory(body.name) });
      if (req.method === 'PATCH') return json(res, 200, { categories: await assetLibrary.renameCategory(body.name, body.newName) });
      if (req.method === 'DELETE') return json(res, 200, { categories: await assetLibrary.removeCategory(body.name, body.targetCategory) });
      throw new ArchiveError('不支持这个操作', 405);
    }
    if (pathname === '/api/settings/pinterest' || pathname === '/api/settings/pinterest/test') {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (pathname === '/api/settings/pinterest' && req.method === 'GET') return json(res, 200, await pinterestSettings.get());
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (pathname.endsWith('/test') && req.method === 'POST') return json(res, 200, await pinterestService.test(assetLibrary.list().find(item => item.kind === 'board')));
      if (pathname === '/api/settings/pinterest' && req.method === 'PATCH') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
        const settings = await pinterestSettings.save(await readBody(req)); pinterestService.clear();
        return json(res, 200, settings);
      }
      throw new ArchiveError('不支持这个操作', 405);
    }
    const pinterestRead = /^\/api\/assets\/([0-9a-f-]{36})\/(pinterest|pinterest-image)(?:\/(\d{5,32}))?$/.exec(pathname);
    if (pinterestRead && req.method === 'GET') {
      if (!session) throw new ArchiveError('请先登录', 401);
      const item = assetLibrary.get(pinterestRead[1]);
      if (item.kind !== 'board') throw new ArchiveError('请选择 Pinterest 画板', 400);
      if (pinterestRead[2] === 'pinterest' && !pinterestRead[3]) return json(res, 200, await pinterestService.preview(item));
      if (pinterestRead[2] !== 'pinterest-image' || !pinterestRead[3]) throw new ArchiveError('画板图片不存在', 404);
      const image = await pinterestService.image(item, pinterestRead[3]);
      return send(res, 200, image.bytes, { 'Content-Type': image.type, 'Cache-Control': 'private, max-age=300' });
    }
    if (pathname === '/api/assets' || pathname.startsWith('/api/assets/')) {
      if (!session) throw new ArchiveError('请先登录', 401);
      const match = /^\/api\/assets(?:\/([0-9a-f-]{36})(?:\/(image|thumbnail|restore))?)?$/.exec(pathname);
      if (!match) throw new ArchiveError('素材接口不存在', 404);
      const [, id, section] = match;
      if (req.method === 'GET' && !section) return json(res, 200, id ? { item: assetLibrary.get(id) } : { items: assetLibrary.list({ deletedOnly: url.searchParams.get('deleted') === 'true' }), categories: assetLibrary.categories() });
      if (req.method === 'GET' && ['image', 'thumbnail'].includes(section)) {
        const image = await assetLibrary.imageFile(id, section === 'thumbnail');
        return await streamFile(req, res, image.filename, { 'Content-Type': image.type, 'Content-Disposition': `${url.searchParams.get('download') === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(image.name).replaceAll("'", '%27')}` });
      }
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (req.method === 'POST' && !id && url.searchParams.get('upload') === '1') {
        if (activeUploads >= 3) throw new ArchiveError('正在上传其他资料，请稍后重试', 429);
        activeUploads++;
        try {
          const input = Object.fromEntries(['title', 'category', 'project', 'tags', 'note', 'sourceUrl'].map(key => [key, url.searchParams.get(key) || '']));
          const item = await assetLibrary.upload(input, await readFileBody(req), url.searchParams.get('name'));
          return json(res, 201, { item });
        } finally { activeUploads--; }
      }
      if (req.method === 'DELETE' && id && !section) { await assetLibrary.remove(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && id && section === 'restore') return json(res, 200, { item: await assetLibrary.restore(id) });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      if (req.method === 'POST' && !id) return json(res, 201, { item: await assetLibrary.addBoard(await readBody(req)) });
      if (req.method === 'PATCH' && id && !section) return json(res, 200, { item: await assetLibrary.update(id, await readBody(req)) });
      throw new ArchiveError('不支持这个操作', 405);
    }
    const avatarRead = /^\/api\/users\/([^/]+)\/avatar$/.exec(pathname);
    if (avatarRead && req.method === 'GET') {
      if (!session) throw new ArchiveError('请先登录', 401);
      const account = users.find(decodeURIComponent(avatarRead[1]));
      if (!account || session.role !== 'admin' && account.status && account.status !== 'active') throw new ArchiveError('头像不存在', 404);
      const bytes = await userProfiles.image(account.username);
      return bytes ? send(res, 200, bytes, { 'Content-Type': 'image/webp' }) : json(res, 404, { error: '头像不存在' });
    }
    const adminProfile = /^\/api\/admin\/users\/([^/]+)\/(profile|avatar)$/.exec(pathname);
    if (['/api/account/profile', '/api/account/avatar'].includes(pathname) || adminProfile) {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (adminProfile && session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      const username = adminProfile ? decodeURIComponent(adminProfile[1]) : session.username;
      const target = users.find(username);
      if (!target) throw new ArchiveError('用户不存在', 404);
      const section = adminProfile ? adminProfile[2] : pathname.split('/').at(-1);
      if (section === 'profile' && req.method === 'GET' && !adminProfile) return json(res, 200, { profile: { username: target.username, ...userProfiles.get(target.username) } });
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (!(section === 'profile' && req.method === 'PATCH' || section === 'avatar' && ['POST', 'DELETE'].includes(req.method))) throw new ArchiveError('不支持这个操作', 405);
      if (section === 'profile' && req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      const uploading = section === 'avatar' && req.method === 'POST';
      if (uploading && activeUploads >= 3) throw new ArchiveError('正在上传其他资料，请稍后重试', 429);
      if (uploading) activeUploads++;
      try {
      const input = section === 'profile' ? await readBody(req) : req.method === 'POST' ? await readFileBody(req, MAX_AVATAR_BYTES) : null;
      return await serializeAuth(async () => {
        const current = getSession(req);
        if (!current) throw new ArchiveError('登录已失效，请重新登录', 401);
        if (adminProfile && current.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
        if (!users.find(target.username)) throw new ArchiveError('用户不存在', 404);
        const profile = section === 'profile' ? await userProfiles.update(target.username, input) : req.method === 'POST' ? await userProfiles.upload(target.username, input) : await userProfiles.clearAvatar(target.username);
        return json(res, 200, { profile: { username: target.username, ...profile } });
      });
      } finally { if (uploading) activeUploads--; }
    }
    if (pathname === '/api/admin/users' || pathname.startsWith('/api/admin/users/')) {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (session.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
      if (pathname === '/api/admin/users' && req.method === 'GET') return json(res, 200, { items: users.list().map(user => ({ ...user, ...userProfiles.get(user.username), lastLoginAt: userProfiles.lastLoginAt(user.username) })) });
      if (!['PATCH', 'DELETE'].includes(req.method) || pathname === '/api/admin/users') throw new ArchiveError('不支持这个操作', 405);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ArchiveError('仅接受 JSON 请求', 415);
      const username = decodeURIComponent(pathname.slice('/api/admin/users/'.length));
      const body = await readBody(req);
      return await serializeAuth(async () => {
        const current = getSession(req);
        if (!current) throw new ArchiveError('登录已失效，请重新登录', 401);
        if (current.role !== 'admin') throw new ArchiveError('需要管理员权限', 403);
        if (req.method === 'DELETE') {
          const removed = await users.remove(username, current.username);
          await userProfiles.remove(removed);
          await sessions.prune();
          return json(res, 200, { ok: true });
        }
        const user = await users.update(username, body, current.username);
        await sessions.prune();
        return json(res, 200, { item: { ...user, ...userProfiles.get(user.username), lastLoginAt: userProfiles.lastLoginAt(user.username) } });
      });
    }

    if (req.method === 'GET' && pathname === '/healthz') return json(res, 200, { ok: true });

    if (req.method === 'GET' && pathname === '/') return redirect(res, session ? '/app' : '/login');
    if (req.method === 'GET' && pathname === '/login') return session ? redirect(res, '/app') : staticFile(res, 'login.html', 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/app') {
      if (!session) return redirect(res, '/login');
      if (url.searchParams.has('project')) return redirect(res, '/app');
      return staticFile(res, 'app.html', 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && pathname.startsWith('/project-vr/')) {
      if (!session) return redirect(res, '/login');
      if (session.role !== 'admin') return send(res, 403, '需要管理员权限');
      const projectId = pathname.slice('/project-vr/'.length);
      if (!PROJECT_ID.test(projectId)) return send(res, 404, '项目不存在');
      return redirect(res, '/app');
    }
    const siteIcons = { '/favicon.svg': 'image/svg+xml', '/favicon.ico': 'image/x-icon', '/favicon-32.png': 'image/png', '/apple-touch-icon.png': 'image/png' };
    if (req.method === 'GET' && Object.hasOwn(siteIcons, pathname)) return staticFile(res, pathname.slice(1), siteIcons[pathname], pathname === '/favicon.svg' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } : {});
    if (req.method === 'GET' && pathname === '/styles.css') return staticFile(res, 'styles.css', 'text/css; charset=utf-8');
    if (req.method === 'GET' && pathname === '/login.js') return staticFile(res, 'login.js', 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && pathname === '/theme.js') return staticFile(res, 'theme.js', 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && pathname === '/app.js') return session ? staticFile(res, 'app.js', 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && pathname === '/competitor.js') return session ? staticFile(res, 'competitor.js', 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && pathname === '/assets.js') return session ? staticFile(res, 'assets.js', 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && pathname === '/project-library.js') return session ? staticFile(res, 'project-library.js', 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && /^\/vendor\/pannellum\.(js|css)$/.test(pathname)) {
      const extension = pathname.endsWith('.js') ? 'js' : 'css';
      const type = extension === 'js' ? 'text/javascript' : 'text/css';
      return session?.role === 'admin' ? staticFile(res, `node_modules/pannellum/build/pannellum.${extension}`, `${type}; charset=utf-8`) : send(res, 403, 'Forbidden');
    }
    if (req.method === 'GET' && ['/users.js', '/profile.js', '/policies.js'].includes(pathname)) return session ? staticFile(res, pathname.slice(1), 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && ['/project-details.js', '/amenities.js', '/map-coordinates.js', '/amap-results.js', '/amap-bridge.js', '/amap-frame.js'].includes(pathname)) return session ? staticFile(res, pathname.slice(1), 'text/javascript; charset=utf-8') : send(res, 401, 'Unauthorized');
    if (req.method === 'GET' && pathname === '/amap-frame') return session ? staticFile(res, 'amap-frame.html', 'text/html; charset=utf-8', AMAP_FRAME_HEADERS) : send(res, 401, 'Unauthorized');
    if (pathname === '/api/maps/client') {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (req.method !== 'GET') throw new ArchiveError('不支持这个操作', 405);
      return json(res, 200, mapClientConfig(await mapSettings.getCredentials()));
    }
    if (pathname.startsWith('/_AMapService/')) {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (req.method !== 'GET') throw new ArchiveError('不支持这个操作', 405);
      if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers.origin && !allowedOrigin({ ...req, headers: { ...req.headers, 'x-workbench-request': '1' } })) throw new ArchiveError('请求来源无效', 403);
      const result = await amapProxy(url);
      return send(res, 200, result.body, { 'Content-Type': result.type });
    }
    if (pathname.startsWith('/api/agent/') || pathname === '/api/research-tasks' || pathname.startsWith('/api/research-tasks/')) throw new ArchiveError('研究任务接口已停用', 410);
    if (req.method === 'GET' && pathname === '/api/status') return json(res, 200, { setupRequired: !auth, authenticated: !!session, username: session?.username || null, ...(session ? userProfiles.get(session.username) : {}), role: session?.role || null, registrationOpen: !!auth, passwordOptional: allowEmptyPassword });
    if (pathname === '/api/account/password') {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (req.method !== 'POST') return json(res, 405, { error: '不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      const body = await readBody(req);
      return await serializeAuth(async () => {
        if (!getSession(req)) throw new ArchiveError('登录已失效，请重新登录', 401);
        const account = users.find(session.username);
        const { currentPassword, newPassword, confirmPassword } = body;
        if (typeof currentPassword !== 'string' || currentPassword.length > 128 || typeof newPassword !== 'string' || typeof confirmPassword !== 'string') throw new ArchiveError('密码格式不正确');
        if (newPassword.length < 8 || newPassword.length > 128) throw new ArchiveError('新密码需为 8–128 位');
        if (newPassword !== confirmPassword) throw new ArchiveError('两次新密码不一致');
        const key = `password:${account.username}`;
        const now = Date.now();
        const trial = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
        if (trial.until <= now) { trial.count = 0; trial.until = now + 15 * 60 * 1000; }
        if (trial.count >= 10) throw new ArchiveError('当前密码尝试次数过多，请稍后再试', 429);
        if (!verifyPassword(account, currentPassword)) {
          trial.count += 1;
          attempts.set(key, trial);
          throw new ArchiveError('当前密码不正确');
        }
        if (verifyPassword(account, newPassword)) throw new ArchiveError('新密码不能与当前密码相同');
        const next = accountRecord(account.username, newPassword);
        if (users.isPrimary(account.username)) {
          await saveAccount(dataRoot, next, true);
          auth = next;
        } else await users.changePassword(account.username, next);
        attempts.delete(key);
        // The changed credential fingerprint invalidates every session immediately.
        await sessions.prune().catch(() => { console.error(JSON.stringify({ event: 'session_cleanup_error' })); });
        return json(res, 200, { ok: true }, { 'Set-Cookie': `workbench_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${config.production ? '; Secure' : ''}` });
      });
    }
    if (pathname === '/api/home-visual/refresh') {
      if (!session) throw new ArchiveError('请先登录', 401);
      if (req.method !== 'POST') throw new ArchiveError('不支持这个操作', 405);
      if (!allowedOrigin(req)) throw new ArchiveError('请求来源无效', 403);
      if (process.env.WORKBENCH_HOME_VISUAL === 'false') throw new ArchiveError('当前环境未启用在线配图', 409);
      await homeVisual.refresh({ force: true });
      return json(res, 200, homeVisual.get());
    }
    if (req.method === 'GET' && ['/api/home-visual', '/api/home-visual/image'].includes(pathname)) {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (pathname === '/api/home-visual') return json(res, 200, homeVisual.get());
      const image = await homeVisual.image();
      return image ? send(res, 200, image.bytes, { 'Content-Type': image.type, 'Cache-Control': 'private, max-age=3600' }) : send(res, 404, 'Image not available');
    }
    if (pathname === '/api/settings/maps') {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (req.method === 'GET') return json(res, 200, await mapSettings.getPublic());
      if (req.method !== 'PATCH') return json(res, 405, { error: '不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      return json(res, 200, await mapSettings.save(await readBody(req)));
    }
    if (['/api/maps/search', '/api/maps/nearby', '/api/maps/refresh'].includes(pathname)) {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (req.method !== 'POST') return json(res, 405, { error: '不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      const body = await readBody(req);
      if (typeof body.projectId !== 'string') throw new ArchiveError('请选择楼盘');
      const item = await getCompetitor(body.projectId);
      return json(res, 200, pathname.endsWith('/refresh') ? await collectProjectMap(item, mapService) : pathname.endsWith('/search') ? await mapService.search(item, body.query) : await mapService.nearby(item));
    }
    if (pathname === '/api/settings/ai') {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (req.method === 'GET') return json(res, 200, await aiSettings.getPublic());
      if (req.method !== 'PATCH') return json(res, 405, { error: '不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      return json(res, 200, await aiSettings.save(await readBody(req)));
    }
    if (pathname === '/api/ai/conversations/select') {
      if (!session) return json(res, 401, { error:'请先登录' });
      if (req.method !== 'POST') return json(res, 405, { error:'不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error:'请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error:'仅接受 JSON 请求' });
      const body = await readBody(req);
      if (typeof body?.id !== 'string') throw new ArchiveError('对话编号不正确');
      return json(res, 200, { current:await aiConversations.select(session.username, body.id) });
    }
    if (pathname === '/api/ai/conversations') {
      if (!session) return json(res, 401, { error:'请先登录' });
      if (req.method === 'GET') return json(res, 200, await aiConversations.list(session.username, url.searchParams.get('id')));
      if (req.method !== 'POST') return json(res, 405, { error:'不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error:'请求来源无效' });
      return json(res, 201, { current:await aiConversations.create(session.username) });
    }
    if (pathname === '/api/ai/archive') {
      if (!session) return json(res, 401, { error:'请先登录' });
      if (req.method !== 'POST') return json(res, 405, { error:'不支持这个操作' });
      if (!allowedOrigin(req)) return json(res, 403, { error:'请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error:'仅接受 JSON 请求' });
      const body = await readBody(req);
      return json(res, 201, { item:await archiveDrafts.save(session.username, body) });
    }
    if (pathname === '/api/ai/collection/image' && req.method === 'GET') {
      if (!session) return json(res,401,{ error:'请先登录' });
      const draft = await archiveDrafts.get(session.username,url.searchParams.get('draftId'));
      const image = draft.collection?.images.find(image => image.id === url.searchParams.get('imageId'));
      if (!image) throw new ArchiveError('找不到这张草稿图片',404);
      const result = await collector.image(image);
      return send(res,200,result.bytes,{ 'Content-Type':result.type });
    }
    if (pathname === '/api/ai/collect') {
      if (!session) return json(res,401,{ error:'请先登录' });
      if (req.method !== 'POST') return json(res,405,{ error:'不支持这个操作' });
      if (!allowedOrigin(req)) return json(res,403,{ error:'请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res,415,{ error:'仅接受 JSON 请求' });
      if (aiBusy.has(session.username)) throw new ArchiveError('AI 正在处理，请等待或停止当前任务',429);
      const input = collectionInput(await readBody(req));
      if (aiBusy.has(session.username)) throw new ArchiveError('AI 正在处理，请等待或停止当前任务',429);
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once('close',abort); aiBusy.add(session.username);
      let collected, draftId, persisted = false;
      try {
        await aiConversations.check(session.username,null);
        collected = await collector.collect(input,controller.signal);
        const { result,message,collection } = collected;
        controller.signal.throwIfAborted();
        if (!getSession(req)) throw new ArchiveError('登录已失效，请重新登录',401);
        const draft = archiveDrafts.add(session.username,result,collection);
        draftId = draft.draftId;
        const conversation = await aiConversations.append(session.username,null,message,{draft},{ model:input.model,webSearch:true });
        persisted = true;
        if (!res.destroyed) json(res,200,{ draft,conversationId:conversation.id });
      } finally {
        if (!persisted && collected) {
          archiveDrafts.discard(session.username,draftId);
          await collector.discard(collected.collection);
        }
        res.removeListener('close',abort); aiBusy.delete(session.username);
      }
      return;
    }
    if (['/api/ai/models', '/api/ai/chat'].includes(pathname)) {
      if (!session) return json(res, 401, { error: '请先登录' });
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      const modelRequest = pathname === '/api/ai/models' && req.method === 'GET';
      const chatRequest = pathname === '/api/ai/chat' && req.method === 'POST';
      if (!modelRequest && !chatRequest) return json(res, 405, { error: '不支持这个操作' });
      if (chatRequest && req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      if (chatRequest && aiBusy.has(session.username)) return json(res, 429, { error: 'AI 正在回复，请等待或停止当前对话' });
      const body = chatRequest ? await readBody(req, 256 * 1024) : null;
      if (chatRequest && aiBusy.has(session.username)) return json(res, 429, { error: 'AI 正在回复，请等待或停止当前对话' });
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once('close', abort);
      if (chatRequest) aiBusy.add(session.username);
      try {
        if (chatRequest) await aiConversations.check(session.username, body?.conversationId);
        let result = modelRequest ? { models: await aiClient.models(controller.signal) } : await aiClient.chat(body, controller.signal);
        if (!modelRequest && body.archiveDraft && !res.destroyed) result = { draft:archiveDrafts.add(session.username, result) };
        if (!modelRequest && !res.destroyed) {
          if (!getSession(req)) throw new ArchiveError('登录已失效，请重新登录', 401);
        const account = users.find(session.username);
          const conversation = await aiConversations.append(session.username, body.conversationId, body.messages.at(-1), result, { model:body.model, webSearch:body.webSearch });
          result = { ...result, conversationId:conversation.id };
        }
        if (!res.destroyed) json(res, 200, result);
      } catch (failure) {
        if (chatRequest && failure instanceof ArchiveError && failure.status >= 500 && !controller.signal.aborted && !res.destroyed && getSession(req)) {
          const message = body?.messages?.at(-1);
          if (message?.role === 'user' && typeof message.content === 'string' && message.content.length <= 12000) {
            const conversation = await aiConversations.append(session.username, body.conversationId, message, { reply:failure.message,failed:true }, { model:body.model,webSearch:body.webSearch });
            json(res, failure.status, { error:failure.message,conversationId:conversation.id });
            return;
          }
        }
        throw failure;
      } finally {
        res.removeListener('close', abort);
        if (chatRequest) aiBusy.delete(session.username);
      }
      return;
    }
    if (await handleCompetitorRequest(req, res, url, session)) return;

    if (req.method === 'POST' && ['/api/setup', '/api/login', '/api/logout', '/api/register'].includes(pathname)) {
      if (!allowedOrigin(req)) return json(res, 403, { error: '请求来源无效' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: '仅接受 JSON 请求' });
      const body = await readBody(req);

      if (pathname === '/api/register') {
        if (!auth) throw new ArchiveError('请先由管理员初始化工作台', 409);
        const key = `register:${req.socket.remoteAddress || 'local'}`;
        const now = Date.now();
        const trial = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
        if (trial.until <= now) { trial.count = 0; trial.until = now + 15 * 60 * 1000; }
        if (trial.count >= 10) throw new ArchiveError('注册请求过于频繁，请稍后再试', 429);
        trial.count++; attempts.set(key, trial);
        if (attempts.size > 1000) attempts.delete(attempts.keys().next().value);
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.password !== body.confirmPassword) throw new ArchiveError('请填写账号并确认两次密码一致');
        const item = await serializeAuth(() => users.register(body.username, body.password));
        return json(res, 201, { ok: true, item, message: '注册成功，请等待管理员审核后登录。' });
      }

      if (pathname === '/api/setup') {
        if (config.production) return json(res, 403, { error: '正式版本请在服务器本机初始化账号' });
        if (auth) return json(res, 409, { error: '管理员账号已经创建' });
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        let record;
        try { record = accountRecord(username, password, allowEmptyPassword); }
        catch (error) { return json(res, 400, { error: error.message }); }
        try {
          await saveAccount(dataRoot, record);
        } catch (error) {
          if (error.code === 'EEXIST') return json(res, 409, { error: '管理员账号已经创建' });
          throw error;
        }
        auth = record;
        return json(res, 201, { ok: true });
      }

      if (pathname === '/api/login') {
        const username = String(body.username || '');
        const password = String(body.password || '');
        if (password.length > 128 || username.length > 32) return json(res, 401, { error: '账号或密码不正确' });
        const ticket = loginLimiter.check(req, username, !!users.find(username), config);
        return await serializeAuth(async () => {
        if (!auth) return json(res, 409, { error: '请先创建管理员账号' });
        if (body.remember !== undefined && typeof body.remember !== 'boolean') throw new ArchiveError('记住登录选项格式不正确');
        // Recheck inside the authentication queue so simultaneous failures cannot bypass limits.
        loginLimiter.check(req, username, !!users.find(username), config, false);
        const account = users.find(username);
        const validPassword = account && ((allowEmptyPassword && users.isPrimary(account.username) && password === '') || (password !== '' && verifyPassword(account, password)));
        const valid = !!validPassword;
        if (!valid) {
          loginLimiter.fail(ticket, !!account);
          return json(res, 401, { error: '账号或密码不正确' });
        }
        if (account.status && account.status !== 'active') return json(res, 403, { error: account.status === 'pending' ? '账号正在等待管理员审核' : '账号已被停用，请联系管理员' });
        loginLimiter.success(ticket);
        const remembered = body.remember === true;
        if (remembered && password === '') throw new ArchiveError('记住登录需要使用非空密码');
        const token = await sessions.create(account.username, remembered);
        try { await userProfiles.recordLogin(account.username); }
        catch (error) { await sessions.revoke(token); throw error; }
        return json(res, 200, { ok: true }, { 'Set-Cookie': `workbench_session=${token}; HttpOnly; SameSite=Strict; Path=/${remembered ? `; Max-Age=${REMEMBER_AGE / 1000}` : ''}${config.production ? '; Secure' : ''}` });
        });
      }

      if (session) await sessions.revoke(session.token);
      return json(res, 200, { ok: true }, { 'Set-Cookie': `workbench_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${config.production ? '; Secure' : ''}` });
    }

    send(res, 404, 'Not found');
  } catch (error) {
    if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
    if (error instanceof ArchiveError) return json(res, error.status, { error: error.message });
    if (error instanceof SyntaxError) return json(res, 400, { error: '请求格式不正确' });
    if (error.message === '请求内容过大') return json(res, 413, { error: error.message });
    console.error(JSON.stringify({ event: 'request_error', name: error.name, code: error.code || 'UNKNOWN' }));
    json(res, 500, { error: '服务器暂时无法处理请求' });
  }
});

server.requestTimeout = 120_000;
server.headersTimeout = 15_000;
server.maxRequestsPerSocket = 100;
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of attempts) if (value.until < now) attempts.delete(key);
  sessions.prune().catch(() => { console.error(JSON.stringify({ event: 'session_cleanup_error' })); });
  loginLimiter.prune();
}, 60_000).unref();
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  server.close(() => process.exit(0));
  setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 10_000).unref();
});
server.once('close', () => homeVisual.stop());
server.listen(port, host, () => {
  console.log(`caoguoooo-workbench：http://${host}:${port}`);
  if (process.env.WORKBENCH_HOME_VISUAL !== 'false') homeVisual.start();
});
