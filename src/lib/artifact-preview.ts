export const PREVIEW_CSP = [
  "default-src 'none'",
  "img-src data: blob:",
  "style-src 'unsafe-inline' data:",
  "font-src data:",
  "script-src 'unsafe-inline'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

// Provides isolated per-frame storage when sandbox omits allow-same-origin,
// avoiding SecurityError crashes without exposing parent-origin storage.
const STORAGE_SHIM_SCRIPT = `<script>(function(){function makeStore(){var d=Object.create(null);return{getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null;},setItem:function(k,v){d[String(k)]=String(v);},removeItem:function(k){delete d[String(k)];},clear:function(){d=Object.create(null);},key:function(i){var keys=Object.keys(d);return i>=0&&i<keys.length?keys[i]:null;},get length(){return Object.keys(d).length;}};}['localStorage','sessionStorage'].forEach(function(name){var usable=false;try{var s=window[name];var t='__ap_probe__';s.setItem(t,'1');s.removeItem(t);usable=true;}catch(e){}if(!usable){try{Object.defineProperty(window,name,{configurable:true,enumerable:true,value:makeStore()});}catch(e){}}});})();</script>`;

export interface PreviewPolicyOptions {
  enableStorageShim?: boolean;
}

export function withPreviewPolicy(content: string, options: PreviewPolicyOptions = {}): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  const inject = options.enableStorageShim ? `${meta}${STORAGE_SHIM_SCRIPT}` : meta;
  if (/<head[^>]*>/i.test(content)) {
    return content.replace(/<head[^>]*>/i, (match) => `${match}${inject}`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${inject}</head><body style="margin:0">${content}</body></html>`;
}
