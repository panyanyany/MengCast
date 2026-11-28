export const UMAMI_STRIP_FRAGMENT = 'shrimpreelUmamiStripFragment'

/** Umami 2.19 首屏仍从原始 href 取 URL，发送前统一移除片段。 */
export const umamiStripFragmentScript = `window.${UMAMI_STRIP_FRAGMENT}=function(type,payload){
  for(var field of ['url','referrer']){
    if(typeof payload[field]==='string')payload[field]=payload[field].split('#',1)[0];
  }
  return payload;
}`
