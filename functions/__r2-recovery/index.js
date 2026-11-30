import recovery from '../../extensions/r2-recovery/index.js';

// Pages 路由入口：/__r2-recovery
export async function onRequest(context) {
  return recovery.fetch(context.request, context.env);
}
