const copy = {
  zh: {
    locale: 'zh-CN', product: '萌宠联播', title: '登录工作台',
    username: '用户名', password: '密码', submit: '登录',
    error: '登录未成功。请检查用户名和密码，稍后再试。',
    switchTo: 'en', switchLabel: 'English',
  },
  en: {
    locale: 'en', product: 'MengCast', title: 'Sign in to the studio',
    username: 'Username', password: 'Password', submit: 'Sign in',
    error: 'Sign-in failed. Check your username and password and try again shortly.',
    switchTo: 'zh', switchLabel: '简体中文',
  },
} as const

/** 登录页使用固定双语文案，仅把已核验的草稿路径放回表单。 */
export function loginPageHtml(locale: 'zh' | 'en', failed: boolean, next?: string) {
  const text = copy[locale]
  const switchHref = `/login?lang=${text.switchTo}${next ? '&amp;next=' + encodeURIComponent(next) : ''}`
  return `<!doctype html>
<html lang="${text.locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${text.title} · ${text.product}</title>
  <style>
    :root{color-scheme:dark;font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;color:#edf5fb;background:#091321}
    *{box-sizing:border-box}
    body{min-height:100dvh;margin:0;display:grid;grid-template-rows:auto 1fr}
    header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px clamp(18px,5vw,64px);border-bottom:1px solid #26394d;background:#0c1928}
    strong{font-size:1.05rem}
    header span,a{color:#75e6d3}
    a{font-size:.88rem;text-underline-offset:3px}
    main{width:min(100%,420px);margin:0 auto;padding:clamp(28px,11vh,112px) 18px 28px}
    form{padding:clamp(20px,6vw,30px);border:1px solid #26394d;border-radius:12px;background:#101e2e}
    h1{font-size:1.4rem;margin:0 0 24px}
    label{display:grid;gap:7px;margin:0 0 16px;font-size:.9rem}
    input,button{width:100%;min-height:44px;border-radius:6px;font:inherit}
    input{padding:8px 12px;border:1px solid #38516a;background:#0b1725;color:#edf5fb}
    button{margin-top:6px;border:1px solid #75e6d3;background:#75e6d3;color:#04261f;font-weight:700;cursor:pointer}
    button:hover{background:#a2f1e3}
    :focus-visible{outline:2px solid #75e6d3;outline-offset:3px}
    .error{font-size:.88rem;line-height:1.5;margin:0 0 16px;color:#ffb0aa}
  </style>
</head>
<body>
  <header>
    <strong><span aria-hidden="true">◈</span> ${text.product}</strong>
    <a href="${switchHref}" lang="${text.switchTo === 'zh' ? 'zh-CN' : 'en'}">${text.switchLabel}</a>
  </header>
  <main>
    <form method="post" action="/login">
      <h1>${text.title}</h1>
      ${failed ? `<p class="error" role="alert">${text.error}</p>` : ''}
      <input name="lang" type="hidden" value="${locale}">
      ${next ? `<input name="next" type="hidden" value="${next}">` : ''}
      <label>${text.username}<input name="username" type="text" autocomplete="username" maxlength="64" required></label>
      <label>${text.password}<input name="password" type="password" autocomplete="current-password" maxlength="256" required></label>
      <button type="submit">${text.submit}</button>
    </form>
  </main>
</body>
</html>`
}
