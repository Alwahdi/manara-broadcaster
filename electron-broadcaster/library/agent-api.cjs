'use strict';
const endpoint = 'https://br-sweet-dream-asnh3ipi-wivaagent.compute.c-4.eu-central-1.aws.neon.tech';
let uploadToken = '';
let onGrant;
function onAuthorized(fn) { onGrant=fn; }
function configure() {
  if (process.defaultApp || !process.versions.electron) return;
  process.env.WIVA_INSIGHTS_ENABLED ??= '1';
  process.env.WIVA_INSIGHTS_HOST ??= '1';
}
async function request(info) {
  const response = await fetch(endpoint+'/api/agent',{
    method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
    signal:AbortSignal.timeout(20000),body:JSON.stringify(info)
  });
  if(!response.ok) throw Error('تعذر الاتصال بخدمة التفعيل ('+response.status+')');
  const result = await response.json();
  if(info.mode!=='channels') {
    if(typeof result.active!=='boolean') throw Error('Invalid service response');
    uploadToken = result.active ? (result.token || '') : '';
    if (uploadToken && onGrant) setImmediate(onGrant);
  }
  return result;
}
function target() {
  return {url:endpoint+'/api/insights',token:uploadToken};
}
module.exports={configure,request,target,onAuthorized};
