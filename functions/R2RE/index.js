import recovery from '../../extensions/r2-recovery/index.js';

// Pages 路由入口：兼容大写路径 /R2RE
export async function onRequest(context) {
  return recovery.fetch(context.request, context.env);
}
