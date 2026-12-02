import recovery from '../../extensions/r2-recovery/index.js';

// Pages 通配路由：兼容 /R2RE 下的 API 等子路径
export async function onRequest(context) {
  return recovery.fetch(context.request, context.env);
}
